import type { Options } from '../dependencies.ts';
import { System } from './system/system.ts';
import { UnityBuildValidation } from './unity/build-validation/unity-build-validation.ts';
import { ImageEnvironmentFactory } from './image-environment-factory.ts';
import { ServicesConfig } from '../logic/unity/license/services-config.ts';
import { UnityEnvironment } from '../logic/unity/environment.ts';

class MacBuilder {
  /**
   * Native mac builds run entrypoint.sh as a plain child process (no Docker
   * --env flags), so parsed CLI options were never actually reaching the
   * build - only vars a user separately exported in their shell mattered.
   * Reuses the same env var set Docker builds already send, this time
   * passed directly via System.run's `env` option.
   */
  private static buildEnv(options: Options): Record<string, string> {
    const { currentWorkDir, cliDistPath, floatingLeasesPath } = options;
    const extraVariables = options.engine === 'unity' ? UnityEnvironment.getVariables(options) : [];
    const variables = ImageEnvironmentFactory.getEnvironmentVariables(options, extraVariables);
    const env: Record<string, string> = {};
    for (const { name, value } of variables) {
      if (value === '' || value === undefined) continue;
      env[name] = value.toString();
    }
    // Not part of ImageEnvironmentFactory's set - Docker builds get these via
    // explicit --env flags / volume-mount paths instead; the native mac path
    // needs the real host values since there's no container remapping.
    if (currentWorkDir) env.GITHUB_WORKSPACE = currentWorkDir;
    if (cliDistPath) env.ACTION_FOLDER = cliDistPath;
    if (floatingLeasesPath) env.FLOATING_LEASES_DIR = floatingLeasesPath;
    // Always set, because the scripts also inherit this process's environment.
    const usesLicensingServer = options.engine === 'unity' && Boolean(options.unityLicensingServer);
    env.UNITY_SERVICES_CONFIG = usesLicensingServer ? ServicesConfig.file(options) : '';
    return env;
  }

  public static async run(options: Options, silent = false) {
    const { cliDistPath, engine, activateOnly, returnLicenseOnly, buildMethod } = options;
    log.warning('running the process');
    const macRun = await System.run(`bash ${cliDistPath}/platforms/mac/entrypoint.sh`, undefined, {
      silent,
      env: MacBuilder.buildEnv(options),
    });

    // `game-ci activate` and `game-ci return-license` drive this same
    // entrypoint but stop before build.sh, so there is no build output to
    // validate. validateBuild throws unless it finds "Build succeeded!" or a
    // "# Build results #" section, so running it here failed both commands on
    // macOS *after* they had already done their work - the license was
    // activated or returned, and the command still reported an error.
    if (activateOnly || returnLicenseOnly) {
      return;
    }

    // Same as docker.ts: the "# Build results #"/"Build succeeded!" strings
    // validateBuild requires are printed only by the built-in build script,
    // which is used only when buildMethod is empty. A custom method that exits
    // 0 without building a player must not be reported as a failed build.
    if (buildMethod) {
      return;
    }

    switch (engine) {
      case 'unity':
        UnityBuildValidation.validateBuild(macRun.output);
        break;
    }
  }
}

export { MacBuilder };
