import { describe, it, expect, mock, afterEach } from 'bun:test';
import { ActivateCommand } from './activate-command.ts';
import { Docker } from '../../model/index.ts';
import { MacBuilder } from '../../model/mac-builder.ts';
import { PlatformSetup } from '../../logic/unity/platform-setup/index.ts';
import { PlatformValidation } from '../../logic/unity/platform-validation/platform-validation.ts';
import { FloatingLeases } from '../../logic/unity/license/floating-leases.ts';
import { yargs } from '../../dependencies.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const originalDockerRun = Docker.run;
const originalMacBuilderRun = MacBuilder.run;
const originalPlatformSetup = PlatformSetup.setup;
const originalCheckCompatibility = PlatformValidation.checkCompatibility;

afterEach(() => {
  // All are shared statics — restore them so other test files exercising the
  // real implementations aren't affected by this file's mocks.
  Docker.run = originalDockerRun;
  MacBuilder.run = originalMacBuilderRun;
  PlatformSetup.setup = originalPlatformSetup;
  PlatformValidation.checkCompatibility = originalCheckCompatibility;
});

const baseOptions = { hostPlatform: 'linux', engineVersion: '2019.2.11f1', targetPlatform: 'Test' } as any;

describe('ActivateCommand', () => {
  it('runs Docker with activateOnly set, and returns true, on non-mac hosts', async () => {
    PlatformValidation.checkCompatibility = mock(() => {});
    PlatformSetup.setup = mock(() => Promise.resolve());
    const dockerRunMock = mock(() => Promise.resolve());
    Docker.run = dockerRunMock;

    const command = new ActivateCommand('activate');
    const result = await command.execute(baseOptions);

    expect(result).toBe(true);
    expect(dockerRunMock).toHaveBeenCalled();
    const [, optionsPassedToDocker] = dockerRunMock.mock.calls[0];
    expect(optionsPassedToDocker.activateOnly).toBe(true);
  });

  it('runs MacBuilder instead of Docker on darwin hosts', async () => {
    PlatformValidation.checkCompatibility = mock(() => {});
    PlatformSetup.setup = mock(() => Promise.resolve());
    const dockerRunMock = mock(() => Promise.resolve());
    const macBuilderRunMock = mock(() => Promise.resolve());
    Docker.run = dockerRunMock;
    MacBuilder.run = macBuilderRunMock;

    const command = new ActivateCommand('activate');
    await command.execute({ ...baseOptions, hostPlatform: 'darwin' });

    expect(macBuilderRunMock).toHaveBeenCalled();
    expect(dockerRunMock).not.toHaveBeenCalled();
  });

  it.each([
    ['a floating licence', { unityLicensingServer: 'http://ls:8080' }, true],
    ['any other licence', { unitySerial: 'F4-XXXX' }, false],
  ])('for %s, gives the activation a folder to record its lease in: %p', async (_licence, licence, expected) => {
    const cliStoragePath = fs.mkdtempSync(path.join(os.tmpdir(), 'activate-'));
    PlatformValidation.checkCompatibility = mock(() => {});
    PlatformSetup.setup = mock(() => Promise.resolve());
    const run = mock((_image: string, _options: any) => Promise.resolve());
    Docker.run = run as any;
    const options = { ...baseOptions, ...licence, cliStoragePath, currentWorkDir: '/work' };

    try {
      await new ActivateCommand('activate').execute(options);

      const { floatingLeasesPath } = run.mock.calls[0][1];
      expect(floatingLeasesPath).toBe(expected ? FloatingLeases.directory(options) : undefined);
      expect(fs.existsSync(FloatingLeases.directory(options))).toBe(expected);
    } finally {
      fs.rmSync(cliStoragePath, { recursive: true, force: true });
    }
  });

  it('does not mutate the original options object', async () => {
    PlatformValidation.checkCompatibility = mock(() => {});
    PlatformSetup.setup = mock(() => Promise.resolve());
    Docker.run = mock(() => Promise.resolve());

    const command = new ActivateCommand('activate');
    await command.execute(baseOptions);

    expect(baseOptions.activateOnly).toBeUndefined();
  });

  it('defaults targetPlatform to NoTarget, not the build-oriented StandaloneWindows64 default', async () => {
    // Real bug (game-ci/unity-activate#111 thin-wrapper CI): `game-ci
    // activate <path>` with no --target-platform inherited UnityOptions'
    // build default of StandaloneWindows64, which threw "Windows-based
    // builds are only supported on 2019.3.X+" for older Unity versions even
    // though activation doesn't build anything. NoTarget maps to the
    // generic image and skips that check entirely.
    const parser = yargs([]).exitProcess(false).fail((message, error) => {
      throw error || new Error(message);
    });

    const command = new ActivateCommand('activate');
    await command.configureOptions(parser as any);

    const argv = await parser.parseAsync();

    expect(argv.targetPlatform).toBe('NoTarget');
  });

  it('still honors an explicitly passed targetPlatform', async () => {
    const parser = yargs(['--targetPlatform', 'StandaloneLinux64']).exitProcess(false).fail((message, error) => {
      throw error || new Error(message);
    });

    const command = new ActivateCommand('activate');
    await command.configureOptions(parser as any);

    const argv = await parser.parseAsync();

    expect(argv.targetPlatform).toBe('StandaloneLinux64');
  });
});
