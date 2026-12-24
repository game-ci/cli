import { createHash, randomUUID } from 'node:crypto';
import { fsSync as fs, path } from '../../../dependencies.ts';
import type { Options } from '../../../dependencies.ts';

const FILE_NAME = 'services-config.json';

/**
 * Unity's `services-config.json`, which tells the licensing client which
 * licence server to use. Containers get its folder mounted, and the macOS
 * scripts copy the file (dist/platforms/mac/steps/services_config.sh).
 *
 * Every licence server and toolset has a folder of its own, so runs that share
 * an install and use different servers never read each other's file, and runs
 * that use the same server write identical ones. The folder follows from the
 * options alone, so whoever mounts it needs nothing from whoever wrote it.
 */
export const ServicesConfig = {
  /** The folder to mount as Unity's machine-wide `config` folder. */
  directory: ({ cliDistPath, unityLicensingServer, unityLicensingToolset }: Options): string => {
    const identity = JSON.stringify([unityLicensingServer || '', unityLicensingToolset || '']);
    const digest = createHash('sha256').update(identity).digest('hex').slice(0, 16);

    return `${cliDistPath}/unity-config/generated/${digest}`;
  },

  file: (options: Options): string => path.join(ServicesConfig.directory(options), FILE_NAME),

  write: (options: Options): void => {
    const { cliDistPath, unityLicensingServer, unityLicensingToolset } = options;
    const template = `${cliDistPath}/unity-config/${FILE_NAME}.template`;
    if (!fs.existsSync(template)) {
      log.error(`Missing services config ${template}`);

      return;
    }

    const config = JSON.parse(fs.readFileSync(template, 'utf-8'));
    config.licensingServiceBaseUrl = unityLicensingServer || '';
    if (unityLicensingToolset) config.toolset = unityLicensingToolset;
    const contents = `${JSON.stringify(config, undefined, 2)}\n`;

    const directory = ServicesConfig.directory(options);
    const file = ServicesConfig.file(options);
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf-8') === contents) return;

    // Renamed into place, so a concurrent run never reads half a file.
    const staging = path.join(directory, `${FILE_NAME}.${randomUUID()}`);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(staging, contents);
    fs.renameSync(staging, file);
  },
} as const;
