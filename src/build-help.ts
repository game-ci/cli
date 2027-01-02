import type { YargsInstance } from './dependencies.ts';
import { configureOptionGroup } from './command-options/option-group.ts';
import { PluginRegistry } from './plugin/plugin-registry.ts';

/** The project that a request for help is about, as far as a build would find one. */
export type HelpProject = {
  readonly path: string;
  readonly engine: string;
  readonly engineVersion: string;
  readonly isEngineGiven: boolean;
};

const createBuildCommand = (engine: string) => PluginRegistry.createCommand(engine, 'build', []);

const canBuild = (engine: string) => {
  try {
    return createBuildCommand(engine) !== null;
  } catch {
    // A draft plugin claims the command and throws.
    return false;
  }
};

const capitalise = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);

const nameFolder = (path: string) => (path === '.' ? 'this folder' : path);

const listEngines = (reason: string) =>
  [
    `${reason} To see the options of an engine, add one of:`,
    ...PluginRegistry.getRegisteredEngines()
      .filter(canBuild)
      .map((engine) => `  --engine ${engine}`),
  ].join('\n');

const describeFound = ({ path, engine, engineVersion }: HelpProject) =>
  `Found in ${nameFolder(path)}: --engine ${engine}${engineVersion ? ` --engineVersion ${engineVersion}` : ''}`;

export const BuildHelp = {
  /** Adds the options of the project's engine, and returns what the reader should know about that engine. */
  addEngineOptions: async (yargs: YargsInstance, project: HelpProject): Promise<string> => {
    const { path, engine, isEngineGiven } = project;

    try {
      const command = createBuildCommand(engine);
      if (!command) {
        return listEngines(isEngineGiven ? `No engine "${engine}".` : `No project found in ${nameFolder(path)}.`);
      }

      await configureOptionGroup(`${capitalise(engine)} options:`, yargs, (yargs) => command.configureOptions(yargs));
    } catch (error) {
      return `Could not list the options of ${engine}: ${(error as Error).message}`;
    }

    return isEngineGiven ? '' : describeFound(project);
  },
} as const;
