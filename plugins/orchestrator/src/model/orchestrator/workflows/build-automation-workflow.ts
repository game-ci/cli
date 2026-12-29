import OrchestratorLogger from '../services/core/orchestrator-logger';
import { OrchestratorFolders } from '../options/orchestrator-folders';
import { OrchestratorStepParameters } from '../options/orchestrator-step-parameters';
import { WorkflowInterface } from './workflow-interface';
import { CommandHookService } from '../services/hooks/command-hook-service';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { LibraryGenerations } from '../services/cache/library-generations';
import fs from 'node:fs';
import Orchestrator from '../orchestrator';
import { ContainerHookService } from '../services/hooks/container-hook-service';
import { MiddlewareService } from '../services/hooks/middleware-service';
import { CacheCheckpointService } from '../services/cache/cache-checkpoint-service';
import { PreflightService } from '../services/preflight';
import { getEngine } from '../../engine';
import {
  UnityBuildDiagnosticsService,
  UnityFailureCategory,
  UnityRunDiagnostics,
} from '../services/reliability/unity-build-diagnostics-service';

/** What ties failure diagnostics to the current generation run. */
interface GenerationRun {
  receiptId: string;
  /** ArtifactDB's modification time before Unity started, 0 without a database. */
  artifactDbMtimeBeforeMs: number;
}

export class BuildAutomationWorkflow implements WorkflowInterface {
  async run(orchestratorStepState: OrchestratorStepParameters) {
    return await BuildAutomationWorkflow.standardBuildAutomation(
      orchestratorStepState.image,
      orchestratorStepState,
    );
  }

  private static async standardBuildAutomation(
    baseImage: string,
    orchestratorStepState: OrchestratorStepParameters,
  ) {
    // TODO accept post and pre build steps as yaml files in the repo
    OrchestratorLogger.log(`Orchestrator is running standard build automation`);

    let output = '';

    output += await ContainerHookService.RunPreBuildSteps(orchestratorStepState);
    OrchestratorLogger.logWithTime('Configurable pre build step(s) time');

    // Preflight gate: fast no-engine validation before any expensive build
    // dispatch. Fail-fast -- a failing preflight check aborts the build with
    // a clear error instead of paying minutes/hours of build cost.
    await BuildAutomationWorkflow.runPreflight();

    OrchestratorLogger.log(baseImage);
    OrchestratorLogger.logLine(` `);
    OrchestratorLogger.logLine('Starting build automation job');

    // Local Library/LFS caching for the bare-host `local`/`local-system`
    // provider strategy -- mirrors the restore step plugin-lifecycle.ts runs
    // in beforeLocalBuild() for the unity-builder integration surface, but
    // calls LocalCacheService directly instead of going through that surface
    // (this code path is the standalone `game-ci orchestrate` CLI command).
    const bp = Orchestrator.buildParameters;
    const useGenerations = LibraryGenerations.enabled(bp.libraryCachePolicy);
    if (useGenerations && !BuildAutomationWorkflow.isBareLocalProvider) {
      throw new Error('libraryCachePolicy needs a local or local-system provider');
    }
    const localCacheState = await BuildAutomationWorkflow.restoreLocalCacheIfEnabled();
    const library = useGenerations
      ? LibraryGenerations.begin(bp.libraryCachePolicy, bp)
      : undefined;
    if (!useGenerations && BuildAutomationWorkflow.isBareLocalProvider) {
      LibraryGenerations.discardReceipt(bp.projectPath);
    }
    // A successful log-stream/post-build process does not imply Unity succeeded.
    // Bind the runsteps exit status to this invocation, never to a retained log.
    const receiptId = library ? randomUUID() : '';
    const generationRun = library
      ? { receiptId, artifactDbMtimeBeforeMs: BuildAutomationWorkflow.artifactDbMtimeMs() }
      : undefined;
    const receipt = path.join(process.cwd(), 'temp', 'job-log.txt.' + receiptId);

    try {
      output += await Orchestrator.Provider.runTaskInWorkflow(
        Orchestrator.buildParameters.buildGuid,
        baseImage.toString(),
        (library ? 'export GAME_CI_RECEIPT=' + receiptId + '\n' : '') +
          BuildAutomationWorkflow.BuildWorkflow,
        `/${OrchestratorFolders.buildVolumeFolder}`,
        `/${OrchestratorFolders.buildVolumeFolder}/`,
        orchestratorStepState.environment,
        orchestratorStepState.secrets,
      );
      OrchestratorLogger.logWithTime('Build time');

      if (library) {
        const code = fs.existsSync(receipt) ? fs.readFileSync(receipt, 'utf8').trim() : 'missing';
        if (code !== '0') throw new Error('Unity runsteps exit status: ' + code);
      }
      library?.publish();
      await BuildAutomationWorkflow.saveLocalCacheIfEnabled(localCacheState);
    } catch (error) {
      // runTaskInWorkflow threw -- Unity's build/test run failed. Previously
      // saveLocalCacheIfEnabled was structurally unreachable from here (it
      // sat after this call, on the success-only path), so a crash *after*
      // import already completed discarded a Library that was otherwise
      // fine to keep. Evaluate an opt-in "cache floor" save before
      // re-throwing -- this never swallows or replaces the original
      // failure, it only banks a cache alongside it.
      if (library && bp.localCacheSaveOnFailure) {
        const diagnostics = BuildAutomationWorkflow.analyzeRunForCacheFloor(generationRun);
        if (
          diagnostics?.importCompleted &&
          !diagnostics.crashEvidenceFound &&
          !BuildAutomationWorkflow.isCorruptionSpecificCategory(diagnostics.failureCategory)
        ) {
          library.publish('floor');
        }
      }
      await BuildAutomationWorkflow.saveLocalCacheOnFailureIfEnabled(
        localCacheState,
        generationRun,
      );

      throw error;
    } finally {
      if (library) {
        try {
          fs.rmSync(receipt, { force: true });
        } catch {
          OrchestratorLogger.logWarning('Unable to remove Unity exit receipt');
        }
      }
    }

    output += await ContainerHookService.RunPostBuildSteps(orchestratorStepState);
    OrchestratorLogger.logWithTime('Configurable post build step(s) time');

    OrchestratorLogger.log(`Orchestrator finished running standard build automation`);

    return output;
  }

