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
      checkUnityAssemblies,
      captureUnityCompilerSnapshot,
      seedSubmodulePins,
    } = await import("@game-ci/orchestrator/cli-plugin");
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
      );
      log.info("Captured compiler snapshot " + generation);
      return true;
    }
    if (options.compilerSnapshot && !options.compileOnly) throw new Error("--compilerSnapshot requires --compileOnly");
    if (options.compileOnly === true) {
      return checkUnityAssemblies({
        projectPath: String(options.projectPath || "."),
        compilerPath: String(options.compilerPath || ""),
        snapshot: options.compilerSnapshot ? String(options.compilerSnapshot) : undefined,
        responses: (options.compileResponse as string[]) || [],
      });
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
