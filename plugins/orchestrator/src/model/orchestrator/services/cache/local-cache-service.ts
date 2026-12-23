import fs from 'node:fs';
import path from 'node:path';
import { execSync, spawn } from 'node:child_process';
import { OrchestratorSystem } from '../core/orchestrator-system';
import OrchestratorLogger from '../core/orchestrator-logger';
import {
  copyIntoPlace,
  moveDirectory,
  removeDirectory,
  sweepAbandonedLeftovers,
} from './move-directory';
import { getEngine } from '../../../engine';
import { CacheRestoreResult, toCacheError } from './cache-backend';

export type LocalCacheMode = 'tar' | 'move-directory' | 'copy-directory';

export interface LocalCacheRestoreOptions {
  fallbackKeys?: string[];
  validateRestored?: boolean;
  restoreMode?: LocalCacheMode;
}

export interface LocalCacheSaveOptions {
  /**
   * Diagnostics computed for the run that produced this save (see
   * UnityBuildDiagnosticsService.analyzeRun). `importCompleted` gates the
   * `skipOnCrashEvidence` decision below; `crashEvidenceFound` is carried
   * through for logging/observability only -- it does not gate anything
   * here by itself.
   */
  diagnostics?: { crashEvidenceFound?: boolean; importCompleted?: boolean };
  /**
   * This save is happening on a build/test FAILURE path (a "cache floor"
   * save after a failed run, not the normal post-success save). Refuse to
   * save unless `diagnostics.importCompleted` is true: a run that failed
   * before asset import finished cannot be trusted to leave behind a usable
   * Library, so there is nothing worth banking. Always overridden by
   * `skipOnCorruptionEvidence` below when both are set. The success path
   * must never set this flag.
   */
  skipOnCrashEvidence?: boolean;
  /**
   * The failure has been classified as corruption-specific (e.g. the
   * COMPILE / PACKAGE UnityFailureCategory values -- see
   * isCorruptionSpecificCategory in BuildAutomationWorkflow). Refuse to
   * save UNCONDITIONALLY, even if `diagnostics.importCompleted` is true --
   * these categories indicate the Library/PackageCache content itself may
   * be broken, not merely that the process crashed after a clean import.
   */
  skipOnCorruptionEvidence?: boolean;
  skipOnLfsPointerPoisoning?: boolean;
  saveMode?: LocalCacheMode;
  maxCacheEntries?: number;
  backgroundSave?: boolean;
}

/** Marker file written during background cache saves, contains the PID. */
const BACKGROUND_LOCK_FILE = '.game-ci-cache-save.lock';
const BACKGROUND_LOCK_GRACE_MS = 300_000;

export class LocalCacheService {
  /**
   * Resolve the cache root directory based on build parameters and environment.
   * Priority: localCacheRoot > RUNNER_TEMP/game-ci-cache > .game-ci/cache
   */
  static resolveCacheRoot(buildParameters: { localCacheRoot: string }): string {
    if (buildParameters.localCacheRoot) {
      return buildParameters.localCacheRoot;
    }

    if (process.env.RUNNER_TEMP) {
      return path.join(process.env.RUNNER_TEMP, 'game-ci-cache');
    }

    return path.join(process.cwd(), '.game-ci', 'cache');
  }

  /**
   * Generate a sanitized cache key from build parameters.
   * Non-alphanumeric characters (except hyphens) are replaced with underscores.
   */
  static generateCacheKey(targetPlatform: string, unityVersion: string, branch: string): string {
    const raw = `${targetPlatform}-${unityVersion}-${branch}`;

    return raw.replace(/[^a-zA-Z0-9-]/g, '_');
  }

