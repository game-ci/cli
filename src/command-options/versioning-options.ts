import type { YargsInstance } from '../dependencies.ts';
import { VersioningStrategies } from '../model/versioning/versioning-strategies.ts';
import { VersioningStrategy } from '../model/versioning/versioning-strategy.ts';
import { buildVersioning } from '../middleware/build-versioning/index.ts';
import { IOptions } from './options-interface.ts';

export class VersioningOptions implements IOptions {
  public static readonly title = 'Versioning options:';

  public static async configure(yargs: YargsInstance): Promise<void> {
    yargs
      .option('versioningStrategy', {
        description: 'Versioning strategy',
        choices: VersioningStrategies.all,
        demandOption: false,
        default: VersioningStrategy.Semantic,
      })
      .option('version', {
        // yargs has a --version of its own, so this one never counts as added.
        group: VersioningOptions.title,
        description: String.dedent`
          Custom version to use for the build.
          Only used when versioningStrategy is set to Custom`,
        type: 'string',
        default: '',
      })
      .option('androidVersionCode', {
        description: String.dedent`
          Custom version code for android specifically.`,
        type: 'string',
        default: '',
      })
      .option('allowDirtyBuild', {
        description: 'Allow a dirty build',
        type: 'boolean',
        demandOption: false,
        default: false,
      })
      .default('buildVersion', 'placeholder')
      .hide('buildVersion')
      .middleware([buildVersioning]);
  }
}
