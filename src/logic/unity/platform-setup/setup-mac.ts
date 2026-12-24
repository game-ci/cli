import { fsSync as fs } from "../../../dependencies.ts";
import type { Options } from "../../../dependencies.ts";
import { System } from "../../../model/system/system.ts";
import { UnityTargetPlatform } from "../../../model/unity/target-platform/unity-target-platform.ts";
import { getUnityChangeset } from "unity-changeset";

class SetupMac {
  static unityHubBasePath = `/Applications/"Unity Hub.app"`;
  static unityHubExecPath = `${SetupMac.unityHubBasePath}/Contents/MacOS/"Unity Hub"`;
  static unityEditorInstallPath = "/Applications/Unity/Hub/Editor";
  static unityCliInstallScriptUrl = "https://public-cdn.cloud.unity3d.com/hub/prod/cli/install.sh";

  public static async setup(options: Options) {
    const unityEditorPath = `${SetupMac.unityEditorInstallPath}/${options.engineVersion}/Unity.app/Contents/MacOS/Unity`;

    // Unity Hub 4 removed the headless `install` command ("'install' is not supported by the
    // native Unity Hub"), and Homebrew's unity-hub cask now installs Hub 4. So CI installs the
    // Editor with Unity's own CLI instead and no longer needs Unity Hub. Pinning
    // unityHubVersionOnMac keeps the Unity Hub flow for anyone who needs a specific Hub 3.x.
    const useUnityHub = options.isRunningLocally || options.unityHubVersionOnMac !== "";

    // unityHubExecPath/unityHubBasePath embed literal double-quote characters
    // (needed below, where they're interpolated into a shell command string
    // run via System.run, to protect the space in "Unity Hub.app" from word
    // splitting). fs.existsSync does a raw filesystem stat with no shell
    // involved, so those literal quotes must be stripped first or this checks
    // a path that never exists - see game-ci/cli#273.
    if (useUnityHub && !fs.existsSync(this.unityHubExecPath.replaceAll('"', ""))) {
      if (!options.isRunningLocally) {
        await SetupMac.installUnityHub(options);
      } else {
        throw new Error(String.dedent`Unity Hub is not installed at the default location.
        Please install Unity Hub at the default location and try again.`);
      }
    }

    if (!fs.existsSync(unityEditorPath)) {
      if (options.isRunningLocally) {
        throw new Error(String.dedent`Unity Editor ${options.engineVersion} is not installed at the default location.
        Please install Unity Editor ${options.engineVersion} at the default location with the necessary modules and try again.`);
      } else if (useUnityHub) {
        await SetupMac.installUnity(options);
      } else {
        await SetupMac.installUnityWithUnityCli(options);
      }
    }

    SetupMac.setEnvironmentVariables(options);
  }

  private static async installUnityHub(options: Options, silent = false) {
    // Unity Hub is distributed on Homebrew as a cask, not a formula, so it has no `@version`
    // formula-style pinning by default. Install the unversioned cask (always the latest available)
    // unless the caller explicitly pinned a version, in which case we pass through the
    // `<cask>@<version>` token Homebrew uses for casks that publish versioned taps.
    const versionSuffix = options.unityHubVersionOnMac !== "" ? `@${options.unityHubVersionOnMac}` : "";
    const command = `brew install --cask unity-hub${versionSuffix}`;

    if (!fs.existsSync(this.unityHubBasePath.replaceAll('"', ""))) {
      try {
        await System.run(command, undefined, { silent });
      } catch (error) {
        throw new Error(`There was an error installing Unity Hub. See logs above for details. ${error}`);
      }
    }
  }

  private static getModuleParametersForTargetPlatform(targetPlatform: string): string {
    let moduleArgument = "";
    switch (targetPlatform) {
      case "iOS":
        moduleArgument += `--module ios `;
        break;
      case "tvOS":
        moduleArgument += "--module tvos ";
        break;
      case "StandaloneOSX":
        moduleArgument += `--module mac-il2cpp `;
        break;
      case "Android":
        moduleArgument += `--module android `;
        break;
      case "WebGL":
        moduleArgument += "--module webgl ";
        break;
      case UnityTargetPlatform.NoTarget:
        break;
      default:
        throw new Error(`Unsupported module for target platform: ${targetPlatform}.`);
    }

    return moduleArgument;
  }

  private static getArchitectureArgument(): string {
    switch (process.arch) {
      case "x64":
        return "--architecture x86_64";
      case "arm64":
        return "--architecture arm64";
      default:
        throw new Error(`Unsupported architecture: ${process.arch}.`);
    }
  }

  // Unity CLI module IDs match Unity Hub's, except tvOS: the Unity CLI calls it "appletv" and
  // skips unknown modules with only a warning, so "tvos" would install no tvOS support at all.
  private static getUnityCliModuleArgument(targetPlatform: string): string {
    return SetupMac.getModuleParametersForTargetPlatform(targetPlatform).replace("--module tvos", "--module appletv");
  }