  static generateCacheKeyCandidates(
    cacheRoot: string,
    targetPlatform: string,
    unityVersion: string,
    branch: string,
    explicitFallbackKeys: string[] = [],
  ): string[] {
    const exactKey = LocalCacheService.generateCacheKey(targetPlatform, unityVersion, branch);
    const candidates = new Set<string>([exactKey]);

    for (const key of explicitFallbackKeys) {
      if (key) candidates.add(key);
    }

    if (!fs.existsSync(cacheRoot)) {
      return Array.from(candidates);
    }

    try {
      const platformPrefix = targetPlatform.replace(/[^a-zA-Z0-9-]/g, '_');
      const versionPart = unityVersion.replace(/[^a-zA-Z0-9-]/g, '_');
      const entries = fs
        .readdirSync(cacheRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .filter((key) => key !== exactKey);

      const scored = entries
        .map((key) => {
          let score = 0;
          if (key.startsWith(`${platformPrefix}-${versionPart}-`)) score += 30;
          if (key.startsWith(`${platformPrefix}-`)) score += 20;
          if (key.includes(`-${versionPart}-`)) score += 10;

          return { key, score };
        })
        .filter((candidate) => candidate.score > 0)
        .sort((a, b) => b.score - a.score || a.key.localeCompare(b.key));

      for (const candidate of scored) {
        candidates.add(candidate.key);
      }
    } catch (error: any) {
      OrchestratorLogger.logWarning(
        `[LocalCache] Failed to discover fallback cache keys: ${error.message}`,
      );
    }

    return Array.from(candidates);
  }

  /**
   * Restore engine-specific cache folders from the local filesystem.
   * Iterates over getEngine().cacheFolders (e.g. ['Library'] for Unity).
   * Returns true if any cache was restored.
   */
  static async restoreEngineCache(
    projectPath: string,
    cacheRoot: string,
    cacheKey: string,
    options: LocalCacheRestoreOptions = {},
  ): Promise<boolean> {
    let restored = false;
    for (const folder of getEngine().cacheFolders) {
      if (
        await LocalCacheService.restoreCacheFolder(
          projectPath,
          cacheRoot,
          cacheKey,
          folder,
          options,
        )
      ) {
        restored = true;
      }
    }

    return restored;
  }

  /** @deprecated Use restoreEngineCache() — kept for backward compatibility */
  static async restoreLibraryCache(
    projectPath: string,
    cacheRoot: string,
    cacheKey: string,
  ): Promise<boolean> {
    return LocalCacheService.restoreEngineCache(projectPath, cacheRoot, cacheKey);
  }

  /**
   * Save engine-specific cache folders to the local cache.
   * Iterates over getEngine().cacheFolders (e.g. ['Library'] for Unity).
   */
  static async saveEngineCache(
    projectPath: string,
    cacheRoot: string,
    cacheKey: string,
    options: LocalCacheSaveOptions = {},
  ): Promise<void> {
    for (const folder of getEngine().cacheFolders) {
      await LocalCacheService.saveCacheFolder(projectPath, cacheRoot, cacheKey, folder, options);
    }
  }

  /** @deprecated Use saveEngineCache() — kept for backward compatibility */
  static async saveLibraryCache(
    projectPath: string,
    cacheRoot: string,
    cacheKey: string,
  ): Promise<void> {
    return LocalCacheService.saveEngineCache(projectPath, cacheRoot, cacheKey);
  }

  private static async restoreCacheFolder(
    projectPath: string,
    cacheRoot: string,
    cacheKey: string,
    folder: string,
    options: LocalCacheRestoreOptions = {},
  ): Promise<boolean> {
    const result = await LocalCacheService.restoreCacheFolderResult(
      projectPath,
      cacheRoot,
      cacheKey,
      folder,
      options,
    );

    return result.status === 'hit';
  }

  /**
   * Restore one cache folder, distinguishing an absent entry (`miss`) from an
   * entry that exists but could not be transferred/validated (`failed`).
   * Tries `fallbackKeys` after the exact key; a failed candidate does not stop
   * a later fallback key from being tried.
   */
  static async restoreCacheFolderResult(
    projectPath: string,
    cacheRoot: string,
    cacheKey: string,
    folder: string,
    options: LocalCacheRestoreOptions = {},
  ): Promise<CacheRestoreResult> {
    const restoreMode: LocalCacheMode = options.restoreMode ?? 'move-directory';
    const candidates = [
      cacheKey,
      ...(options.fallbackKeys || []).filter((key) => key !== cacheKey),
    ];
    let lastFailure: CacheRestoreResult | undefined;

    for (const candidateKey of candidates) {
      const isFallback = candidateKey !== cacheKey;
      // A fallback entry belongs to another key: copy it rather than move it, so it stays reusable.
      const candidateOptions: LocalCacheRestoreOptions = {
        ...options,
        restoreMode:
          isFallback && restoreMode === 'move-directory' ? 'copy-directory' : restoreMode,
      };

      const result = await LocalCacheService.restoreCacheFolderCandidate(
        projectPath,
        cacheRoot,
        candidateKey,
        folder,
        candidateOptions,
      );

      if (result.status === 'hit') {
        if (isFallback) {
          LocalCacheService.clearProfileDependentArtifacts(projectPath, folder);
        }

        return result;
      }
      if (result.status === 'failed') {
        lastFailure = result;
      }
    }

    return lastFailure ?? { status: 'miss', key: cacheKey, folder };
  }

  private static async restoreCacheFolderCandidate(
    projectPath: string,
    cacheRoot: string,
    cacheKey: string,
    folder: string,
    options: LocalCacheRestoreOptions = {},
  ): Promise<CacheRestoreResult> {
    const cachePath = path.join(cacheRoot, cacheKey, folder);

    try {
      if (!fs.existsSync(cachePath)) {
        OrchestratorLogger.log(`[LocalCache] ${folder} cache miss: ${cachePath}`);

        return { status: 'miss', key: cacheKey, folder, reason: `cache miss: ${cachePath}` };
      }

      // move-directory is the default mode (O(1) rename); tar is opt-in for cases that
      // need it (e.g. distributing cache entries via the rclone/S3 built-in container hooks).
      if (options.restoreMode !== 'tar') {
        return LocalCacheService.restoreDirectoryCache(
          projectPath,
          cachePath,
          folder,
          {
            ...options,
            restoreMode: options.restoreMode ?? 'move-directory',
          },
          cacheKey,
        );
      }

      const files = fs.readdirSync(cachePath).filter((f) => f.endsWith('.tar'));
      if (files.length === 0) {
        OrchestratorLogger.log(`[LocalCache] ${folder} cache miss (no tar files): ${cachePath}`);

        return { status: 'miss', key: cacheKey, folder, reason: 'no tar files in cache entry' };
      }

      // Find the latest tar file by modification time
      let latestFile = files[0];
      let latestMtime = fs.statSync(path.join(cachePath, files[0])).mtimeMs;
      for (let i = 1; i < files.length; i++) {
        const mtime = fs.statSync(path.join(cachePath, files[i])).mtimeMs;
        if (mtime > latestMtime) {
          latestMtime = mtime;
          latestFile = files[i];
        }
      }

      const tarPath = path.join(cachePath, latestFile);
      const dest = path.join(projectPath, folder);

      // Ensure destination exists
      fs.mkdirSync(dest, { recursive: true });

      OrchestratorLogger.log(`[LocalCache] ${folder} cache hit: restoring from ${tarPath}`);
      await OrchestratorSystem.Run(`tar -xf "${tarPath}" -C "${projectPath}"`, true);

      if (
        options.validateRestored !== false &&
        !LocalCacheService.isCacheFolderComplete(dest, folder)
      ) {
        OrchestratorLogger.logWarning(
          `[LocalCache] ${folder} restored from ${tarPath} is incomplete; discarding`,
        );
        fs.rmSync(dest, { recursive: true, force: true });

        return {
          status: 'failed',
          key: cacheKey,
          folder,
          error: new Error(`${folder} restored from ${tarPath} is incomplete`),
        };
      }

      OrchestratorLogger.log(`[LocalCache] ${folder} cache restored successfully`);

      return { status: 'hit', key: cacheKey, folder, source: tarPath };
    } catch (error: any) {
      OrchestratorLogger.logWarning(
        `[LocalCache] ${folder} cache restore failed: ${error.message}`,
      );

      return { status: 'failed', key: cacheKey, folder, error: toCacheError(error) };
    }
  }

  private static async saveCacheFolder(
    projectPath: string,
    cacheRoot: string,
    cacheKey: string,
    folder: string,
    options: LocalCacheSaveOptions = {},
  ): Promise<void> {
    try {
      await LocalCacheService.publishCacheFolder(projectPath, cacheRoot, cacheKey, folder, options);
    } catch (error: any) {
      OrchestratorLogger.logWarning(`[LocalCache] ${folder} cache save failed: ${error.message}`);
    }
  }

  /**
   * Publish one cache folder into the local cache root under
   * `<cacheRoot>/<cacheKey>/<folder>`, preserving LocalCacheService's layout.
   * Rejects when an actual save/transfer fails; skips (resolves) for the same
   * intentional no-op cases as saveEngineCache (missing/empty/incomplete
   * source, skip-on-crash/corruption, LFS pointer poisoning).
   */
  static async publishCacheFolder(
    projectPath: string,
    cacheRoot: string,
    cacheKey: string,
    folder: string,
    options: LocalCacheSaveOptions = {},
  ): Promise<void> {
    const folderPath = path.join(projectPath, folder);

    if (options.skipOnCorruptionEvidence) {
      OrchestratorLogger.logWarning(
        `[LocalCache] ${folder} save skipped: corruption-specific failure evidence found ` +
          `(unconditional block, regardless of import completion)`,
      );

      return;
    }

    if (options.skipOnCrashEvidence && !options.diagnostics?.importCompleted) {
      OrchestratorLogger.logWarning(
        `[LocalCache] ${folder} save skipped: build/test failed before asset import completed` +
          `${options.diagnostics?.crashEvidenceFound ? ' (crash evidence found)' : ''}`,
      );

      return;
    }

    if (!fs.existsSync(folderPath)) {
      OrchestratorLogger.log(`[LocalCache] ${folder} folder does not exist, skipping save`);

      return;
    }

    const entries = fs.readdirSync(folderPath);
    if (entries.length === 0) {
      OrchestratorLogger.log(`[LocalCache] ${folder} folder is empty, skipping save`);

      return;
    }

    if (!LocalCacheService.isCacheFolderComplete(folderPath, folder)) {
      OrchestratorLogger.logWarning(`[LocalCache] ${folder} folder is incomplete, skipping save`);

      return;
    }

    // LFS pointer poisoning detection: skip save if unhydrated LFS pointers found
    if (options.skipOnLfsPointerPoisoning) {
      const poisonedFiles = LocalCacheService.detectLfsPointerPoisoning(projectPath);
      if (poisonedFiles.length > 0) {
        OrchestratorLogger.logWarning(
          `[LocalCache] ${folder} cache save SKIPPED: ${poisonedFiles.length} LFS pointer file(s) detected. ` +
            `Saving this cache would poison future restores.`,
        );

        return;
      }
    }

    const cachePath = path.join(cacheRoot, cacheKey, folder);
    fs.mkdirSync(cachePath, { recursive: true });

    // move-directory is the default mode (O(1) rename); tar is opt-in for cases that
    // need it (e.g. distributing cache entries via the rclone/S3 built-in container hooks).
    if (options.saveMode !== 'tar') {
      const directorySaveMode: 'move-directory' | 'copy-directory' =
        options.saveMode === 'copy-directory' ? 'copy-directory' : 'move-directory';
      LocalCacheService.saveDirectoryCache(
        folderPath,
        cachePath,
        directorySaveMode,
        options.backgroundSave,
      );

      return;
    }

    const timestamp = Date.now();
    const prefix = folder.replace(/[^a-zA-Z0-9]/g, '-').toLowerCase();
    const tarName = `${prefix}-${timestamp}.tar`;
    const tarPath = path.join(cachePath, tarName);

    OrchestratorLogger.log(`[LocalCache] Saving ${folder} cache to ${tarPath}`);
    await OrchestratorSystem.Run(`tar -cf "${tarPath}" -C "${projectPath}" "${folder}"`, true);
    OrchestratorLogger.log(`[LocalCache] ${folder} cache saved successfully`);

    // Clean up old entries - keep latest N (default 2)
    await LocalCacheService.cleanupOldEntries(cachePath, options.maxCacheEntries ?? 2);
  }

  private static restoreDirectoryCache(
    projectPath: string,
    cachePath: string,
    folder: string,
    options: LocalCacheRestoreOptions,
    cacheKey = path.basename(path.dirname(cachePath)),
  ): CacheRestoreResult {
    const dest = path.join(projectPath, folder);

    // Wait if a background save is still writing to this cache path
    LocalCacheService.waitForBackgroundLock(cachePath);

    try {
      if (!LocalCacheService.isCacheFolderComplete(cachePath, folder)) {
        OrchestratorLogger.log(
          `[LocalCache] ${folder} directory cache miss or incomplete: ${cachePath}`,
        );

        return {
          status: 'miss',
          key: cacheKey,
          folder,
          reason: 'directory cache miss or incomplete',
        };
      }

      const entries = fs.readdirSync(cachePath);
      if (entries.length > 0 && entries.every((entry) => entry.endsWith('.tar'))) {
        OrchestratorLogger.logWarning(
          `[LocalCache] ${folder} cache at ${cachePath} contains tar archives; use cacheMode=tar to restore it`,
        );

        return {
          status: 'miss',
          key: cacheKey,
          folder,
          reason: 'cache entry contains tar archives; use cacheMode=tar to restore it',
        };
      }

      if (!LocalCacheService.clearDirectory(dest)) {
        return {
          status: 'failed',
          key: cacheKey,
          folder,
          error: new Error(`could not replace the existing destination at ${dest}`),
        };
      }

      fs.mkdirSync(path.dirname(dest), { recursive: true });
      if (options.restoreMode === 'copy-directory') {
        copyIntoPlace(cachePath, dest);
      } else {
        LocalCacheService.renameOrCopy(cachePath, dest);
      }

      if (
        options.validateRestored !== false &&
        !LocalCacheService.isCacheFolderComplete(dest, folder)
      ) {
        OrchestratorLogger.logWarning(
          `[LocalCache] ${folder} directory cache restored incomplete; discarding`,
        );
        fs.rmSync(dest, { recursive: true, force: true });

        return {
          status: 'failed',
          key: cacheKey,
          folder,
          error: new Error(`${folder} directory cache restored incomplete`),
        };
      }

      // Cross-runner path repair: fix stale workspace paths in cached metadata files.
      // Repair-over-delete pattern: preserve compiled artifacts, only fix path references.
      LocalCacheService.repairDagFiles(dest);
      LocalCacheService.repairPackageManagerPaths(dest);

      OrchestratorLogger.log(`[LocalCache] ${folder} directory cache restored successfully`);

      return { status: 'hit', key: cacheKey, folder, source: cachePath };
    } catch (error: any) {
      OrchestratorLogger.logWarning(
        `[LocalCache] ${folder} directory cache restore failed: ${error.message}`,
      );

      return { status: 'failed', key: cacheKey, folder, error: toCacheError(error) };
    }
  }

  /**
   * Scan Library/Bee/ for DAG and companion files and replace stale workspace paths
   * with the current workspace path. This prevents "stale DAG" errors
   * when Library cache is shared across runners with different workspace paths.
   *
   * Repair-over-delete: instead of deleting Bee/artifacts/ (which forces a 10-15 minute
   * full recompile), we repair paths in metadata files. The compiled artifacts (DLLs)
   * work regardless of which runner compiled them.
   *
   * Files repaired: *.dag, *.dag.json, *.dag.outputdata, *-inputdata.json
   */
  static repairDagFiles(libraryPath: string): number {
    const beePath = path.join(libraryPath, 'Bee');
    if (!fs.existsSync(beePath)) return 0;

    const currentWorkspace = path.resolve(path.join(libraryPath, '..'));
    let repaired = 0;

    const isDagOrCompanion = (name: string): boolean =>
      name.endsWith('.dag') ||
      name.endsWith('.dag.json') ||
      name.endsWith('.dag.outputdata') ||
      name.endsWith('-inputdata.json');

    const scanAndRepair = (directory: string): void => {
      let names: string[];
      try {
        names = fs.readdirSync(directory) as string[];
      } catch {
        return;
      }

      for (const name of names) {
        const fullPath = path.join(directory, name);
        try {
          const stat = fs.statSync(fullPath);
          if (typeof stat.isDirectory === 'function' && stat.isDirectory()) {
            scanAndRepair(fullPath);
            continue;
          }
        } catch {
          continue;
        }

        if (!isDagOrCompanion(name)) continue;

        try {
          const content = fs.readFileSync(fullPath, 'utf8');
          // Look for absolute paths that differ from current workspace
          // DAG files contain paths like D:\actions-runner\_work\GameClient\GameClient
          const workspacePattern =
            /([A-Z]:[\\/][^\s"';,\n]+[\\/])(?=Library[\\/]|Assets[\\/]|Packages[\\/]|Temp[\\/])/gi;
          const matches = content.match(workspacePattern);
          if (!matches) continue;

          // Find paths that differ from the current workspace
          const normalizedCurrent = currentWorkspace.replace(/\\/g, '/').toLowerCase();
          const staleRoots = new Set<string>();
          for (const match of matches) {
            const normalizedMatch = match.replace(/\\/g, '/').toLowerCase().replace(/\/$/, '');
            if (normalizedMatch !== normalizedCurrent) {
              staleRoots.add(match.replace(/[\\/]$/, ''));
            }
          }

          if (staleRoots.size === 0) continue;

          let updatedContent = content;
          for (const staleRoot of staleRoots) {
            // Replace preserving separator style (forward or back slash)
            const escapedStale = staleRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            updatedContent = updatedContent.replace(
              new RegExp(escapedStale, 'gi'),
              currentWorkspace,
            );
          }

          if (updatedContent !== content) {
            fs.writeFileSync(fullPath, updatedContent, 'utf8');
            repaired++;
          }
        } catch {
          // Skip unreadable DAG files
        }
      }
    };

    scanAndRepair(beePath);

    if (repaired > 0) {
      OrchestratorLogger.log(
        `[LocalCache] Repaired ${repaired} stale DAG/companion file(s) in Bee/`,
      );
    }

    return repaired;
  }

  /**
   * Repair absolute workspace paths in Library/PackageManager/ metadata files.
   *
   * projectResolution.json and ProjectCache contain absolute workspace paths that
   * become stale on cross-runner Library restores, causing "Could not restore
   * immutable package asset" errors and cascading CS0246 compilation failures.
   *
   * Repair-over-delete: sed-replace old runner paths with the current workspace path,
   * preserving package resolution metadata. Unity would regenerate these files from
   * manifest.json + packages-lock.json in ~5-10 seconds, but repair is instantaneous.
   * Falls back to deletion only if repair fails.
   */
  static repairPackageManagerPaths(libraryPath: string): number {
    const pmPath = path.join(libraryPath, 'PackageManager');
    if (!fs.existsSync(pmPath)) return 0;

    const currentWorkspace = path.resolve(path.join(libraryPath, '..'));
    const currentFwd = currentWorkspace.replace(/\\/g, '/');
    const currentBackEscaped = currentWorkspace.replace(/\\/g, '\\\\');
    let repaired = 0;

    const pmFiles = ['projectResolution.json', 'ProjectCache'];
    for (const fileName of pmFiles) {
      const filePath = path.join(pmPath, fileName);
      if (!fs.existsSync(filePath)) continue;

      try {
        let content = fs.readFileSync(filePath, 'utf8');
        let changed = false;

        // Forward-slash paths (e.g., D:/actions-runner-unity-dynamic-2/_work/GameClient/GameClient)
        const fwdMatch = content.match(
          /((?:[A-Z]:\/)?[\w./-]*actions-runner[^/]*\/_work\/\w+\/\w+)/,
        );
        if (fwdMatch && fwdMatch[1] !== currentFwd) {
          content = content.split(fwdMatch[1]).join(currentFwd);
          changed = true;
        }

        // Backslash-escaped paths in JSON (e.g., D:\\actions-runner-unity-dynamic-2\\_work\\...)
        const backMatch = content.match(
          /((?:[A-Z]:\\\\)?[\w.\\/-]*actions-runner[^\\]*\\\\_work\\\\\w+\\\\\w+)/,
        );
        if (backMatch && backMatch[1] !== currentBackEscaped) {
          content = content.split(backMatch[1]).join(currentBackEscaped);
          changed = true;
        }

        if (changed) {
          fs.writeFileSync(filePath, content, 'utf8');
          repaired++;
        }
      } catch {
        // Repair failed -- delete file as fallback (Unity regenerates in ~5-10s)
        try {
          fs.unlinkSync(filePath);
          OrchestratorLogger.logWarning(
            `[LocalCache] Removed ${fileName} (repair failed, Unity will regenerate)`,
          );
        } catch {
          // Ignore cleanup failures
        }
      }
    }

    if (repaired > 0) {
      OrchestratorLogger.log(
        `[LocalCache] Repaired ${repaired} PackageManager file(s) -- replaced stale workspace paths`,
      );
    }

    return repaired;
  }

  /**
   * Layered LFS pointer poisoning detection cascade.
   *
   * Layer 1 — Count comparison: compare `git lfs ls-files` pointer count vs hydrated count.
   * Layer 2 — Diff-based: if a validated commit marker exists, only scan files changed since then.
   * Layer 3 — Size heuristic: files < 200 bytes are suspect; only those get header reads.
   * Layer 4 — Full scan fallback: if anything unexpected, do the full directory scan.
   *
   * Edge cases: first run (no marker), corrupt marker, .gitattributes/.lfsconfig changes,
   * new submodules, git command failures — all fall back to full scan.
   *
   * Returns list of poisoned file paths (empty = safe to save).
   */
  static detectLfsPointerPoisoning(projectPath: string): string[] {
    const LFS_HEADER = 'version https://git-lfs.github.com/spec/v1';

    // ── Layer 1: Count comparison ──────────────────────────────────
    try {
      const lsFilesOutput = execSync('git lfs ls-files -l', {
        cwd: projectPath,
        encoding: 'utf8',
        timeout: 30_000,
        stdio: ['pipe', 'pipe', 'pipe'],
      }).trim();

      if (lsFilesOutput) {
        const lines = lsFilesOutput.split('\n').filter(Boolean);
        const pointerCount = lines.filter((line) => line.includes(' - ')).length;
        const hydratedCount = lines.filter((line) => line.includes(' * ')).length;

        if (pointerCount > 0) {
          OrchestratorLogger.logWarning(
            `[LocalCache] LFS count check: ${pointerCount} pointer(s) vs ${hydratedCount} hydrated — falling through to scan`,
          );
          // Fall through to deeper layers
        } else if (hydratedCount > 0) {
          OrchestratorLogger.log(
            `[LocalCache] LFS count check passed: all ${hydratedCount} files hydrated`,
          );
        }
      }
    } catch {
      OrchestratorLogger.log('[LocalCache] LFS count check unavailable, falling back to scan');
    }

    // ── Layer 2: Diff-based (scan only changed files since last validated commit) ──
    const markerPath = path.join(projectPath, 'Library', '.game-ci-lfs-validated-sha');
    let diffBasedResult: string[] | null = null;

    try {
      if (fs.existsSync(markerPath)) {
        const lastSha = fs.readFileSync(markerPath, 'utf8').trim();

        // Validate the SHA is a real commit
        if (/^[0-9a-f]{40}$/i.test(lastSha)) {
          // Check if .gitattributes or .lfsconfig changed — if so, skip diff-based
          const configDiff = execSync(
            `git diff --name-only ${lastSha} -- .gitattributes .lfsconfig`,
            {
              cwd: projectPath,
              encoding: 'utf8',
              timeout: 10_000,
              stdio: ['pipe', 'pipe', 'pipe'],
            },
          ).trim();

          if (!configDiff) {
            const changedFiles = execSync(`git diff --name-only ${lastSha}`, {
              cwd: projectPath,
              encoding: 'utf8',
              timeout: 30_000,
              stdio: ['pipe', 'pipe', 'pipe'],
            })
              .trim()
              .split('\n')
              .filter(Boolean);

            if (changedFiles.length === 0) {
              OrchestratorLogger.log(
                '[LocalCache] LFS diff-based check: no files changed since last validation',
              );
              return [];
            }

            // Only scan changed files that are LFS-tracked binaries
            diffBasedResult = [];
            for (const file of changedFiles) {
              const fullPath = path.join(projectPath, file);
              if (!fs.existsSync(fullPath)) continue;

              try {
                const stat = fs.statSync(fullPath);
                if (stat.size > 0 && stat.size < 200) {
                  const content = fs.readFileSync(fullPath, 'utf8');
                  if (content.startsWith(LFS_HEADER)) {
                    diffBasedResult.push(fullPath);
                  }
                }
              } catch {
                // Skip unreadable files
              }
            }

            if (diffBasedResult.length === 0) {
              OrchestratorLogger.log(
                `[LocalCache] LFS diff-based check passed: ${changedFiles.length} changed file(s) are clean`,
              );
              return [];
            }

            // Found poisoned files via diff — report and return
            OrchestratorLogger.logWarning(
              `[LocalCache] LFS diff-based check found ${diffBasedResult.length} poisoned file(s)`,
            );
          } else {
            OrchestratorLogger.log(
              '[LocalCache] LFS config files changed since last validation, using full scan',
            );
          }
        }
      }
    } catch {
      OrchestratorLogger.log('[LocalCache] LFS diff-based check unavailable, using full scan');
    }

    // If diff-based found poisoned files, return them
    if (diffBasedResult && diffBasedResult.length > 0) {
      for (const file of diffBasedResult.slice(0, 5)) {
        OrchestratorLogger.logWarning(`[LocalCache]   Poisoned: ${file}`);
      }
      return diffBasedResult;
    }

    // ── Layers 3+4: Size heuristic + full scan ─────────────────────
    const poisoned: string[] = [];
    const scanTargets = [
      path.join(projectPath, 'Library', 'ScriptAssemblies'),
      path.join(projectPath, 'Library', 'PackageCache'),
    ];

    for (const target of scanTargets) {
      if (!fs.existsSync(target)) continue;
      LocalCacheService.scanForLfsPointers(target, LFS_HEADER, poisoned);
    }

    if (poisoned.length > 0) {
      OrchestratorLogger.logWarning(
        `[LocalCache] LFS pointer poisoning detected in ${poisoned.length} file(s)`,
      );
      for (const file of poisoned.slice(0, 5)) {
        OrchestratorLogger.logWarning(`[LocalCache]   Poisoned: ${file}`);
      }
    } else {
      // Save validated SHA marker for future diff-based checks
      LocalCacheService.saveLfsValidatedSha(projectPath);
    }

    return poisoned;
  }

  /**
   * Save the current HEAD SHA as the last-validated LFS commit marker.
   */
  static saveLfsValidatedSha(projectPath: string): void {
    try {
      const sha = execSync('git rev-parse HEAD', {
        cwd: projectPath,
        encoding: 'utf8',
        timeout: 10_000,
        stdio: ['pipe', 'pipe', 'pipe'],
      }).trim();

      if (/^[0-9a-f]{40}$/i.test(sha)) {
        const markerPath = path.join(projectPath, 'Library', '.game-ci-lfs-validated-sha');
        fs.mkdirSync(path.dirname(markerPath), { recursive: true });
        fs.writeFileSync(markerPath, sha, 'utf8');
      }
    } catch {
      // Non-critical — next run will just use full scan
    }
  }

  private static scanForLfsPointers(
    directory: string,
    lfsHeader: string,
    results: string[],
    maxBytes = 200,
  ): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        LocalCacheService.scanForLfsPointers(fullPath, lfsHeader, results, maxBytes);
        continue;
      }

      if (!entry.isFile()) continue;
      const ext = entry.name.toLowerCase();
      if (!ext.endsWith('.dll') && !ext.endsWith('.so') && !ext.endsWith('.dylib')) continue;

      try {
        const stat = fs.statSync(fullPath);
        if (stat.size > maxBytes || stat.size === 0) continue;

        const content = fs.readFileSync(fullPath, 'utf8');
        if (content.startsWith(lfsHeader)) {
          results.push(fullPath);
        }
      } catch {
        // Skip unreadable files
      }
    }
  }

