import fs from 'node:fs';
import { syncDllTimestamps, type DllStamp } from './dll-timestamps';
import { ensureHydrated, type LibraryLfsPolicy } from './library-lfs';
import { findLfsPointerBinaries } from './lfs-pointer-binaries';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

export interface LibraryPolicy {
  root: string;
  scope: string;
  fallbackScopes?: string[];
  seeds?: string[];
  readOnly?: boolean;
  retain?: number;
  transfer?: 'snapshot' | 'rotate';
  requireWarm?: boolean;
  minFreeGiB?: number;
  preserveDllTimestamps?: boolean;
  lfs?: LibraryLfsPolicy;
}

interface Context {
  projectPath?: string;
  targetPlatform?: string;
  editorVersion?: string;
  engineVersion?: string;
  branch?: string;
  hostOS?: string;
  engine?: string;
  profile?: string;
  buildProfile?: string;
}

interface Manifest {
  id: string;
  scope: string;
  family: string;
  packages: string;
  branch: string;
  saved: number;
  quality: 'complete' | 'floor';
  databases: number[];
  dlls?: DllStamp[];
}

type Candidate = { directory: string; manifest: Manifest; rank: number };
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const marker = '.game-ci-generation.json';
const managed = '.game-ci-managed';
const prefix = '[LibraryCache] ';
const report = (message: string) => console.info(prefix + message);
const warn = (error: unknown) => console.warn(prefix + String(error));

// Short forms stay on the current worker and checkout. Sharing between
// projects, refs or clones requires choosing an explicit trusted JSON scope.
function policyFrom(text: string, context: Context): LibraryPolicy {
  if (text === 'retained' || text === 'rotate') {
    const identity = [
      os.hostname(),
      fs.realpathSync(context.projectPath || '.'),
      context.profile || '',
      context.buildProfile || '',
      process.env.GITHUB_REPOSITORY_ID || process.env.GITHUB_REPOSITORY || '',
      process.env.GITHUB_EVENT_NAME || '',
      process.env.GITHUB_REF || context.branch || '',
    ];
    return {
      root: path.join(os.homedir(), '.game-ci', 'unity-libraries'),
      scope: 'checkout-' + hash(JSON.stringify(identity)),
      transfer: text === 'rotate' ? 'rotate' : 'snapshot',
      retain: 2,
      minFreeGiB: 5,
    };
  }
  if (!text.trimStart().startsWith('{')) {
    throw new Error(
      'Choose libraryCachePolicy retained, rotate, off, or JSON with absolute root and scope',
    );
  }
  const p = JSON.parse(text);
  if (
    !p ||
    typeof p.root !== 'string' ||
    !path.isAbsolute(p.root) ||
    typeof p.scope !== 'string' ||
    !p.scope.trim() ||
    ![p.readOnly, p.requireWarm, p.preserveDllTimestamps].every(
      (v) => v === undefined || typeof v === 'boolean',
    ) ||
    ![p.seeds, p.fallbackScopes].every(
      (v) =>
        v === undefined || (Array.isArray(v) && v.every((s) => typeof s === 'string' && s.trim())),
    ) ||
    p.seeds?.some((s) => !path.isAbsolute(s)) ||
    (p.minFreeGiB !== undefined && (!Number.isFinite(p.minFreeGiB) || p.minFreeGiB < 0)) ||
    (p.transfer !== undefined && !['snapshot', 'rotate'].includes(p.transfer)) ||
    (p.retain !== undefined && (!Number.isSafeInteger(p.retain) || p.retain < 2))
  ) {
    throw new Error(
      'Invalid libraryCachePolicy: supply absolute root/seed paths, a scope and retain >= 2',
    );
  }
  return p;
}

function directory(folder: string) {
  return fs.lstatSync(folder, { throwIfNoEntry: false })?.isDirectory();
}

function fingerprint(project: string) {
  return hash(
    ['manifest.json', 'packages-lock.json']
      .map((name) => {
        const file = path.join(project, 'Packages', name);
        return fs.existsSync(file) ? hash(fs.readFileSync(file, 'utf8')) : '-';
      })
      .join(':'),
  );
}

// Small constant-time probes, including both sides of Unity's Artifacts → DataStore change.
function databases(library: string) {
  if (
    !directory(library) ||
    !['Artifacts', 'DataStore'].some((name) => directory(path.join(library, name)))
  ) {
    throw new Error('Missing Unity artifact store');
  }
  return ['SourceAssetDB', 'ArtifactDB'].map((name) => {
    const stat = fs.lstatSync(path.join(library, name));
    if (!stat.isFile() || !stat.size) throw new Error('Invalid ' + name);
    return stat.size;
  });
}

