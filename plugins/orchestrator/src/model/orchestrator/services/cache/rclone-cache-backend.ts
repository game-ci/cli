import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CacheBackend, CacheLocation, CacheRestoreResult, toCacheError } from './cache-backend';
import { moveDirectory, removeDirectory } from './move-directory';

export interface CacheCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type CacheCommandRunner = (command: string, args: string[]) => Promise<CacheCommandResult>;

/** Rclone's exit codes for a source path that does not exist. */
const RCLONE_MISS_EXIT_CODES = new Set([3, 4]);

/**
 * Runs a command without a shell so remote paths containing spaces or
 * metacharacters cannot be interpreted by the shell.
 */
export const defaultCacheCommandRunner: CacheCommandRunner = (command, args) =>
  new Promise((resolve) => {
    execFile(
      command,
      args,
      { maxBuffer: 64 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ exitCode: 0, stdout: String(stdout), stderr: String(stderr) });

          return;
        }
        const code = (error as NodeJS.ErrnoException & { code?: number | string }).code;
        resolve({
          exitCode: typeof code === 'number' ? code : 1,
          stdout: String(stdout ?? ''),
          stderr: String(stderr || error.message),
        });
      },
    );
  });

export interface RcloneCacheBackendOptions {
  runner?: CacheCommandRunner;
}

/**
 * CacheBackend backed by an rclone remote (or a local path rclone can copy
 * to/from). Entries live at `<location.path>/<key>/<folder>`, the same
 * key/folder shape as the local backend and the legacy rclone container hooks.
 *
 * Restore copies into a sibling staging directory first, so a missing entry
 * returns `miss`, a failed transfer returns `failed`, and the destination is
 * only replaced after a complete copy succeeds.
 */
export class RcloneCacheBackend implements CacheBackend {
  readonly protocol = 'rclone';
  private readonly run: CacheCommandRunner;

  constructor(options: RcloneCacheBackendOptions = {}) {
    this.run = options.runner ?? defaultCacheCommandRunner;
  }

  isCapable(location: CacheLocation): boolean {
    return location.protocol === 'rclone';
  }

  resolveRoot(location: CacheLocation): string {
    this.assertCapable(location);
    const root = location.path.trim().replace(/[\\/]+$/, '');
    if (!root) {
      throw new Error(
        "RcloneCacheBackend requires a non-empty remote path (e.g. 'remote:bucket/prefix')",
      );
    }

    return root;
  }

  entryPath(location: CacheLocation, key: string, folder: string): string {
    return `${this.resolveRoot(location)}/${key}/${folder}`;
  }

  async publish(
    location: CacheLocation,
    source: string,
    key: string,
    folder: string,
  ): Promise<void> {
    const sourceFolder = path.join(source, folder);
    if (!fs.existsSync(sourceFolder)) {
      throw new Error(`Cache source folder does not exist: ${sourceFolder}`);
    }

    const target = this.entryPath(location, key, folder);
    const result = await this.run('rclone', ['copy', sourceFolder, target, '--fast-list']);
    if (result.exitCode !== 0) {
      throw new Error(
        `rclone publish of ${sourceFolder} to ${target} failed (exit ${result.exitCode}): ${result.stderr.trim()}`,
      );
    }
  }

  async restore(
    location: CacheLocation,
    key: string,
    folder: string,
    destination: string,
  ): Promise<CacheRestoreResult> {
    const target = this.entryPath(location, key, folder);
    const destinationFolder = path.join(destination, folder);
    const staging = path.join(
      path.dirname(destinationFolder),
      `.${path.basename(destinationFolder)}.partial-${process.pid}-${Date.now().toString(36)}`,
    );

    try {
      fs.mkdirSync(path.dirname(destinationFolder), { recursive: true });
      const result = await this.run('rclone', ['copy', target, staging, '--fast-list']);

      if (RCLONE_MISS_EXIT_CODES.has(result.exitCode)) {
        return {
          status: 'miss',
          key,
          folder,
          reason: result.stderr.trim() || `remote cache entry not found: ${target}`,
        };
      }
      if (result.exitCode !== 0) {
        return {
          status: 'failed',
          key,
          folder,
          error: new Error(
            `rclone restore of ${target} failed (exit ${result.exitCode}): ${result.stderr.trim()}`,
          ),
        };
      }

      if (fs.existsSync(destinationFolder)) {
        const removal = removeDirectory(destinationFolder);
        if (removal.outcome === 'kept-whole') {
          return {
            status: 'failed',
            key,
            folder,
            error: new Error(
              `could not replace the existing destination at ${destinationFolder}: ${removal.error}`,
            ),
          };
        }
      }
      moveDirectory(staging, destinationFolder);

      return { status: 'hit', key, folder, source: target };
    } catch (error) {
      return { status: 'failed', key, folder, error: toCacheError(error) };
    } finally {
      if (fs.existsSync(staging)) {
        fs.rmSync(staging, { recursive: true, force: true });
      }
    }
  }

  private assertCapable(location: CacheLocation): void {
    if (!this.isCapable(location)) {
      throw new Error(
        `RcloneCacheBackend cannot handle cache location protocol '${location.protocol}'`,
      );
    }
  }
}