  /**
   * Load and execute the configured preflight suite. Skips silently when
   * `preflightSuite` is empty (preserves behaviour for callers that have
   * not opted in). On failure, throws and aborts the build automation.
   */
  private static async runPreflight(): Promise<void> {
    const suitePath = Orchestrator.buildParameters?.preflightSuite;

    // Empty string or undefined -> opt-out. Use 'default' to run the
    // built-in fallback suite when no .game-ci/preflight-suite.yml exists.
    if (!suitePath) {
      OrchestratorLogger.log('Preflight: skipped (no preflightSuite configured)');
      return;
    }

    OrchestratorLogger.log(`Preflight: running suite '${suitePath}'`);
    const suite = PreflightService.loadSuite(suitePath === 'default' ? undefined : suitePath);
    const results = await PreflightService.executeSuite(suite);
    PreflightService.reportResults(results);
    OrchestratorLogger.logWithTime('Preflight time');

    if (!results.passed) {
      const failedAt = results.failedAt ?? -1;
      const failedCheck = failedAt >= 0 ? results.results[failedAt] : undefined;
      const detail = failedCheck
        ? `check '${failedCheck.checkId}': ${failedCheck.error ?? 'no error message'}`
        : 'unknown failure';
      throw new Error(`Preflight suite '${suite.name}' failed at ${detail}`);
    }
  }

  /**
   * True for game-ci/orchestrator's bare-host `local`/`local-system` provider
   * strategy (both backed by LocalOrchestrator -- see
   * plugins/orchestrator/src/cli-plugin/index.ts). Non-containerized like
   * aws/k8s/local-docker's remote-dispatch cousins (test, gcp-cloud-run,
   * github-actions, ...), but unlike those it actually needs to invoke Unity
   * directly on this machine.
   */
  private static get isBareLocalProvider(): boolean {
    const isContainerized =
      Orchestrator.buildParameters.providerStrategy === 'aws' ||
      Orchestrator.buildParameters.providerStrategy === 'k8s' ||
      Orchestrator.buildParameters.providerStrategy === 'local-docker';

    return (
      !isContainerized &&
      (Orchestrator.buildParameters.providerStrategy === 'local' ||
        Orchestrator.buildParameters.providerStrategy === 'local-system')
    );
  }

  /**
   * Restore Library/LFS caches via LocalCacheService before Unity runs, for
   * the bare-host `local`/`local-system` provider strategy only. Mirrors
   * plugin-lifecycle.ts's beforeLocalBuild() local-cache-restore block.
   *
   * LocalCacheService's restore methods already catch and log their own
   * errors internally (a cache miss or restore failure returns
   * false/void rather than throwing), so a first run with no cache yet is
   * expected to log a miss and fall through -- not fail the build. The
   * try/catch here is an extra safety net around resolveCacheRoot /
   * generateCacheKey / generateCacheKeyCandidates, which are cheap sync
   * calls but are still wrapped so that any unexpected error here can never
   * abort the build.
   */
  private static async restoreLocalCacheIfEnabled(): Promise<
    { cacheRoot: string; cacheKey: string } | undefined
  > {
    const bp = Orchestrator.buildParameters;
    if (!BuildAutomationWorkflow.isBareLocalProvider || !bp.localCacheEnabled) {
      return undefined;
    }

    try {
      const { LocalCacheService } = await import('../services/cache/local-cache-service');
      const cacheRoot = LocalCacheService.resolveCacheRoot(bp as any) || '';
      const cacheKey =
        LocalCacheService.generateCacheKey(bp.targetPlatform, bp.editorVersion, bp.branch || '') ||
        '';

      // GITHUB_WORKSPACE for the bare-local provider is process.cwd() (see
      // the isBareLocalProvider branch of BuildWorkflow below); the project
      // itself lives at process.cwd()/<projectPath> underneath that.
      const workspacePath = process.cwd();
      const projectFullPath = path.join(workspacePath, bp.projectPath);

      if (bp.localCacheLfs) {
        await LocalCacheService.restoreLfsCache(workspacePath, cacheRoot, cacheKey);
      }

      if (!LibraryGenerations.enabled(bp.libraryCachePolicy) && bp.localCacheLibrary) {
        const fallbackKeys = bp.localCacheFallback
          ? LocalCacheService.generateCacheKeyCandidates(
              cacheRoot,
              bp.targetPlatform,
              bp.editorVersion,
              bp.branch || '',
              String(bp.localCacheFallbackKeys || '')
                .split(',')
                .map((key: string) => key.trim())
                .filter(Boolean),
            ).filter((key) => key !== cacheKey)
          : [];

        await LocalCacheService.restoreEngineCache(projectFullPath, cacheRoot, cacheKey, {
          fallbackKeys,
          restoreMode: bp.localCacheMode as any,
        });
      }

      return { cacheRoot, cacheKey };
    } catch (error: any) {
      OrchestratorLogger.logWarning(
        `[LocalCache] Restore step failed, continuing without cache: ${error.message}`,
      );

      return undefined;
    }
  }