function readManifest(library: string): Manifest {
  const file = path.join(library, marker);
  if (!fs.lstatSync(file).isFile()) throw new Error('Invalid cache manifest');
  const m = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (
    !['complete', 'floor'].includes(m.quality) ||
    !Number.isSafeInteger(m.saved) ||
    typeof m.id !== 'string' ||
    !/^[0-9a-f-]{36}$/.test(m.id) ||
    !databases(library).every((size, i) => m.databases[i] === size)
  ) {
    throw new Error('Incomplete Library generation');
  }
  return m;
}

function copy(source: string, destination: string, minFreeGiB = 0) {
  const target = path.dirname(destination);
  const reserve = minFreeGiB * 1024 ** 3;
  let budget = 0;
  function checkFree(bytes: number) {
    if (!reserve || budget > bytes) {
      budget -= bytes;
      return;
    }
    const { bavail, bsize } = fs.statfsSync(target);
    if (bavail * bsize - bytes < reserve)
      throw new Error('Insufficient free space for Library staging on ' + target);
    // Re-check every 256 MiB. Other workers may be staging at the same time.
    budget = Math.min(256 * 1024 ** 2, bavail * bsize - bytes - reserve);
  }
  checkFree(0);
  fs.cpSync(source, destination, {
    recursive: true,
    preserveTimestamps: true,
    mode: fs.constants.COPYFILE_FICLONE,
    // Never follow project links or hardlink mutable Unity databases to a shared seed.
    filter: (file) => {
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) throw new Error('Linked Library entry: ' + file);
      if (stat.isFile()) checkFree(stat.size);
      return true;
    },
  });
}

/** Optional, separate from the existing move/copy/tar cache and its GC. */
export class LibraryGenerations {
  private readonly project: string;
  private readonly library: string;
  private readonly family: string;
  private readonly packages: string;
  private readonly branch: string;
  private readonly started = Date.now();
  private stopped = false;
  private dlls?: DllStamp[];

  private constructor(
    private readonly policy: LibraryPolicy,
    context: Context,
  ) {
    this.project = path.resolve(context.projectPath || '.');
    this.library = path.join(this.project, 'Library');
    const version = context.editorVersion || context.engineVersion;
    const editor =
      version && version !== 'auto'
        ? version
        : fs
            .readFileSync(path.join(this.project, 'ProjectSettings', 'ProjectVersion.txt'), 'utf8')
            .match(/^m_EditorVersion:\s*(\S+)/m)?.[1];
    if (!editor || !context.targetPlatform || (context.engine && context.engine !== 'unity')) {
      throw new Error('libraryCachePolicy needs Unity, an editor version and a target platform');
    }
    for (const root of [policy.root, ...(policy.seeds || [])]) {
      const relative = path.relative(this.library, root);
      if (
        relative !== '..' &&
        !relative.startsWith('..' + path.sep) &&
        !path.isAbsolute(relative)
      ) {
        throw new Error('Library cache root must be outside Library');
      }
    }
    this.family = hash(
      JSON.stringify([
        editor,
        context.targetPlatform,
        context.hostOS || process.platform,
        process.arch,
      ]),
    );
    this.packages = fingerprint(this.project);
    this.branch =
      context.branch || process.env.GITHUB_HEAD_REF || process.env.GITHUB_REF_NAME || '';
  }

  static enabled(text: string | undefined): boolean {
    return !!text && text !== 'off';
  }

  /**
   * Call before a build without generations. It can change the Library, so a
   * receipt left by an earlier generation job no longer proves a clean workspace.
   */
  static discardReceipt(projectPath: string | undefined): void {
    const receipt = path.join(path.resolve(projectPath || '.'), 'Library', marker);
    try {
      fs.rmSync(receipt, { force: true });
    } catch (error) {
      warn('Cannot discard the receipt ' + receipt + ': ' + error);
    }
  }

  static begin(text: string | undefined, context: Context): LibraryGenerations | undefined {
    if (!LibraryGenerations.enabled(text)) return undefined;
    const session = new LibraryGenerations(policyFrom(text, context), context);
    if (session.policy.lfs !== undefined) ensureHydrated(session.project, session.policy.lfs);
    const source = session.restore();
    report(
      'restore=' +
        source +
        ' transfer=' +
        (session.policy.transfer || 'snapshot') +
        ' elapsedMs=' +
        (Date.now() - session.started),
    );
    if (source === 'miss' && session.policy.requireWarm) {
      throw new Error('No compatible warm Library available. Seed this scope before running.');
    }
    if (session.policy.preserveDllTimestamps) {
      try {
        session.dlls = syncDllTimestamps(session.project, session.dlls);
      } catch (error) {
        warn(error);
        session.dlls = undefined;
      }
    } else session.dlls = undefined;
    return session;
  }