  private static saveDirectoryCache(
    folderPath: string,
    cachePath: string,
    saveMode: 'move-directory' | 'copy-directory',
    backgroundSave = false,
  ): void {
    // Wait if a previous background save is still in progress
    LocalCacheService.waitForBackgroundLock(cachePath);

    if (backgroundSave && saveMode === 'copy-directory') {
      LocalCacheService.spawnBackgroundSave(folderPath, cachePath);
      return;
    }

    if (!LocalCacheService.clearDirectory(cachePath)) {
      throw new Error(`could not replace the existing cache entry at ${cachePath}`);
    }

    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    if (saveMode === 'copy-directory') {
      copyIntoPlace(folderPath, cachePath);
    } else {
      LocalCacheService.renameOrCopy(folderPath, cachePath);
    }

    OrchestratorLogger.log(
      `[LocalCache] ${path.basename(folderPath)} directory cache saved successfully`,
    );
  }

  /**
   * Moves a directory, degrading to a staged copy when localCacheRoot sits on
   * another volume than the workspace: slower, but the build keeps working
   * instead of failing every restore and save.
   */
  private static renameOrCopy(source: string, destination: string): void {
    const move = moveDirectory(source, destination);
    if (move.method === 'rename') return;

    OrchestratorLogger.logWarning(
      `[LocalCache] move-directory rename failed (${move.renameError}) from ${source} to ` +
        `${destination}; copied instead. This is slower - consider configuring ` +
        `localCacheRoot on the same volume as the workspace.`,
    );
    if (move.sourceCleanupError) {
      OrchestratorLogger.logWarning(
        `[LocalCache] copied ${source} to ${destination} but could not remove the source: ${move.sourceCleanupError}`,
      );
    }
  }

