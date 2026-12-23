import { createHash } from 'node:crypto';
import { fsSync as fs, path } from '../../../dependencies.ts';
import type { Options } from '../../../dependencies.ts';
import { UnityLicensingMethod } from '../../../model/unity/license/unity-licensing-method.ts';
import { resolveLicensingMethod } from './licensing-method.ts';

const FILE_NAME = 'leases';

const read = (options: Options): string[] => {
  const file = path.join(FloatingLeases.directory(options), FILE_NAME);
  if (!fs.existsSync(file)) return [];

  const lines = fs.readFileSync(file, 'utf-8').split(/\r?\n/);

  return [...new Set(lines.map((line) => line.trim()).filter(Boolean))];
};

/**
 * The floating licences `game-ci activate` acquired and left active, for
 * `game-ci return-license` to hand back. The two are separate processes, and a
 * lease can only be returned by its id, which the licence server gives out once.
 *
 * activate.{sh,ps1} appends the id to the file (record_floating_license), one
 * per line. Records are kept per working directory and licence server, so jobs
 * that share a machine only return their own.
 */
export const FloatingLeases = {
  fileName: FILE_NAME,

  /**
   * Whether these options hand back a floating licence: chosen explicitly, or
   * as the return step resolves `auto` whenever a licence server is set (see
   * resolve_unity_license_return_strategy in licensing_method.sh).
   */
  areUsedBy: (options: Options): boolean => {
    const method = resolveLicensingMethod(options);

    return method === '' ? Boolean(options.unityLicensingServer) : method === UnityLicensingMethod.Floating;
  },

  directory: ({ cliStoragePath, currentWorkDir, unityLicensingServer }: Options): string => {
    const identity = JSON.stringify([currentWorkDir, unityLicensingServer || '']);

    return `${cliStoragePath}/floating-leases/${createHash('sha256').update(identity).digest('hex').slice(0, 16)}`;
  },

  /** Creates the folder leases are recorded in, readable by this user only, and returns it. */
  prepare: (options: Options): string => {
    const directory = FloatingLeases.directory(options);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });

    return directory;
  },

  read,

  /** Drops a lease that was returned, and keeps the others for another try. */
  forget: (options: Options, lease: string): void => {
    const directory = FloatingLeases.directory(options);
    const remaining = read(options).filter((candidate) => candidate !== lease);

    // Removed first: a container that ran as root owns the file, but not the folder.
    fs.rmSync(path.join(directory, FILE_NAME), { force: true });
    if (remaining.length > 0) fs.writeFileSync(path.join(directory, FILE_NAME), `${remaining.join('\n')}\n`);
  },
} as const;
