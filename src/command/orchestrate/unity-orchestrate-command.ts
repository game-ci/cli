import { existsSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { CommandInterface } from "../command-interface.ts";
import type { YargsArguments, YargsInstance } from "../../dependencies.ts";
import { CommandBase } from "../command-base.ts";
import { RemoteOptions } from "../../command-options/remote-options.ts";
import { ProjectOptions } from "../../command-options/project-options.ts";
import { OrchestrateBuildOptions } from "../../command-options/orchestrate-build-options.ts";

/**
 * Provider-backed orchestration command.
 *
 * Delegates to the real @game-ci/orchestrator engine (`Orchestrator.run`),
 * which itself selects and drives the provider matching --providerStrategy
 * (aws, k8s, local-docker, local-system/local, gcp-cloud-run, azure-aci,
 * github-actions, gitlab-ci, remote-powershell, ansible, ...) and runs the
 * full build/test workflow (setupWorkflow -> workflow -> cleanupWorkflow).
 *
 * The orchestrator package is imported only when this command executes (and
 * its options register lazily through PluginRegistry), so unrelated CLI
 * commands do not load its provider SDKs.
 */
export class UnityOrchestrateCommand extends CommandBase implements CommandInterface {
  public async execute(options: YargsArguments): Promise<boolean> {
    const {
      Orchestrator,
      ImageTag,
      createBuildParametersFromCliOptions,
      runUnityCompileCheck,
      captureUnityCompilerSnapshot,
      seedSubmodulePins,
    } = await import("@game-ci/orchestrator/cli-plugin");
    const projectPath = String(options.projectPath || ".");
    const scope = options.compileScope === undefined ? undefined : String(options.compileScope);
    if (options.compileResponseDir !== undefined && !options.captureCompilerSnapshot)
      throw new Error("--compile-response-dir requires --capture-compiler-snapshot");
    if (scope !== undefined && !options.captureCompilerSnapshot && !options.compileOnly)
      throw new Error("--compile-scope requires capture or replay");
    if (!options.compileOnly && (options.compileChanged || options.compileAssembly || options.compileReport ||
      options.compileMaxAssemblies !== undefined || options.compileMaxSources !== undefined || options.compileTimeoutSeconds !== undefined))
      throw new Error("Compiler selection and reporting require --compile-only");
    if (options.seedSubmodulesFrom) {
      if (options.captureCompilerSnapshot || options.compileOnly || options.compilerSnapshot) {
        throw new Error("Seed submodules separately before checkout and compilation");
      }
      const result = seedSubmodulePins(String(options.projectPath || "."),String(options.seedSubmodulesFrom));
      log.info("Submodule pins " + JSON.stringify(result));
      return true;
    }
    if (options.captureCompilerSnapshot) {
      if (options.compileOnly || options.compilerSnapshot)
        throw new Error("Capture and replay require separate invocations");
      const generation = captureUnityCompilerSnapshot(
        String(options.projectPath || "."),
        String(options.captureCompilerSnapshot),
        (options.compileResponse as string[]) || [],
        { scope, responseDirectory: options.compileResponseDir as string | undefined },
      );
      log.info("Captured compiler snapshot " + generation);
      return true;
    }
    if (options.compilerSnapshot && !options.compileOnly) throw new Error("--compilerSnapshot requires --compileOnly");
    if (options.compileOnly === true) {
      const snapshot = options.compilerSnapshot ? String(options.compilerSnapshot) : undefined;
      const file = options.compileReport ? String(options.compileReport) : undefined;
      if (file) {
        const dir = realpathSync(path.dirname(file));
        if (!path.isAbsolute(file) || !file.endsWith(".json") ||
          [projectPath, snapshot].some((root) => {
            if (!root) return false;
            const rel = path.relative(existsSync(root) ? realpathSync(root) : path.resolve(root), dir);
            return !(path.isAbsolute(rel) || rel === ".." || rel.startsWith(".." + path.sep));
          })) throw new Error("Use an absolute .json report outside the project and compiler store");
      }
      const report = await runUnityCompileCheck({
        projectPath, scope, snapshot,
        changedOnly: options.compileChanged === true,
        assemblies: options.compileAssembly as string[] | undefined,
        maxAssemblies: options.compileMaxAssemblies as number | undefined,
        maxSources: options.compileMaxSources as number | undefined,
        timeoutSeconds: options.compileTimeoutSeconds as number | undefined,
        compilerPath: String(options.compilerPath || ""),
        responses: (options.compileResponse as string[]) || [],
      });
      if (file) {
        const temporary = file + "." + randomUUID();
        try {
          writeFileSync(temporary, JSON.stringify(report, null, 2), { flag: "wx" });
          renameSync(temporary, file);
        } finally {
          rmSync(temporary, {force: true});
        }
      }
      if (!file && report.status === "SKIP") throw new Error(report.reason);
      log.info("Compiler " + report.status + " | " + report.reason);
      return report.status === "PASS" || report.status === "UNCHANGED";
    }

    const buildParameters = createBuildParametersFromCliOptions(options);
    const baseImage = new ImageTag(buildParameters);

    log.info(`Using provider strategy: ${buildParameters.providerStrategy}`);

    const result = await Orchestrator.run(buildParameters, baseImage.toString());

    log.info(
      `Orchestrated job ${result?.BuildFinished ? "finished" : "did not finish"} ` +
        `(succeeded: ${Boolean(result?.BuildSucceeded)}): ${result?.BuildResults ?? ""}`,
    );

    return Boolean(result?.BuildSucceeded);
  }

  public async configureOptions(yargs: YargsInstance): Promise<void> {
    await ProjectOptions.configure(yargs);
    await OrchestrateBuildOptions.configure(yargs);
    await RemoteOptions.configure(yargs);
  }
}