  /**
   * Removes a directory so it is whole or gone, never half-deleted (see
   * removeDirectory). Returns false, with a warning, when it is still in place.
   */
  private static clearDirectory(directory: string): boolean {
    if (!fs.existsSync(directory)) return true;

    const removal = removeDirectory(directory);
    if (removal.outcome === 'kept-whole') {
      OrchestratorLogger.logWarning(
        `[LocalCache] could not set ${directory} aside for removal, kept it whole: ${removal.error}`,
      );

      return false;
    }
    if (removal.outcome === 'tombstone-left') {
      OrchestratorLogger.logWarning(
        `[LocalCache] removed ${directory} but left ${removal.tombstone} for a later sweep: ${removal.error}`,
      );
    }

    return true;
  }

  /**
   * The Node.js script a detached background save runs. It mirrors
   * copyIntoPlace and removeDirectory, which it cannot import: the copy is
   * staged in a sibling `.partial-` directory, the previous entry is set aside
   * as a `.removing-` tombstone, and only then is the copy renamed into place,
   * so the entry is never partial. The lock is always released.
   */
  static backgroundSaveScript(folderPath: string, cachePath: string, lockPath: string): string {
    return [
      `const fs = require('node:fs');`,
      `const path = require('node:path');`,
      `const folderPath = ${JSON.stringify(folderPath)};`,
      `const cachePath = ${JSON.stringify(cachePath)};`,
      `const lockPath = ${JSON.stringify(lockPath)};`,
      `const sibling = (purpose) => path.join(path.dirname(cachePath), '.' + path.basename(cachePath) + '.' + purpose + '-' + process.pid + '-' + Date.now().toString(36));`,
      `const staging = sibling('partial');`,
      `try {`,
      `  fs.mkdirSync(path.dirname(cachePath), { recursive: true });`,
      `  fs.cpSync(folderPath, staging, { recursive: true, verbatimSymlinks: true });`,
      `  if (fs.existsSync(cachePath)) {`,
      `    const tombstone = sibling('removing');`,
      `    fs.renameSync(cachePath, tombstone);`,
      `    try { fs.rmSync(tombstone, { recursive: true, force: true }); } catch {}`,
      `  }`,
      `  fs.renameSync(staging, cachePath);`,
      `} catch {`,
      `  try { fs.rmSync(staging, { recursive: true, force: true }); } catch {}`,
      `  process.exitCode = 1;`,
      `} finally {`,
      `  try { fs.unlinkSync(lockPath); } catch {}`,
      `}`,
    ].join('\n');
  }