  private slot(root: string, scope: string) {
    return path.join(root, 'library-v1', this.family, hash(scope));
  }

  private list(root: string, scope: string): Candidate[] {
    const slot = this.slot(root, scope);
    const result: Candidate[] = [];
    try {
      if (!directory(slot)) return result;
      for (const item of fs.readdirSync(slot, { withFileTypes: true })) {
        if (!item.isDirectory() || !/^[0-9a-f-]{36}$/.test(item.name)) continue;
        const folder = path.join(slot, item.name);
        try {
          const m = readManifest(folder);
          if (m.id !== item.name || m.family !== this.family || m.scope !== scope) continue;
          const rank =
            (m.packages === this.packages ? 4 : 0) +
            (m.branch === this.branch ? 2 : 0) +
            (m.quality === 'complete' ? 1 : 0);
          result.push({ directory: folder, manifest: m, rank });
        } catch (error) {
          warn(error);
        }
      }
    } catch (error) {
      warn(error);
    }
    return result;
  }

  // Serialize consuming reads and pruning. A busy (or crash-abandoned) lock
  // degrades to copies and deferred pruning, never a cold cache or unsafe steal.
  private withSlotLock(slot: string, action: () => void) {
    const lock = path.join(slot, '.rotation-lock');
    try {
      fs.mkdirSync(lock);
    } catch (error) {
      warn('Skipping rotation and pruning, cannot acquire ' + lock + ': ' + error);
      return;
    }
    try {
      action();
    } finally {
      try {
        fs.rmdirSync(lock);
      } catch (error) {
        warn(error);
      }
    }
  }

  private restore(): string {
    const { root, scope, seeds = [], fallbackScopes = [] } = this.policy;
    const receipt = path.join(this.library, marker);
    const owner = path.join(this.library, managed);
    if (fs.existsSync(this.library)) {
      if (!directory(this.library)) throw new Error('Refusing to replace a linked Library');
      if (fs.existsSync(receipt)) {
        let m: Manifest | undefined;
        try {
          m = readManifest(this.library);
        } catch (error) {
          warn(error);
        }
        if (
          m &&
          m.family === this.family &&
          m.scope === scope &&
          m.packages === this.packages &&
          m.quality === 'complete' &&
          m.branch === this.branch
        ) {
          // Consume the receipt before Unity starts. A killed run cannot appear clean.
          fs.unlinkSync(receipt);
          this.dlls = m.dlls;
          return 'workspace';
        }
      }
      // Never remove unmanaged workspaces. Only a session-owned Library can be swapped.
      if (!fs.existsSync(owner) && fs.readdirSync(this.library).length) return 'miss';
      // A receipt for another identity cannot remain valid after this run starts.
      if (fs.existsSync(receipt)) fs.unlinkSync(receipt);
    }
    const candidates = [...new Set([scope, ...fallbackScopes])].flatMap((key) =>
      [...new Set([root, ...seeds])]
        .flatMap((store) => this.list(store, key))
        .sort((a, b) => b.rank - a.rank || b.manifest.saved - a.manifest.saved),
    );
    // Only consume the newest local exact hit, and only with a second sealed
    // complete generation in reserve. Seed roots and cross-profile hits are read-only.
    if (
      this.policy.transfer === 'rotate' &&
      !this.policy.readOnly &&
      !fs.existsSync(this.library)
    ) {
      const head = candidates[0];
      let moved = false;
      if (head?.rank === 7 && path.dirname(head.directory) === this.slot(root, scope)) {
        this.withSlotLock(this.slot(root, scope), () => {
          const complete = this.list(root, scope)
            .filter((entry) => entry.manifest.quality === 'complete')
            .sort(
              (a, b) =>
                b.manifest.saved - a.manifest.saved || b.manifest.id.localeCompare(a.manifest.id),
            );
          if (complete.length < 2 || complete[0].directory !== head.directory) return;
          try {
            fs.renameSync(head.directory, this.library);
            moved = true;
          } catch (error) {
            warn(error);
          }
        });
      }
      if (moved) {
        fs.unlinkSync(receipt);
        fs.writeFileSync(owner, '1');
        this.dlls = head.manifest.dlls;
        return 'rotate';
      }
    }
    for (const candidate of candidates) {
      const staging = this.library + '.stage-' + randomUUID();
      const backup = this.library + '.previous-' + randomUUID();
      try {
        copy(candidate.directory, staging, this.policy.minFreeGiB);
        const restored = readManifest(staging);
        if (restored.id !== candidate.manifest.id) throw new Error('Changed cache generation');
        fs.unlinkSync(path.join(staging, marker));
        fs.writeFileSync(path.join(staging, managed), '1');
        const replace = fs.existsSync(this.library);
        if (replace) fs.renameSync(this.library, backup);
        try {
          fs.renameSync(staging, this.library);
        } catch (error) {
          if (replace) fs.renameSync(backup, this.library);
          throw error;
        }
        if (replace) {
          try {
            fs.rmSync(backup, { recursive: true });
          } catch (error) {
            warn(error);
          }
        }
        report(
          'generation=' + restored.id + ' scope=' + restored.scope + ' quality=' + restored.quality,
        );
        this.dlls = restored.dlls;
        return restored.scope !== scope
          ? 'fallback-scope'
          : restored.packages !== this.packages
            ? 'fallback-packages'
            : restored.branch !== this.branch
              ? 'fallback-branch'
              : 'exact';
      } catch (error) {
        warn(error);
      } finally {
        try {
          fs.rmSync(staging, { force: true, recursive: true });
        } catch (error) {
          warn(error);
        }
      }
    }
    return 'miss';
  }