  /**
   * Save Library/LFS caches via LocalCacheService after Unity finishes, for
   * the bare-host `local`/`local-system` provider strategy only. Mirrors
   * plugin-lifecycle.ts's afterLocalBuild() local-cache-save block.
   *
   * LocalCacheService's save methods already catch and log their own errors
   * internally and never throw, so this can never mask a build that
   * otherwise completed successfully. The try/catch is an extra safety net,
   * matching restoreLocalCacheIfEnabled() above.
   */
  private static async saveLocalCacheIfEnabled(
    cacheState: { cacheRoot: string; cacheKey: string } | undefined,
  ): Promise<void> {
    const bp = Orchestrator.buildParameters;
    if (!BuildAutomationWorkflow.isBareLocalProvider || !bp.localCacheEnabled || !cacheState) {
      return;
    }

    try {
      const { LocalCacheService } = await import('../services/cache/local-cache-service');
      const { cacheRoot, cacheKey } = cacheState;
      const workspacePath = process.cwd();
      const projectFullPath = path.join(workspacePath, bp.projectPath);

      if (!LibraryGenerations.enabled(bp.libraryCachePolicy) && bp.localCacheLibrary) {
        await LocalCacheService.saveEngineCache(projectFullPath, cacheRoot, cacheKey, {
          saveMode: bp.localCacheMode as any,
          skipOnLfsPointerPoisoning: true,
          maxCacheEntries: bp.maxCacheEntries,
        });
      }

      if (bp.localCacheLfs) {
        await LocalCacheService.saveLfsCache(
          workspacePath,
          cacheRoot,
          cacheKey,
          bp.maxCacheEntries,
        );
      }
    } catch (error: any) {
      OrchestratorLogger.logWarning(
        `[LocalCache] Save step failed after a successful build: ${error.message}`,
      );
    }
  }

  /**
   * UnityFailureCategory values that indicate the Library/PackageCache
   * content itself may be broken, not just that the process crashed after a
   * clean import -- conceptually the same class of risk as a corruption
   * poison sentinel, distinct from a generic process-level failure:
   *
   * - COMPILE: compile errors can indicate a broken/incomplete import that
   *   still looks import-complete but fails downstream.
   * - PACKAGE: PackageCache/GUID corruption (categorizeFailure's guidErrors
   *   check, itself detecting `error CS0246` under Library/PackageCache) --
   *   a corrupted cache subsystem specifically, not a crashed process.
   *
   * CRASH, LICENSE, EXIT_NEG1 and GENERIC are process/environment-level
   * failures unrelated to Library content, so they remain bankable as long
   * as diagnostics.importCompleted is true. SKIP/SUCCESS are not reachable
   * here -- this is only ever called on the failure path.
   *
   * This default is configurable, not hardcoded policy: --localCacheFloor
   * -CorruptionCategories overrides it with a caller-supplied comma-separated
   * UnityFailureCategory list (e.g. an environment that's confident PACKAGE
   * failures never actually indicate corruption for its own project can
   * narrow this to just "COMPILE"). Unrecognized category names in an
   * override are ignored with a warning rather than silently mismatching.
   */
  private static readonly DEFAULT_CORRUPTION_SPECIFIC_CATEGORIES: readonly UnityFailureCategory[] =
    ['COMPILE', 'PACKAGE'];

  private static isCorruptionSpecificCategory(category: UnityFailureCategory): boolean {
    return BuildAutomationWorkflow.corruptionSpecificCategories().includes(category);
  }

  private static corruptionSpecificCategories(): readonly UnityFailureCategory[] {
    const override = Orchestrator.buildParameters?.localCacheFloorCorruptionCategories;
    if (!override) {
      return BuildAutomationWorkflow.DEFAULT_CORRUPTION_SPECIFIC_CATEGORIES;
    }

    const knownCategories = new Set<UnityFailureCategory>([
      'LICENSE',
      'CRASH',
      'COMPILE',
      'PACKAGE',
      'SKIP',
      'EXIT_NEG1',
      'GENERIC',
      'SUCCESS',
    ]);

    const parsed: UnityFailureCategory[] = [];
    for (const raw of override.split(',')) {
      const category = raw.trim().toUpperCase() as UnityFailureCategory;
      if (!category) continue;
      if (knownCategories.has(category)) {
        parsed.push(category);
      } else {
        OrchestratorLogger.logWarning(
          `[LocalCache] Ignoring unrecognized category "${raw.trim()}" in --localCacheFloorCorruptionCategories`,
        );
      }
    }

    // An override that resolves to nothing usable (e.g. all-unrecognized
    // input) falls back to the default rather than silently treating every
    // failure as bankable -- an empty corruption list is a meaningful,
    // security-relevant choice that should be explicit, not accidental.
    return parsed.length > 0
      ? parsed
      : BuildAutomationWorkflow.DEFAULT_CORRUPTION_SPECIFIC_CATEGORIES;
  }