  /**
   * Spawn a detached background process to copy the cache directory.
   * Writes a lock file with PID before starting; removes it on completion.
   */
  private static spawnBackgroundSave(folderPath: string, cachePath: string): void {
    const lockPath = path.join(path.dirname(cachePath), BACKGROUND_LOCK_FILE);
    const script = LocalCacheService.backgroundSaveScript(folderPath, cachePath, lockPath);

    try {
      // Write lock file before spawning to close the race window
      fs.mkdirSync(path.dirname(lockPath), { recursive: true });
      fs.writeFileSync(lockPath, 'pending', 'utf8');

      const child = spawn(process.execPath, ['-e', script], {
        detached: true,
        stdio: 'ignore',
      });

      // Update lock with actual PID for monitoring
      fs.writeFileSync(lockPath, String(child.pid), 'utf8');
      child.unref();

      OrchestratorLogger.log(
        `[LocalCache] Background cache save started (PID ${child.pid}) for ${path.basename(folderPath)}`,
      );
    } catch (error: any) {
      OrchestratorLogger.logWarning(
        `[LocalCache] Background save spawn failed, falling back to sync: ${error.message}`,
      );
      // Clean up lock if we wrote it
      try {
        fs.unlinkSync(lockPath);
      } catch {}
      // Fall back to synchronous save
      if (!LocalCacheService.clearDirectory(cachePath)) {
        throw new Error(`could not replace the existing cache entry at ${cachePath}`, {
          cause: error,
        });
      }
      fs.mkdirSync(path.dirname(cachePath), { recursive: true });
      copyIntoPlace(folderPath, cachePath);
    }
  }

