import { createHash } from 'node:crypto';
import { fsSync as fs, path } from '../../../dependencies.ts';
import type { Options } from '../../../dependencies.ts';
import { UnityLicensingMethod } from '../../../model/unity/license/unity-licensing-method.ts';
import { resolveLicensingMethod } from './licensing-method.ts';

/**
 * The floating licences `game-ci activate` acquired and left active, for
 * `game-ci return-license` to hand back. The two are separate processes, and a
 * lease can only be returned by its id, which the licence server gives out once.
 *
 * activate.{sh,ps1} records each lease as an empty file named after its id
 * (record_floating_license), so recording one and forgetting another never
 * touch the same file. Records are kept per working directory and licence
 * server, so jobs that share a machine only return their own.
 */
export const FloatingLeases = {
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

  read: (options: Options): string[] => {
    const directory = FloatingLeases.directory(options);

    return fs.existsSync(directory) ? fs.readdirSync(directory).sort() : [];
  },

  /** Drops a lease that was returned. */
  forget: (options: Options, lease: string): void => {
    fs.rmSync(path.join(FloatingLeases.directory(options), lease), { force: true });
  },
} as const;
