import { fsSync as fs } from '../../../dependencies.ts';
import type { Options } from '../../../dependencies.ts';
import { UnityLicensingMethod } from '../../../model/unity/license/unity-licensing-method.ts';
import { resolveLicensingMethod } from '../license/licensing-method.ts';

class ValidateWindows {
  public static validate(options: Options) {
    const { targetPlatform, unityEmail, unityPassword, unityLicensingServer } = options;
    ValidateWindows.validateWindowsPlatformRequirements(targetPlatform);
    // An explicit personal, serial or file method never contacts the server.
    const canUseLicensingServer = ['', UnityLicensingMethod.Floating].includes(resolveLicensingMethod(options));
    const hasLicensingServer = canUseLicensingServer && Boolean(unityLicensingServer);
    if (!hasLicensingServer && (!unityEmail || !unityPassword)) {
      throw new Error(String.dedent`
        A Unity licensing server, or a Unity email and password, must be set for Windows based builds to authenticate the license.

        Please make sure to set the unityLicensingServer (UNITY_LICENSING_SERVER) parameter, or the unityEmail (UNITY_EMAIL) and unityPassword (UNITY_PASSWORD) parameters.
      `);
    }
  }

  private static validateWindowsPlatformRequirements(platform: string) {
    switch (platform) {
      case 'StandaloneWindows':
        this.checkForVisualStudio();
        this.checkForWin10SDK();
        break;
      case 'StandaloneWindows64':
        this.checkForVisualStudio();
        this.checkForWin10SDK();
        break;
      case 'WSAPlayer':
        this.checkForVisualStudio();
        this.checkForWin10SDK();
        break;
      case 'tvOS':
        this.checkForVisualStudio();
        break;
    }
  }

  private static checkForWin10SDK() {
    const windows10SDKPathExists = fs.existsSync('C:/Program Files (x86)/Windows Kits');
    if (!windows10SDKPathExists) {
      throw new Error(String.dedent`
        Windows 10 SDK not found in default location. Please make sure this machine has a Windows 10 SDK installed.

        Download here: https://developer.microsoft.com/en-us/windows/downloads/windows-sdk/
      `);
    }
  }

  private static checkForVisualStudio() {
    const visualStudioInstallPathExists = fs.existsSync('C:/Program Files (x86)/Microsoft Visual Studio');
    const visualStudioDataPathExists = fs.existsSync('C:/ProgramData/Microsoft/VisualStudio');

    if (!visualStudioInstallPathExists || !visualStudioDataPathExists) {
      throw new Error(String.dedent`
        Visual Studio not found at the default location.

        Please make sure the runner has Visual Studio installed in the default location

        Download here: https://visualstudio.microsoft.com/downloads/
      `);
    }
  }
}

export { ValidateWindows };