  /**
   * Re-read the same $LOG_FILE convention BuildWorkflow exports for the bare
   * `local`/`local-system` provider (`$(pwd)/temp/job-log.txt`) and the exit
   * code the bare-local BuildCommands branch writes into it
   * (`RUNSTEPS_EXIT_CODE:$?`, appended right after runsteps.sh exits -- see
   * BuildCommands' isBareLocalProvider branch), then classify the failed run
   * via UnityBuildDiagnosticsService. Mirrors LocalOrchestrator.runWithRetry's
   * own log-resolution approach (providers/local/index.ts) so this failure
   * path and the retry feature agree on where the real Editor log content
   * lives.
   *
   * Returns undefined (never throws) if the log can't be read/parsed --
   * callers must treat that as "cannot classify this failure" and therefore
   * not bank anything.
   *
   * For a generation run, only this run's log and a database written since
   * Unity started count as import evidence. A restored database does not.
   */
  private static analyzeRunForCacheFloor(run?: GenerationRun): UnityRunDiagnostics | undefined {
    try {
      const projectPath = BuildAutomationWorkflow.projectFullPath;
      const logFilePath = path.join(process.cwd(), 'temp', 'job-log.txt');
      let logText = BuildAutomationWorkflow.readEditorLogForCacheFloor(logFilePath);
      if (run) {
        const marker = 'GAME_CI_START:' + run.receiptId;
        const start = logText.lastIndexOf(marker);
        if (start < 0 || logText.lastIndexOf('GAME_CI_START:') !== start) return;
        logText = logText.slice(start + marker.length);
      }

      // Preserve the legacy first-match classifier unless this run opted into generations.
      const exitCodeMatch = run
        ? [...logText.matchAll(/RUNSTEPS_EXIT_CODE:(-?\d+)/g)].pop()
        : logText.match(/RUNSTEPS_EXIT_CODE:(-?\d+)/);
      // A failure with no recovered exit code still needs a nonzero
      // placeholder -- categorizeFailure() has an exitCode === 0 branch
      // (SUCCESS) that must never be hit here, since this is only invoked
      // once runTaskInWorkflow has already thrown.
      const exitCode = exitCodeMatch ? Number(exitCodeMatch[1]) : 1;

      return UnityBuildDiagnosticsService.analyzeRun({
        exitCode,
        logText,
        projectPath,
        artifactDbMtimeBeforeMs: run?.artifactDbMtimeBeforeMs,
      });
    } catch (error: any) {
      OrchestratorLogger.logWarning(
        `[LocalCache] Failure-path diagnostics analysis failed, skipping cache floor save: ${error.message}`,
      );

      return undefined;
    }
  }

  private static get projectFullPath(): string {
    return path.resolve(Orchestrator.buildParameters.projectPath || '.');
  }

