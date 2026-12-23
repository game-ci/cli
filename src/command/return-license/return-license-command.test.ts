import { describe, it, expect, mock, afterEach, beforeEach } from 'bun:test';
import { ReturnLicenseCommand } from './return-license-command.ts';
import { Docker } from '../../model/index.ts';
import { MacBuilder } from '../../model/mac-builder.ts';
import { PlatformSetup } from '../../logic/unity/platform-setup/index.ts';
import { PlatformValidation } from '../../logic/unity/platform-validation/platform-validation.ts';
import { FloatingLeases } from '../../logic/unity/license/floating-leases.ts';
import { SecretRedaction } from '../../model/secret-redaction.ts';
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

describe('ReturnLicenseCommand', () => {
  it('runs Docker with returnLicenseOnly set, and returns true, on non-mac hosts', async () => {
    PlatformValidation.checkCompatibility = mock(() => {});
    PlatformSetup.setup = mock(() => Promise.resolve());
    const dockerRunMock = mock(() => Promise.resolve());
    Docker.run = dockerRunMock;

    const command = new ReturnLicenseCommand('return-license');
    const result = await command.execute(baseOptions);

    expect(result).toBe(true);
    expect(dockerRunMock).toHaveBeenCalled();
    const [, optionsPassedToDocker] = dockerRunMock.mock.calls[0];
    expect(optionsPassedToDocker.returnLicenseOnly).toBe(true);
  });

  it('clears activateOnly, which would otherwise skip the return entirely', async () => {
    // The two flags are mutually exclusive: runsteps.sh's ACTIVATE_ONLY branch
    // exits without returning the license.
    PlatformValidation.checkCompatibility = mock(() => {});
    PlatformSetup.setup = mock(() => Promise.resolve());
    const dockerRunMock = mock(() => Promise.resolve());
    Docker.run = dockerRunMock;

    const command = new ReturnLicenseCommand('return-license');
    await command.execute({ ...baseOptions, activateOnly: true });

    const [, optionsPassedToDocker] = dockerRunMock.mock.calls[0];
    expect(optionsPassedToDocker.activateOnly).toBe(false);
    expect(optionsPassedToDocker.returnLicenseOnly).toBe(true);
  });

  it('runs MacBuilder instead of Docker on darwin hosts', async () => {
    PlatformValidation.checkCompatibility = mock(() => {});
    PlatformSetup.setup = mock(() => Promise.resolve());
    const dockerRunMock = mock(() => Promise.resolve());
    const macBuilderRunMock = mock(() => Promise.resolve());
    Docker.run = dockerRunMock;
    MacBuilder.run = macBuilderRunMock;

    const command = new ReturnLicenseCommand('return-license');
    await command.execute({ ...baseOptions, hostPlatform: 'darwin' });

    expect(macBuilderRunMock).toHaveBeenCalled();
    expect(dockerRunMock).not.toHaveBeenCalled();
  });

  it('does not mutate the original options object', async () => {
    PlatformValidation.checkCompatibility = mock(() => {});
    PlatformSetup.setup = mock(() => Promise.resolve());
    Docker.run = mock(() => Promise.resolve());

    const command = new ReturnLicenseCommand('return-license');
    await command.execute(baseOptions);

    expect(baseOptions.returnLicenseOnly).toBeUndefined();
  });

  describe('with a licensing server', () => {
    let cliStoragePath: string;
    let floatingOptions: any;

    const activated = (...leases: string[]) =>
      fs.writeFileSync(path.join(FloatingLeases.prepare(floatingOptions), FloatingLeases.fileName), leases.join('\n'));

    beforeEach(() => {
      cliStoragePath = fs.mkdtempSync(path.join(os.tmpdir(), 'return-license-'));
      floatingOptions = {
        ...baseOptions,
        cliStoragePath,
        currentWorkDir: '/work',
        unityLicensingServer: 'http://ls:8080',
      };
      PlatformValidation.checkCompatibility = mock(() => {});
      PlatformSetup.setup = mock(() => Promise.resolve());
    });

    afterEach(() => {
      SecretRedaction.reset();
      fs.rmSync(cliStoragePath, { recursive: true, force: true });
    });

    it.each(['linux', 'darwin'])('returns the lease an earlier activate recorded (%s)', async (hostPlatform) => {
      activated('lease-one');
      const run = mock((_options: any) => Promise.resolve());
      Docker.run = mock((_image: string, options: any) => run(options)) as any;
      MacBuilder.run = run as any;

      await new ReturnLicenseCommand('return-license').execute({ ...floatingOptions, hostPlatform });

      expect(run.mock.calls.map(([options]) => options.floatingLease)).toEqual(['lease-one']);
      expect(FloatingLeases.read(floatingOptions)).toEqual([]);
    });

    it('fails, and keeps the lease for another try, when the return fails', async () => {
      activated('lease-one', 'lease-two');
      Docker.run = mock((_image: string, { floatingLease }: any) =>
        floatingLease === 'lease-one' ? Promise.reject(new Error('Docker run exited with code 21.')) : Promise.resolve(),
      ) as any;

      const result = new ReturnLicenseCommand('return-license').execute(floatingOptions);

      await expect(result).rejects.toThrow(/1 of 2 floating license[^]*exited with code 21/);
      expect(FloatingLeases.read(floatingOptions)).toEqual(['lease-one']);
    });

    it('fails without starting a container when no lease was recorded', async () => {
      const dockerRunMock = mock(() => Promise.resolve());
      Docker.run = dockerRunMock as any;

      const result = new ReturnLicenseCommand('return-license').execute(floatingOptions);

      await expect(result).rejects.toThrow('no `game-ci activate` recorded one');
      expect(dockerRunMock).not.toHaveBeenCalled();
    });

    it('keeps the lease out of the log', async () => {
      activated('lease-one');
      Docker.run = mock(() => Promise.resolve()) as any;

      await new ReturnLicenseCommand('return-license').execute(floatingOptions);

      expect(SecretRedaction.redact('returning lease-one')).toBe('returning ***');
    });
  });

  it('defaults targetPlatform to NoTarget, not the build-oriented default', async () => {
    // Same reasoning as ActivateCommand's: returning a license doesn't build
    // anything, so it must not inherit build-target validation.
    const parser = yargs([])
      .exitProcess(false)
      .fail((message, error) => {
        throw error || new Error(message);
      });

    const command = new ReturnLicenseCommand('return-license');
    await command.configureOptions(parser as any);

    const argv = await parser.parseAsync();

    expect(argv.targetPlatform).toBe('NoTarget');
  });
});