  private static async installUnityWithUnityCli(options: Options, silent = false) {
    const unityChangeset = await getUnityChangeset(options.engineVersion);
    const unityCliHome = `${process.env.HOME}/.unity`;
    const unityCli = `"${unityCliHome}/bin/unity"`;
    const installScript = `"${unityCliHome}/install.sh"`;

    // The install script installs to UNITY_CLI_HOME (default ~/.unity on macOS). Download it to a
    // file first: System.run uses `sh -c` without pipefail, so `curl | bash` would hide a failed
    // download. Then pin the install path to the location setup() checks.
    const commands = [
      `mkdir -p "${unityCliHome}" && curl -fsSL ${SetupMac.unityCliInstallScriptUrl} -o ${installScript}`,
      `UNITY_CLI_HOME="${unityCliHome}" bash ${installScript}`,
      // `install-path --set` rejects a folder that does not exist yet, as on a fresh runner.
      `mkdir -p "${SetupMac.unityEditorInstallPath}" && ${unityCli} install-path --set "${SetupMac.unityEditorInstallPath}" --non-interactive`,
      `${unityCli} install ${options.engineVersion} \
        --changeset ${unityChangeset.changeset} \
        ${SetupMac.getUnityCliModuleArgument(options.targetPlatform)} \
        ${SetupMac.getArchitectureArgument()} \
        --child-modules --accept-eula --yes --non-interactive`,
    ];

    try {
      for (const command of commands) {
        await System.run(command, undefined, { silent });
      }
    } catch (error) {
      throw new Error(`There was an error installing the Unity Editor with the Unity CLI. See logs above for details. ${error}`);
    }
  }

  private static async installUnity(options: Options, silent = false) {
    // `Options` has no real `editorVersion` field - only `engineVersion` is
    // ever populated (see engineDetection middleware / #154). The version
    // passed here was silently "undefined" on every single macOS build,
    // which is exactly what Unity Hub CLI's "Provided editor version does
    // not match to any known Unity Editor versions" meant all along -
    // Options being loosely typed let this typo through with no compiler
    // error. See game-ci/cli#844 investigation.
    //
    // --architecture was also missing entirely (fixed in #172), and even
    // --version + --architecture together still weren't enough: confirmed
    // via debug logging that Unity Hub CLI on a macos-26-arm64 (Apple
    // Silicon) runner still rejects an objectively-real version
    // (2021.3.45f2 - verified resolvable via getUnityChangeset itself)
    // without an explicit --changeset pinning the exact build. Restoring
    // --changeset here (previously "removed as a dependency" per the old
    // comment this replaces) matches the exact invocation shape proven
    // working by the separate, GH-Action-native plugins/unity/.../setup-mac.ts
    // (confirmed via main's own successful CI logs).
    const unityChangeset = await getUnityChangeset(options.engineVersion);
    const moduleArgument = SetupMac.getModuleParametersForTargetPlatform(options.targetPlatform);

    const command = `${this.unityHubExecPath} -- --headless install \
                                          --version ${options.engineVersion} \
                                          --changeset ${unityChangeset.changeset} \
                                          ${moduleArgument} \
                                          ${SetupMac.getArchitectureArgument()} \
                                          --childModules `;

    try {
      await System.run(command, undefined, { silent });
    } catch (error) {
      throw new Error(`There was an error installing the Unity Editor. See logs above for details. ${error}`);
    }
  }

  private static setEnvironmentVariables(options: Options) {
    process.env.ACTION_FOLDER = options.cliPath;
    process.env.UNITY_VERSION = options.engineVersion;
    process.env.UNITY_SERIAL = options.unitySerial;
    process.env.UNITY_LICENSING_SERVER = options.unityLicensingServer;
    process.env.PROJECT_PATH = options.projectPath;
    process.env.BUILD_TARGET = options.targetPlatform;
    process.env.BUILD_NAME = options.buildName;
    process.env.BUILD_PATH = options.buildPath;
    process.env.BUILD_FILE = options.buildFile;
    process.env.BUILD_METHOD = options.buildMethod;
    process.env.VERSION = options.buildVersion;
    process.env.ANDROID_VERSION_CODE = options.androidVersionCode;
    process.env.ANDROID_KEYSTORE_NAME = options.androidKeystoreName;
    process.env.ANDROID_KEYSTORE_BASE64 = options.androidKeystoreBase64;
    // Match the documented-option precedence used by UnityEnvironment.
    process.env.ANDROID_KEYSTORE_PASS = options.androidKeystorePassword || options.androidKeystorePass;
    process.env.ANDROID_KEYALIAS_NAME = options.androidKeyAlias || options.androidKeyAliasName || options.androidKeyaliasName;
    process.env.ANDROID_KEYALIAS_PASS = options.androidKeyAliasPassword || options.androidKeyAliasPass || options.androidKeyaliasPass;
    process.env.ANDROID_TARGET_SDK_VERSION = options.androidTargetSdkVersion;
    process.env.ANDROID_SDK_MANAGER_PARAMETERS = options.androidSdkManagerParameters;
    process.env.ANDROID_EXPORT_TYPE = options.androidExportType;
    process.env.ANDROID_SYMBOL_TYPE = options.androidSymbolType;
    process.env.CUSTOM_PARAMETERS = options.customParameters;
    process.env.CHOWN_FILES_TO = options.chownFilesTo;
  }
}

export { SetupMac };