  /**
   * Proactively sweep orphaned background-save lock files across every cache-key
   * directory under cacheRoot. A lock is orphaned when its recorded PID is no
   * longer alive, or when an incomplete/unparseable lock is older than the
   * background-save timeout. Fresh incomplete locks are preserved because the
   * writer briefly stores "pending" before replacing it with the child PID.
   *
   * waitForBackgroundLock() only self-heals reactively -- it checks a lock file
   * when a later save/restore call happens to target that exact cache key. A
   * background save killed mid-copy (runner crash, OOM kill) under a cache key
   * this run never touches would otherwise leave its lock in place indefinitely,
   * since nothing else in the process would ever look at it again. Call this once
   * at the start of a build (before any restore) to catch that case too.
   *
   * Returns the number of stale locks removed.
   */
  static sweepStaleLocks(cacheRoot: string): number {
    if (!fs.existsSync(cacheRoot)) return 0;

    let cacheKeyDirs: string[];
    try {
      cacheKeyDirs = fs
        .readdirSync(cacheRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch (error: any) {
      OrchestratorLogger.logWarning(
        `[LocalCache] Failed to scan ${cacheRoot} for stale locks: ${error.message}`,
      );

      return 0;
    }

    let swept = 0;
    for (const cacheKeyDir of cacheKeyDirs) {
      LocalCacheService.sweepAbandonedCopies(path.join(cacheRoot, cacheKeyDir));

      const lockPath = path.join(cacheRoot, cacheKeyDir, BACKGROUND_LOCK_FILE);
      if (!fs.existsSync(lockPath)) continue;

      try {
        const lockContents = fs.readFileSync(lockPath, 'utf8').trim();
        const pid = /^\d+$/.test(lockContents) ? Number(lockContents) : 0;
        if (pid > 0) {
          try {
            process.kill(pid, 0); // Signal 0 = existence check
            // Owning process is still alive -- a save is genuinely in progress.
            continue;
          } catch (error: unknown) {
            if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
              // EPERM means the process exists but is owned by another user;
              // unknown errors are likewise not proof that the lock is stale.
              continue;
            }
          }
        } else if (Date.now() - fs.statSync(lockPath).mtimeMs < BACKGROUND_LOCK_GRACE_MS) {
          continue;
        }

        fs.unlinkSync(lockPath);
        swept++;
        OrchestratorLogger.log(`[LocalCache] Swept stale background-save lock: ${lockPath}`);
      } catch (error: any) {
        OrchestratorLogger.logWarning(
          `[LocalCache] Failed to sweep lock ${lockPath}: ${error.message}`,
        );
      }
    }

    if (swept > 0) {
      OrchestratorLogger.log(`[LocalCache] Stale lock sweep complete: ${swept} lock(s) removed`);
    }

    return swept;
  }

  /**
   * Removes the `.partial-` staging and `.removing-` tombstone directories a
   * killed copy or removal left in a cache-key directory. They are never read
   * as cache entries, but they hold disk space until swept.
   */
  private static sweepAbandonedCopies(cacheKeyPath: string): void {
    try {
      const { removed, failed } = sweepAbandonedLeftovers(cacheKeyPath);
      for (const leftover of removed) {
        OrchestratorLogger.log(`[LocalCache] Swept abandoned copy: ${leftover}`);
      }
      for (const { path: leftover, error } of failed) {
        OrchestratorLogger.logWarning(
          `[LocalCache] Failed to sweep abandoned copy ${leftover}: ${error}`,
        );
      }
    } catch (error: unknown) {
      OrchestratorLogger.logWarning(
        `[LocalCache] Failed to sweep abandoned copies in ${cacheKeyPath}: ${(error as Error).message}`,
      );
    }
  }

  /**
   * Wait for a background cache save lock to be released.
   * Polls the lock file for up to 5 minutes.
   */
  private static waitForBackgroundLock(cachePath: string, timeoutMs = 300_000): void {
    const lockPath = path.join(path.dirname(cachePath), BACKGROUND_LOCK_FILE);

    if (!fs.existsSync(lockPath)) return;

    OrchestratorLogger.log('[LocalCache] Waiting for background cache save to complete...');
    const start = Date.now();
    const pollInterval = 1000;

    while (fs.existsSync(lockPath) && Date.now() - start < timeoutMs) {
      // Check if the PID is still alive
      try {
        const lockContents = fs.readFileSync(lockPath, 'utf8').trim();
        const pid = /^\d+$/.test(lockContents) ? Number(lockContents) : 0;
        if (pid > 0) {
          try {
            process.kill(pid, 0); // Signal 0 = existence check
          } catch (error: unknown) {
            if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
              // Lack of permission is evidence that the process exists, not
              // that the lock is stale. Keep waiting in that case.
              continue;
            }
            // Process is gone, remove stale lock
            OrchestratorLogger.log(
              '[LocalCache] Background save process exited, removing stale lock',
            );
            try {
              fs.unlinkSync(lockPath);
            } catch {}
            return;
          }
        }
      } catch {
        // Can't read lock, remove it
        try {
          fs.unlinkSync(lockPath);
        } catch {}
        return;
      }

      // Synchronous sleep
      const buffer = new SharedArrayBuffer(4);
      const view = new Int32Array(buffer);
      Atomics.wait(view, 0, 0, pollInterval);
    }

    // Timeout — remove lock and proceed
    if (fs.existsSync(lockPath)) {
      OrchestratorLogger.logWarning(
        '[LocalCache] Background save lock timed out, removing lock and proceeding',
      );
      try {
        fs.unlinkSync(lockPath);
      } catch {}
    }
  }

