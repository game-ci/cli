import { yargs } from '../dependencies.ts';
import { DockerTestOptions } from './docker-test-options.ts';

const parserFor = (argv: string[]) =>
  yargs(argv)
    .exitProcess(false)
    .fail((message, error) => {
      throw error || new Error(message);
    });

const registryEnvironmentKeys = ['UPM_REGISTRY_TOKEN', 'UPM_REGISTRY_USER'] as const;

describe('DockerTestOptions', () => {
  describe('private registry credentials', () => {
    const savedEnvironment: Partial<Record<string, string>> = {};

    beforeEach(() => {
      for (const key of registryEnvironmentKeys) {
        savedEnvironment[key] = process.env[key];
        delete process.env[key];
      }
    });

    afterEach(() => {
      for (const key of registryEnvironmentKeys) {
        if (savedEnvironment[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnvironment[key];
      }
    });

    it('defaults to empty when neither flag nor environment variable is set', async () => {
      const parser = parserFor([]);
      DockerTestOptions.configure(parser);

      const argv = await parser.parseAsync();

      expect(argv.privateRegistryToken).toBe('');
      expect(argv.privateRegistryUser).toBe('');
    });

    it('reads UPM_REGISTRY_TOKEN and UPM_REGISTRY_USER from the environment', async () => {
      // unity-test-runner documents passing these via `env:`, and has no
      // action inputs for them, so the environment is their only route in.
      process.env.UPM_REGISTRY_TOKEN = 'token-from-env';
      process.env.UPM_REGISTRY_USER = 'user-from-env';
      const parser = parserFor([]);
      DockerTestOptions.configure(parser);

      const argv = await parser.parseAsync();

      expect(argv.privateRegistryToken).toBe('token-from-env');
      expect(argv.privateRegistryUser).toBe('user-from-env');
    });

    it('prefers explicit flags over the environment', async () => {
      process.env.UPM_REGISTRY_TOKEN = 'token-from-env';
      process.env.UPM_REGISTRY_USER = 'user-from-env';
      const parser = parserFor([
        '--privateRegistryToken',
        'token-from-flag',
        '--privateRegistryUser',
        'user-from-flag',
      ]);
      DockerTestOptions.configure(parser);

      const argv = await parser.parseAsync();

      expect(argv.privateRegistryToken).toBe('token-from-flag');
      expect(argv.privateRegistryUser).toBe('user-from-flag');
    });

    it('names the environment variable in help instead of printing the token', async () => {
      process.env.UPM_REGISTRY_TOKEN = 'token-from-env';
      const parser = parserFor([]);
      DockerTestOptions.configure(parser);

      const help = await parser.getHelp();

      expect(help).not.toContain('token-from-env');
      expect(help).toContain('UPM_REGISTRY_TOKEN');
      expect(help).toContain('UPM_REGISTRY_USER');
    });
  });

  describe('skipActivation', () => {
    it('defaults to false', async () => {
      const parser = parserFor([]);
      DockerTestOptions.configure(parser);

      const argv = await parser.parseAsync();

      expect(argv.skipActivation).toBe(false);
    });

    it('is set by --skipActivation', async () => {
      const parser = parserFor(['--skipActivation']);
      DockerTestOptions.configure(parser);

      const argv = await parser.parseAsync();

      expect(argv.skipActivation).toBe(true);
    });
  });
});