  publish(quality: 'complete' | 'floor' = 'complete'): void {
    if (this.policy.readOnly || this.stopped) return;
    this.stopped = true;
    const { root, scope, retain = 2 } = this.policy;
    const slot = this.slot(root, scope);
    const id = randomUUID();
    const staging = path.join(slot, '.stage-' + id);
    const start = Date.now();
    try {
      const pointers = findLfsPointerBinaries(this.library);
      if (pointers.length)
        throw new Error(
          'Not publishing a Library with ' +
            pointers.length +
            ' unhydrated Git LFS binaries, first: ' +
            pointers[0],
        );
      const manifest: Manifest = {
        id,
        scope,
        quality,
        family: this.family,
        branch: this.branch,
        saved: this.started,
        packages: fingerprint(this.project),
        databases: databases(this.library),
        dlls: this.dlls,
      };
      const store = path.join(root, 'library-v1');
      fs.mkdirSync(store, { recursive: true });
      if (!directory(store)) throw new Error('Refusing a linked generation store');
      const ownership = path.join(store, '.game-ci-generations');
      if (!fs.existsSync(ownership)) {
        try {
          fs.writeFileSync(ownership, '1', { flag: 'wx' });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
      }
      fs.mkdirSync(slot, { recursive: true });
      if (!directory(slot)) throw new Error('Refusing a linked cache slot');
      const json = JSON.stringify(manifest);
      const owner = path.join(this.library, managed);
      if (
        this.policy.transfer === 'rotate' &&
        quality === 'complete' &&
        fs.statSync(this.library).dev === fs.statSync(slot).dev
      ) {
        // Seal before rename. On interruption either the workspace or a complete
        // generation exists. Never unlink the source on a failed move.
        fs.writeFileSync(owner, '1');
        fs.writeFileSync(path.join(this.library, marker), json);
        fs.renameSync(this.library, path.join(slot, id));
      } else {
        copy(this.library, staging, this.policy.minFreeGiB);
        fs.writeFileSync(path.join(staging, marker), json);
        readManifest(staging);
        // Adopt the workspace before the generation is visible. A run killed in
        // between must not leave an unmanaged Library that blocks warm restores.
        const adopting = !fs.existsSync(owner);
        try {
          fs.writeFileSync(owner, '1');
          fs.renameSync(staging, path.join(slot, id));
        } catch (error) {
          if (adopting) fs.rmSync(owner, { force: true });
          throw error;
        }
        fs.writeFileSync(path.join(this.library, marker), json);
      }
      report('published=' + id + ' quality=' + quality + ' elapsedMs=' + (Date.now() - start));
      // Never evict a successful generation for a floor or an older job finishing late.
      const trash: string[] = [];
      this.withSlotLock(slot, () => {
        const entries = this.list(root, scope).sort(
          (a, b) =>
            b.manifest.saved - a.manifest.saved || b.manifest.id.localeCompare(a.manifest.id),
        );
        for (const type of ['complete', 'floor']) {
          for (const old of entries
            .filter((e) => e.manifest.quality === type)
            .slice(type === 'floor' ? 1 : retain)) {
            const retired = path.join(slot, '.retired-' + old.manifest.id);
            try {
              fs.renameSync(old.directory, retired);
              trash.push(retired);
            } catch (error) {
              warn(error);
            }
          }
        }
      });
      // Deleting large trees stays outside the critical section.
      for (const retired of trash) {
        try {
          fs.rmSync(retired, { recursive: true });
        } catch (error) {
          warn(error);
        }
      }
    } catch (error) {
      warn(error);
    } finally {
      try {
        fs.rmSync(staging, { force: true, recursive: true });
      } catch (error) {
        warn(error);
      }
    }
  }
}