  /**
   * Remove multiple directories in parallel using Promise.all.
   * Returns paths that were successfully removed.
   */
  static async removeDirectoriesParallel(directories: string[]): Promise<string[]> {
    const existing = directories.filter((dir) => fs.existsSync(dir));
    if (existing.length === 0) return [];

    const startTime = Date.now();
    OrchestratorLogger.log(`[LocalCache] Removing ${existing.length} directories in parallel...`);

    const results = await Promise.all(
      existing.map(async (dir) => {
        try {
          await fs.promises.rm(dir, { recursive: true, force: true });
          return dir;
        } catch (error: any) {
          OrchestratorLogger.logWarning(`[LocalCache] Failed to remove ${dir}: ${error.message}`);
          return null;
        }
      }),
    );

    const removed = results.filter((r): r is string => r !== null);
    const elapsed = Date.now() - startTime;
    OrchestratorLogger.log(
      `[LocalCache] Parallel removal complete: ${removed.length}/${existing.length} in ${elapsed}ms`,
    );

    return removed;
  }

  /**
   * Restore LFS cache from the local filesystem.
   * Returns true if cache was restored, false on cache miss.
   */
  static async restoreLfsCache(
    repoPath: string,
    cacheRoot: string,
    cacheKey: string,
  ): Promise<boolean> {
    const cachePath = path.join(cacheRoot, cacheKey, 'lfs');

    try {
      if (!fs.existsSync(cachePath)) {
        OrchestratorLogger.log(`[LocalCache] LFS cache miss: ${cachePath}`);

        return false;
      }

      const files = fs.readdirSync(cachePath).filter((f) => f.endsWith('.tar'));
      if (files.length === 0) {
        OrchestratorLogger.log(`[LocalCache] LFS cache miss (no tar files): ${cachePath}`);

        return false;
      }

      // Find the latest tar file by modification time
      let latestFile = files[0];
      let latestMtime = fs.statSync(path.join(cachePath, files[0])).mtimeMs;
      for (let i = 1; i < files.length; i++) {
        const mtime = fs.statSync(path.join(cachePath, files[i])).mtimeMs;
        if (mtime > latestMtime) {
          latestMtime = mtime;
          latestFile = files[i];
        }
      }

      const tarPath = path.join(cachePath, latestFile);
      const lfsDest = path.join(repoPath, '.git', 'lfs');

      // Ensure destination exists
      fs.mkdirSync(lfsDest, { recursive: true });

      OrchestratorLogger.log(`[LocalCache] LFS cache hit: restoring from ${tarPath}`);
      await OrchestratorSystem.Run(
        `tar -xf "${tarPath}" -C "${path.join(repoPath, '.git')}"`,
        true,
      );
      OrchestratorLogger.log(`[LocalCache] LFS cache restored successfully`);

      return true;
    } catch (error: any) {
      OrchestratorLogger.logWarning(`[LocalCache] LFS cache restore failed: ${error.message}`);

      return false;
    }
  }