  private static artifactDbMtimeMs(): number {
    const artifactDb = path.join(BuildAutomationWorkflow.projectFullPath, 'Library', 'ArtifactDB');

    return fs.statSync(artifactDb, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  }

  private static readEditorLogForCacheFloor(logFilePath: string): string {
    try {
      return fs.readFileSync(logFilePath, 'utf8');
    } catch {
      return '';
    }
  }

  /**
   * Opt-in (--localCacheSaveOnFailure, default off) "cache floor" save: on
   * the bare-host `local`/`local-system` provider strategy, when Unity's
   * build/test run has just thrown, attempt a best-effort Library/LFS save
   * anyway if diagnostics show the failure occurred after asset import
   * already completed and is not corruption-specific (see
   * isCorruptionSpecificCategory above). Mirrors the shape of
   * saveLocalCacheIfEnabled but is only ever reached from the failure path
   * (see the catch block in standardBuildAutomation) -- never called on
   * success.
   *
   * Must never throw: any error here is logged and swallowed exactly like
   * saveLocalCacheIfEnabled's own try/catch, so a failed cache-floor save can
   * never mask or replace the real build failure the caller re-throws right
   * after this returns.
   */
  private static async saveLocalCacheOnFailureIfEnabled(
    cacheState: { cacheRoot: string; cacheKey: string } | undefined,
    generationRun?: GenerationRun,
  ): Promise<void> {
    const bp = Orchestrator.buildParameters;
    if (
      !BuildAutomationWorkflow.isBareLocalProvider ||
      !bp.localCacheEnabled ||
      !bp.localCacheSaveOnFailure ||
      !cacheState
    ) {
      return;
    }

    try {
      const diagnostics = BuildAutomationWorkflow.analyzeRunForCacheFloor(generationRun);
      if (!diagnostics) {
        return;
      }

      const isCorruptionSpecific = BuildAutomationWorkflow.isCorruptionSpecificCategory(
        diagnostics.failureCategory,
      );
      const shouldBankAsFloor = diagnostics.importCompleted && !isCorruptionSpecific;

      OrchestratorLogger.log(
        `[LocalCache] Cache floor evaluation: category=${diagnostics.failureCategory} ` +
          `importCompleted=${diagnostics.importCompleted} corruptionSpecific=${isCorruptionSpecific} ` +
          `-> ${shouldBankAsFloor ? 'eligible to bank as floor' : 'not eligible'}`,
      );

      const { LocalCacheService } = await import('../services/cache/local-cache-service');
      const { cacheRoot, cacheKey } = cacheState;
      const workspacePath = process.cwd();
      const projectFullPath = path.join(workspacePath, bp.projectPath);

      if (!LibraryGenerations.enabled(bp.libraryCachePolicy) && bp.localCacheLibrary) {
        // LocalCacheService.saveCacheFolder is the final arbiter: it enforces
        // both the unconditional corruption-specific block and the
        // import-completed requirement itself (see LocalCacheSaveOptions),
        // so this is defense-in-depth alongside the shouldBankAsFloor log
        // line above, not a second independent decision.
        await LocalCacheService.saveEngineCache(projectFullPath, cacheRoot, cacheKey, {
          saveMode: bp.localCacheMode as any,
          skipOnLfsPointerPoisoning: true,
          maxCacheEntries: bp.maxCacheEntries,
          diagnostics: {
            crashEvidenceFound: diagnostics.crashEvidenceFound,
            importCompleted: diagnostics.importCompleted,
          },
          skipOnCrashEvidence: true,
          skipOnCorruptionEvidence: isCorruptionSpecific,
        });
      }

      // saveLfsCache has no diagnostics-aware gate (LFS content isn't
      // Library-corruption-specific and its save mechanics are intentionally
      // left untouched here), so gate it directly with the same decision.
      if (bp.localCacheLfs && shouldBankAsFloor) {
        await LocalCacheService.saveLfsCache(
          workspacePath,
          cacheRoot,
          cacheKey,
          bp.maxCacheEntries,
        );
      }
    } catch (error: any) {
      OrchestratorLogger.logWarning(`[LocalCache] Cache floor save failed: ${error.message}`);
    }
  }

  private static get BuildWorkflow() {
    // Load middleware once per build (not once per phase/timing slot) and
    // merge its resolved command hooks in with the legacy command-hook list.
    // Merge order is legacy-first so a project not using middleware gets a
    // byte-identical hook list to before this change (resolveCommandHooks
    // returns [] when no middleware matches).
    const middlewareDefinitions = MiddlewareService.getMiddleware(
      Orchestrator.buildParameters.middlewarePipeline || '',
    );
    const legacyCommandHooks = CommandHookService.getHooks(
      Orchestrator.buildParameters.commandHooks,
    );
    const setupHooks = [
      ...legacyCommandHooks.filter((x) => x.step?.includes(`setup`)),
      ...MiddlewareService.resolveCommandHooks(middlewareDefinitions, 'setup', 'before'),
      ...MiddlewareService.resolveCommandHooks(middlewareDefinitions, 'setup', 'after'),
    ];
    const buildHooks = [
      ...legacyCommandHooks.filter((x) => x.step?.includes(`build`)),
      ...MiddlewareService.resolveCommandHooks(middlewareDefinitions, 'build', 'before'),
      ...MiddlewareService.resolveCommandHooks(middlewareDefinitions, 'build', 'after'),
    ];
    const isContainerized =
      Orchestrator.buildParameters.providerStrategy === 'aws' ||
      Orchestrator.buildParameters.providerStrategy === 'k8s' ||
      Orchestrator.buildParameters.providerStrategy === 'local-docker';

    const isBareLocalProvider = BuildAutomationWorkflow.isBareLocalProvider;

    const builderPath = isContainerized
      ? OrchestratorFolders.ToLinuxFolder(
          path.join(
            OrchestratorFolders.builderPathAbsolute,
            ...(OrchestratorFolders.useDownloadedBuilder ? ['game-ci'] : ['dist', 'index.js']),
          ),
        )
      : OrchestratorFolders.ToLinuxFolder(path.join(process.cwd(), 'dist', `index.js`));
    const builderCommand = isContainerized
      ? OrchestratorFolders.builderCommand(OrchestratorFolders.builderPathAbsolute)
      : `node ${builderPath}`;

    // prettier-ignore
    return `echo "orchestrator build workflow starting"
      ${
        isContainerized && Orchestrator.buildParameters.providerStrategy !== 'local-docker'
          ? 'apt-get update > /dev/null || true'
          : '# skipping apt-get in local-docker or non-container provider'
      }
      ${
        isContainerized && Orchestrator.buildParameters.providerStrategy !== 'local-docker'
          ? 'apt-get install -y curl tar tree npm git-lfs jq git > /dev/null || true\n      npm --version || true\n      npm i -g n > /dev/null || true\n      npm i -g semver > /dev/null || true\n      command -v yarn > /dev/null 2>&1 || npm install --global yarn > /dev/null || true\n      n 20.8.0 || true\n      node --version || true'
          : '# skipping toolchain setup in local-docker or non-container provider'
      }
      ${setupHooks.filter((x) => x.hook.includes(`before`)).map((x) => x.commands) || ' '}
      ${
        Orchestrator.buildParameters.providerStrategy === 'local-docker'
          ? `export GITHUB_WORKSPACE="${Orchestrator.buildParameters.dockerWorkspacePath}"
      echo "Using docker workspace: $GITHUB_WORKSPACE"`
          : isBareLocalProvider
            ? `export GITHUB_WORKSPACE="${OrchestratorFolders.ToLinuxFolder(process.cwd())}"
      echo "Using local workspace: $GITHUB_WORKSPACE"`
            : `export GITHUB_WORKSPACE="${OrchestratorFolders.ToLinuxFolder(OrchestratorFolders.repoPathAbsolute)}"`
      }
      ${isContainerized ? 'df -H /data/' : '# skipping df on /data in non-container provider'}
      export LOG_FILE=${isContainerized ? '/home/job-log.txt' : '$(pwd)/temp/job-log.txt'}
      ${BuildAutomationWorkflow.setupCommands(builderPath, builderCommand, isContainerized)}
      ${setupHooks.filter((x) => x.hook.includes(`after`)).map((x) => x.commands) || ' '}
      ${buildHooks.filter((x) => x.hook.includes(`before`)).map((x) => x.commands) || ' '}
      ${BuildAutomationWorkflow.BuildCommands(builderPath, builderCommand, isContainerized, isBareLocalProvider)}
      ${buildHooks.filter((x) => x.hook.includes(`after`)).map((x) => x.commands) || ' '}`;
  }

  private static setupCommands(
    builderPath: string,
    builderCommand: string,
    isContainerized: boolean,
  ) {
    const useDownloadedBuilder = OrchestratorFolders.useDownloadedBuilder;
    // prettier-ignore
    const commands = `mkdir -p ${OrchestratorFolders.ToLinuxFolder(
      OrchestratorFolders.builderPathAbsolute,
    )}
${OrchestratorFolders.gitAuthConfigScript}
${OrchestratorFolders.builderSetupScript(OrchestratorFolders.ToLinuxFolder(OrchestratorFolders.builderPathAbsolute))}
chmod +x ${builderPath}`;

    if (isContainerized) {
      const marker = OrchestratorFolders.ToLinuxFolder(
        path.join(
          OrchestratorFolders.builderPathAbsolute,
          useDownloadedBuilder ? 'game-ci' : '.git',
        ),
      );
      const cloneBuilderCommands = `if [ -e "${OrchestratorFolders.ToLinuxFolder(
        OrchestratorFolders.uniqueOrchestratorJobFolderAbsolute,
      )}" ] && [ -e "${marker}" ] ; then echo "Builder Already Exists!" && (command -v tree > /dev/null 2>&1 && tree ${
        OrchestratorFolders.builderPathAbsolute
      } || ls -la ${OrchestratorFolders.builderPathAbsolute}); else ${commands} ; fi`;

      return `export GIT_DISCOVERY_ACROSS_FILESYSTEM=1
${cloneBuilderCommands}
export CACHE_KEY="${Orchestrator.buildParameters.cacheKey}"
echo "log start" >> /home/job-log.txt
echo "CACHE_KEY=$CACHE_KEY"
${
  Orchestrator.buildParameters.providerStrategy !== 'local-docker'
    ? `${builderCommand} remote-cli-pre-build`
    : `# skipping remote-cli-pre-build in local-docker`
}`;
    }

    return `export GIT_DISCOVERY_ACROSS_FILESYSTEM=1
mkdir -p "$(dirname "$LOG_FILE")"
echo "log start" >> "$LOG_FILE"
export CACHE_KEY="${Orchestrator.buildParameters.cacheKey}"
echo "CACHE_KEY=$CACHE_KEY"`;
  }

  private static BuildCommands(
    builderPath: string,
    builderCommand: string,
    isContainerized: boolean,
    isBareLocalProvider = false,
  ) {
    // On a host build the game-ci CLI that started it serves the remote-cli
    // commands; containers run either the downloaded release/edge binary or
    // (for source checkouts) the bundle from their clone of game-ci/cli.
    const hostCli = process.env.GAME_CI_CLI_COMMAND || `node ${builderPath}`;
    const distFolder = path.join(OrchestratorFolders.builderPathAbsolute, 'dist');
    const ubuntuPlatformsFolder = path.join(
      OrchestratorFolders.builderPathAbsolute,
      'dist',
      'platforms',
      'ubuntu',
    );

    if (isContainerized) {
      if (Orchestrator.buildParameters.providerStrategy === 'local-docker') {
        // prettier-ignore
        return `
    mkdir -p ${`${OrchestratorFolders.ToLinuxFolder(OrchestratorFolders.projectBuildFolderAbsolute)}/build`}
    mkdir -p "/data/cache/$CACHE_KEY/build"
    cd "$GITHUB_WORKSPACE/${Orchestrator.buildParameters.projectPath}"
    cp -r "${OrchestratorFolders.ToLinuxFolder(path.join(distFolder, 'default-build-script'))}" "/UnityBuilderAction"
    cp -r "${OrchestratorFolders.ToLinuxFolder(path.join(ubuntuPlatformsFolder, 'entrypoint.sh'))}" "/entrypoint.sh"
    cp -r "${OrchestratorFolders.ToLinuxFolder(path.join(ubuntuPlatformsFolder, 'steps'))}" "/steps"
    chmod -R +x "/entrypoint.sh"
    chmod -R +x "/steps"
    ${Orchestrator.buildParameters.skipInContainerClone
      ? `# Skipping in-container Git LFS pull because skipInContainerClone is true.
    # The caller is responsible for hydrating LFS content on the host before the container starts.
    echo "Skipping in-container Git LFS pull (skipInContainerClone=true)"`
      : `# Ensure Git LFS files are available inside the container for local-docker runs
    if [ -d "$GITHUB_WORKSPACE/.git" ]; then
      echo "Ensuring Git LFS content is pulled"
      (cd "$GITHUB_WORKSPACE" \
        && git lfs install || true \
        && git config --global filter.lfs.smudge "git-lfs smudge -- %f" \
        && git config --global filter.lfs.process "git-lfs filter-process" \
        && git lfs pull || true \
        && git lfs checkout || true)
    else
      echo "Skipping Git LFS pull: no .git directory in workspace"
    fi`}
    # Normalize potential CRLF line endings and create safe stubs for missing tooling
    if command -v sed > /dev/null 2>&1; then
      sed -i 's/\r$//' "/entrypoint.sh" || true
      find "/steps" -type f -exec sed -i 's/\r$//' {} + || true
    fi
    if ! command -v node > /dev/null 2>&1; then printf '#!/bin/sh\nexit 0\n' > /usr/local/bin/node && chmod +x /usr/local/bin/node; fi
    if ! command -v npm > /dev/null 2>&1; then printf '#!/bin/sh\nexit 0\n' > /usr/local/bin/npm && chmod +x /usr/local/bin/npm; fi
    if ! command -v n > /dev/null 2>&1; then printf '#!/bin/sh\nexit 0\n' > /usr/local/bin/n && chmod +x /usr/local/bin/n; fi
    if ! command -v yarn > /dev/null 2>&1; then printf '#!/bin/sh\nexit 0\n' > /usr/local/bin/yarn && chmod +x /usr/local/bin/yarn; fi
    ${Orchestrator.buildParameters.cacheSaveOnFailure ? CacheCheckpointService.generateFailureTrapScript('/data/cache/$CACHE_KEY', Orchestrator.buildParameters.cacheSaveOnFailureFilter) : ''}
    # Pipe entrypoint.sh output through log stream to capture Unity build output (including "Build succeeded")
    { echo "game ci start"; echo "game ci start" >> /home/job-log.txt; echo "CACHE_KEY=$CACHE_KEY"; echo "$CACHE_KEY"; if [ -n "$LOCKED_WORKSPACE" ]; then echo "Retained Workspace: true"; fi; if [ -n "$LOCKED_WORKSPACE" ] && [ -d "$GITHUB_WORKSPACE/.git" ]; then echo "Retained Workspace Already Exists!"; fi; /entrypoint.sh; } | ${builderCommand} remote-cli-log-stream --logFile /home/job-log.txt
    ${BuildAutomationWorkflow.engineCacheCommands()}
    # Ensure cache directories exist for post-build and S3 upload hooks.
    # Do NOT create empty placeholder tars — they waste S3 storage and on next
    # build the pull-cache hook downloads them, giving Unity an empty Library
    # folder (zero caching benefit, full reimport every time).
    mkdir -p "/data/cache/$CACHE_KEY/build"
    # Run post-build tasks and capture output
    # Note: Post-build may clean up the builder directory, so we write output directly to log file
    # Use set +e to allow the command to fail without exiting the script
    set +e
    # Run post-build and write output to both stdout (for K8s kubectl logs) and log file
    # For local-docker, stdout is captured by the log stream mechanism
    if [ -f "${builderPath}" ]; then
      # Use tee to write to both stdout and log file, ensuring output is captured
      # For K8s, kubectl logs reads from stdout, so we need stdout
      # For local-docker, the log file is read directly
      ${builderCommand} remote-cli-post-build 2>&1 | tee -a /home/job-log.txt || echo "Post-build command completed with warnings" | tee -a /home/job-log.txt
    else
      # Builder doesn't exist, skip post-build (shouldn't happen, but handle gracefully)
      echo "Builder path not found, skipping post-build" | tee -a /home/job-log.txt
    fi
    # Write "Collected Logs" message for K8s (needed for test assertions)
    # Write to both stdout and log file to ensure it's captured even if kubectl has issues
    # Also write to PVC (/data) as backup in case pod is OOM-killed and ephemeral filesystem is lost
    echo "Collected Logs" | tee -a /home/job-log.txt /data/job-log.txt 2>/dev/null || echo "Collected Logs" | tee -a /home/job-log.txt
    # Write end markers directly to log file (builder might be cleaned up by post-build)
    # Also write to stdout for K8s kubectl logs
    echo "end of orchestrator job" | tee -a /home/job-log.txt
    echo "---${Orchestrator.buildParameters.logId}" | tee -a /home/job-log.txt
    # Don't restore set -e - keep set +e to prevent script from exiting on error
    # This ensures the script completes successfully even if some operations fail
    # Mirror cache back into workspace for test assertions
    ${BuildAutomationWorkflow.engineCacheMirrorCommands()}
    mkdir -p "$GITHUB_WORKSPACE/orchestrator-cache/cache/$CACHE_KEY/build"
    cp -a "/data/cache/$CACHE_KEY/build/." "$GITHUB_WORKSPACE/orchestrator-cache/cache/$CACHE_KEY/build/" || true`;
      }

      // prettier-ignore
      return `
    mkdir -p ${`${OrchestratorFolders.ToLinuxFolder(OrchestratorFolders.projectBuildFolderAbsolute)}/build`}
    cd ${OrchestratorFolders.ToLinuxFolder(OrchestratorFolders.projectPathAbsolute)}
    cp -r "${OrchestratorFolders.ToLinuxFolder(path.join(distFolder, 'default-build-script'))}" "/UnityBuilderAction"
    cp -r "${OrchestratorFolders.ToLinuxFolder(path.join(ubuntuPlatformsFolder, 'entrypoint.sh'))}" "/entrypoint.sh"
    cp -r "${OrchestratorFolders.ToLinuxFolder(path.join(ubuntuPlatformsFolder, 'steps'))}" "/steps"
    chmod -R +x "/entrypoint.sh"
    chmod -R +x "/steps"
    { echo "game ci start"; echo "game ci start" >> /home/job-log.txt; echo "CACHE_KEY=$CACHE_KEY"; echo "$CACHE_KEY"; if [ -n "$LOCKED_WORKSPACE" ]; then echo "Retained Workspace: true"; fi; if [ -n "$LOCKED_WORKSPACE" ] && [ -d "$GITHUB_WORKSPACE/.git" ]; then echo "Retained Workspace Already Exists!"; fi; /entrypoint.sh; } | ${builderCommand} remote-cli-log-stream --logFile /home/job-log.txt
    # Run post-build and capture output to both stdout (for kubectl logs) and log file
    # Note: Post-build may clean up the builder directory, so write output directly
    set +e
    if [ -f "${builderPath}" ]; then
      # Use tee to write to both stdout and log file for K8s kubectl logs
      ${builderCommand} remote-cli-post-build 2>&1 | tee -a /home/job-log.txt || echo "Post-build command completed with warnings" | tee -a /home/job-log.txt
    else
      echo "Builder path not found, skipping post-build" | tee -a /home/job-log.txt
    fi
    # Write "Collected Logs" message for K8s (needed for test assertions)
    # Write to both stdout and log file to ensure it's captured even if kubectl has issues
    # Also write to PVC (/data) as backup in case pod is OOM-killed and ephemeral filesystem is lost
    echo "Collected Logs" | tee -a /home/job-log.txt /data/job-log.txt 2>/dev/null || echo "Collected Logs" | tee -a /home/job-log.txt
    # Write end markers to both stdout and log file (builder might be cleaned up by post-build)
    echo "end of orchestrator job" | tee -a /home/job-log.txt
    echo "---${Orchestrator.buildParameters.logId}" | tee -a /home/job-log.txt`;
    }

    if (isBareLocalProvider) {
      const bp = Orchestrator.buildParameters;
      // Same step-script chain game-ci/cli's own HostRunner (src/model/host-runner.ts)
      // drives for `game-ci build/test --local`: runsteps.sh -> activate.sh ->
      // build.sh/test.sh -> return_license.sh, run directly against this host's
      // Unity install. Deliberately skips entrypoint.sh (container-only setup:
      // /etc/machine-id randomization, useradd/groupadd) for the same reason
      // HostRunner does -- see the comment on HostRunner for why that would be
      // dangerous to run against a real, persistent self-hosted machine.
      //
      // No repo clone / LFS pull here (unlike the aws/k8s/local-docker branches
      // above): the `local` provider is for a self-hosted runner where the
      // project is assumed already checked out and hydrated at GITHUB_WORKSPACE
      // (set to process.cwd() above), so there is nothing to clone or hydrate.
      const stepsDir = OrchestratorFolders.ToLinuxFolder(
        path.join(
          process.env.GAME_CI_CLI_DIST_PATH || path.join(process.cwd(), 'dist'),
          'platforms',
          'ubuntu',
          'steps',
        ),
      );

      // prettier-ignore
      return `
    echo "game ci start"
    echo "game ci start" >> "$LOG_FILE"
    export STEPS_DIR="${stepsDir}"
    export PROJECT_PATH="${bp.projectPath || ''}"
    export BUILD_TARGET="${bp.targetPlatform || ''}"
    export BUILD_NAME="${bp.buildName || ''}"
    export BUILD_PATH="${bp.buildPath || ''}"
    export BUILD_FILE="${bp.buildFile || ''}"
    export BUILD_METHOD="${bp.buildMethod || ''}"
    export VERSION="${bp.buildVersion || ''}"
    export ANDROID_VERSION_CODE="${bp.androidVersionCode || ''}"
    export CHOWN_FILES_TO="${bp.chownFilesTo || ''}"
    export MANUAL_EXIT="${bp.manualExit ? 'true' : ''}"
    export BUILD_PROFILE="${bp.buildProfile || ''}"
    export SKIP_ACTIVATION="${bp.skipActivation ? 'true' : ''}"
    export ENGINE_LAUNCH_WRAPPER="${bp.engineLaunchWrapper || ''}"
    # entrypoint.sh normally creates this before sourcing runsteps.sh; replicated
    # here since we bypass entrypoint.sh entirely (see HostRunner.buildEnv).
    export ACTIVATE_LICENSE_PATH="$GITHUB_WORKSPACE/_activate-license~"
    mkdir -p "$ACTIVATE_LICENSE_PATH"
    mkdir -p "$GITHUB_WORKSPACE/$BUILD_PATH"
    # Pipe runsteps.sh output through log stream to capture Unity build/activation output
    ${LibraryGenerations.enabled(bp.libraryCachePolicy)
      ? '{ echo "GAME_CI_START:$GAME_CI_RECEIPT" >> "$LOG_FILE"; rc=0; bash "$STEPS_DIR/runsteps.sh" || rc=$?; echo "RUNSTEPS_EXIT_CODE:$rc" >> "$LOG_FILE"; echo "$rc" > "$LOG_FILE.$GAME_CI_RECEIPT"; }'
      : '{ bash "$STEPS_DIR/runsteps.sh"; echo "RUNSTEPS_EXIT_CODE:$?" >> "$LOG_FILE"; }'} | ${hostCli} remote-cli-log-stream --logFile "$LOG_FILE"
    ${hostCli} remote-cli-post-build`;
    }

    // prettier-ignore
    return `
    echo "game ci start"
    echo "game ci start" >> "$LOG_FILE"
    timeout 3s ${hostCli} remote-cli-log-stream --logFile "$LOG_FILE" || true
    ${hostCli} remote-cli-post-build`;
  }

  /**
   * Generate shell commands to ensure cache directories exist for each engine cache folder.
   * Real cache tars are created by remote-cli-post-build, not here.
   */
  private static engineCacheCommands(): string {
    return getEngine()
      .cacheFolders.map((folder) => {
        const prefix = folder.replace(/[^a-zA-Z0-9]/g, '-').toLowerCase();

        return `mkdir -p "/data/cache/$CACHE_KEY/${folder}"`;
      })
      .join('\n    ');
  }

  /**
   * Generate shell commands to mirror engine cache folders back into workspace for test assertions.
   */
  private static engineCacheMirrorCommands(): string {
    return getEngine()
      .cacheFolders.map(
        (folder) =>
          `mkdir -p "$GITHUB_WORKSPACE/orchestrator-cache/cache/$CACHE_KEY/${folder}"
    cp -a "/data/cache/$CACHE_KEY/${folder}/." "$GITHUB_WORKSPACE/orchestrator-cache/cache/$CACHE_KEY/${folder}/" || true`,
      )
      .join('\n    ');
  }
}