  /**
   * Save .git/lfs folder to the local cache as a tar archive.
   * Keeps only the latest 2 cache entries.
   */
  static async saveLfsCache(
    repoPath: string,
    cacheRoot: string,
    cacheKey: string,
    maxCacheEntries: number = 2,
  ): Promise<void> {
    const lfsPath = path.join(repoPath, '.git', 'lfs');

    try {
      if (!fs.existsSync(lfsPath)) {
        OrchestratorLogger.log(`[LocalCache] LFS folder does not exist, skipping save`);

        return;
      }

      const entries = fs.readdirSync(lfsPath);
      if (entries.length === 0) {
        OrchestratorLogger.log(`[LocalCache] LFS folder is empty, skipping save`);

        return;
      }

      const cachePath = path.join(cacheRoot, cacheKey, 'lfs');
      fs.mkdirSync(cachePath, { recursive: true });

      const timestamp = Date.now();
      const tarName = `lfs-${timestamp}.tar`;
      const tarPath = path.join(cachePath, tarName);

      OrchestratorLogger.log(`[LocalCache] Saving LFS cache to ${tarPath}`);
      await OrchestratorSystem.Run(
        `tar -cf "${tarPath}" -C "${path.join(repoPath, '.git')}" lfs`,
        true,
      );
      OrchestratorLogger.log(`[LocalCache] LFS cache saved successfully`);

      // Clean up old entries - keep latest N (default 2)
      await LocalCacheService.cleanupOldEntries(cachePath, maxCacheEntries);
    } catch (error: any) {
      OrchestratorLogger.logWarning(`[LocalCache] LFS cache save failed: ${error.message}`);
    }
  }

  /**
   * Remove cache entries older than maxAgeDays from the cache root.
   */
  static async garbageCollect(
    cacheRoot: string,
    maxAgeDays: number = 7,
    minCacheEntries: number = 0,
  ): Promise<void> {
    try {
      if (!fs.existsSync(cacheRoot)) {
        OrchestratorLogger.log(`[LocalCache] Cache root does not exist, nothing to collect`);

        return;
      }

      const now = Date.now();
      const maxAgeMs = maxAgeDays * 24 * 60 * 60 * 1000;
      const entries = fs
        .readdirSync(cacheRoot)
        .map((name) => {
          const entryPath = path.join(cacheRoot, name);
          try {
            const stat = fs.statSync(entryPath);
            return { name, entryPath, isDir: stat.isDirectory(), mtimeMs: stat.mtimeMs };
          } catch {
            return { name, entryPath, isDir: false, mtimeMs: 0 };
          }
        })
        // Leave only explicitly provisioned generation stores to their own retention.
        .filter(
          (e) =>
            e.isDir &&
            (e.name !== 'library-v1' ||
              !fs.existsSync(path.join(e.entryPath, '.game-ci-generations'))),
        )
        .sort((a, b) => b.mtimeMs - a.mtimeMs);

      let removedCount = 0;

      for (const entry of entries) {
        const remaining = entries.length - removedCount;
        if (minCacheEntries > 0 && remaining <= minCacheEntries) {
          break;
        }
        if (now - entry.mtimeMs > maxAgeMs) {
          try {
            fs.rmSync(entry.entryPath, { recursive: true, force: true });
            removedCount++;
            OrchestratorLogger.log(`[LocalCache] Garbage collected: ${entry.entryPath}`);
          } catch (error: any) {
            OrchestratorLogger.logWarning(
              `[LocalCache] Failed to garbage collect ${entry.entryPath}: ${error.message}`,
            );
          }
        }
      }

      OrchestratorLogger.log(
        `[LocalCache] Garbage collection complete: ${removedCount} entries removed`,
      );
    } catch (error: any) {
      OrchestratorLogger.logWarning(`[LocalCache] Garbage collection failed: ${error.message}`);
    }
  }

  /**
   * Clean up old tar files in a cache directory, keeping only the latest N.
   */
  private static async cleanupOldEntries(cachePath: string, keepCount: number): Promise<void> {
    try {
      const files = fs
        .readdirSync(cachePath)
        .filter((f) => f.endsWith('.tar'))
        .map((f) => ({
          name: f,
          mtime: fs.statSync(path.join(cachePath, f)).mtimeMs,
        }))
        .sort((a, b) => b.mtime - a.mtime);

      if (files.length > keepCount) {
        const toRemove = files.slice(keepCount);
        for (const file of toRemove) {
          const filePath = path.join(cachePath, file.name);
          fs.unlinkSync(filePath);
          OrchestratorLogger.log(`[LocalCache] Cleaned up old cache entry: ${filePath}`);
        }
      }
    } catch (error: any) {
      OrchestratorLogger.logWarning(`[LocalCache] Cleanup of old entries failed: ${error.message}`);
    }
  }

  static isCacheFolderComplete(folderPath: string, folder: string): boolean {
    try {
      if (!fs.existsSync(folderPath)) return false;

      const entries = fs.readdirSync(folderPath);
      if (entries.length === 0) return false;

      if (folder.replace(/\\/g, '/').split('/').pop() !== 'Library') {
        return true;
      }

      const skeletonMarkers = [
        path.join(folderPath, 'ArtifactDB'),
        path.join(folderPath, 'assetDatabase.info'),
      ];
      for (const marker of skeletonMarkers) {
        if (fs.existsSync(marker)) {
          const stat = fs.statSync(marker);
          if (stat.size === 0) {
            return false;
          }
        }
      }

      return true;
    } catch {
      return false;
    }
  }

  static clearProfileDependentArtifacts(projectPath: string, folder: string): string[] {
    const folderName = folder.replace(/\\/g, '/').split('/').pop();
    if (folderName !== 'Library') {
      return [];
    }

    const libraryPath = path.join(projectPath, folder);

    return LocalCacheService.removeCacheSubfolders(libraryPath, ['ScriptAssemblies', 'Bee']);
  }

  static removeCacheSubfolders(rootPath: string, subfolders: string[]): string[] {
    const removed: string[] = [];

    for (const subfolder of subfolders) {
      const target = path.join(rootPath, subfolder);
      try {
        if (fs.existsSync(target)) {
          fs.rmSync(target, { recursive: true, force: true });
          removed.push(target);
          OrchestratorLogger.log(`[LocalCache] Cleared profile-dependent cache folder: ${target}`);
        }
      } catch (error: any) {
        OrchestratorLogger.logWarning(`[LocalCache] Failed to clear ${target}: ${error.message}`);
      }
    }

    return removed;
  }
}
