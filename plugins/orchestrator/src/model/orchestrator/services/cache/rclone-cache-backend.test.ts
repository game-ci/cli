import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CacheLocation } from './cache-backend';
import { CacheCommandRunner, RcloneCacheBackend } from './rclone-cache-backend';

const rcloneAvailable = (() => {
  try {
    execFileSync('rclone', ['version'], { stdio: 'ignore' });

    return true;
  } catch {
    return false;
  }
})();

describe('RcloneCacheBackend', () => {
  let root: string;
  let workspace: string;
  let remoteRoot: string;
  let location: CacheLocation;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'rclone-cache-backend-'));
    workspace = path.join(root, 'workspace');
    remoteRoot = path.join(root, 'remote');
    location = { protocol: 'rclone', path: remoteRoot };
    fs.mkdirSync(path.join(workspace, 'Library'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'Library', 'ArtifactDB'), 'artifact-db');
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('only claims rclone locations', () => {
    const backend = new RcloneCacheBackend();
    expect(backend.isCapable(location)).toBe(true);
    expect(backend.isCapable({ protocol: 'local', path: '/tmp/cache' })).toBe(false);
    expect(backend.resolveRoot({ protocol: 'rclone', path: 'remote:bucket/prefix/' })).toBe(
      'remote:bucket/prefix',
    );
    expect(() => backend.resolveRoot({ protocol: 'rclone', path: '  ' })).toThrow(
      /non-empty remote path/,
    );
  });

  it('publishes the folder to <root>/<key>/<folder> through rclone copy', async () => {
    const runner = vi.fn<CacheCommandRunner>(async () => ({
      exitCode: 0,
      stdout: '',
      stderr: '',
    }));
    const backend = new RcloneCacheBackend({ runner });

    await backend.publish(location, workspace, 'key1', 'Library');

    expect(runner).toHaveBeenCalledWith('rclone', [
      'copy',
      path.join(workspace, 'Library'),
      `${remoteRoot}/key1/Library`,
      '--fast-list',
    ]);
  });

  it('rejects publish when the source is missing or rclone fails', async () => {
    const backend = new RcloneCacheBackend({
      runner: vi.fn(async () => ({ exitCode: 2, stdout: '', stderr: 'access denied' })),
    });
    await expect(backend.publish(location, workspace, 'key1', 'Library')).rejects.toThrow(
      /rclone publish .* failed \(exit 2\): access denied/,
    );
    await expect(backend.publish(location, root, 'key1', 'Missing')).rejects.toThrow(
      /Cache source folder does not exist/,
    );
  });

  it('maps rclone missing-path exit codes (3/4) to miss', async () => {
    for (const exitCode of [3, 4]) {
      const backend = new RcloneCacheBackend({
        runner: vi.fn(async () => ({ exitCode, stdout: '', stderr: 'directory not found' })),
      });
      const result = await backend.restore(location, 'missing', 'Library', path.join(root, 'out'));
      expect(result).toMatchObject({ status: 'miss', key: 'missing', folder: 'Library' });
    }
  });

  it('maps other rclone failures to failed and leaves an existing destination and staging clean', async () => {
    const destination = path.join(root, 'destination');
    fs.mkdirSync(path.join(destination, 'Library'), { recursive: true });
    fs.writeFileSync(path.join(destination, 'Library', 'keep.txt'), 'old');
    const backend = new RcloneCacheBackend({
      runner: vi.fn(async (_command, args) => {
        // Simulate rclone creating a partial staging copy before failing.
        fs.mkdirSync(args[2], { recursive: true });
        fs.writeFileSync(path.join(args[2], 'partial.bin'), 'partial');

        return { exitCode: 2, stdout: '', stderr: 'connection reset by peer' };
      }),
    });

    const result = await backend.restore(location, 'key1', 'Library', destination);

    expect(result.status).toBe('failed');
    if (result.status === 'failed') {
      expect(result.error.message).toContain('connection reset by peer');
    }
    expect(fs.readFileSync(path.join(destination, 'Library', 'keep.txt'), 'utf8')).toBe('old');
    expect(fs.readdirSync(destination)).toEqual(['Library']);
  });

  it('materializes a successful restore atomically after the full copy', async () => {
    const destination = path.join(root, 'destination');
    const runner = vi.fn<CacheCommandRunner>(async (_command, args) => {
      // rclone copy <target> <staging>: write the entry's contents into staging.
      fs.mkdirSync(args[2], { recursive: true });
      fs.writeFileSync(path.join(args[2], 'ArtifactDB'), 'restored');

      return { exitCode: 0, stdout: '', stderr: '' };
    });
    const backend = new RcloneCacheBackend({ runner });

    const result = await backend.restore(location, 'key1', 'Library', destination);

    expect(result).toMatchObject({ status: 'hit', key: 'key1', folder: 'Library' });
    expect(fs.readFileSync(path.join(destination, 'Library', 'ArtifactDB'), 'utf8')).toBe(
      'restored',
    );
    expect(fs.readdirSync(destination)).toEqual(['Library']);
  });

  it('returns failed when the rclone command itself cannot run', async () => {
    const backend = new RcloneCacheBackend({
      runner: vi.fn(async () => {
        throw new Error('spawn rclone ENOENT');
      }),
    });

    const result = await backend.restore(location, 'key1', 'Library', path.join(root, 'out'));

    expect(result.status).toBe('failed');
    if (result.status === 'failed') {
      expect(result.error.message).toContain('spawn rclone ENOENT');
    }
  });

  // Proves a real remote-style adapter can publish and restore the same key
  // with the shared layout, using rclone's local backend when the binary is
  // available (it is in the rclone-tests job; skipped elsewhere).
  it.skipIf(!rcloneAvailable)(
    'round-trips one key through a real rclone copy and reports a missing key as miss',
    async () => {
      const backend = new RcloneCacheBackend();

      await backend.publish(location, workspace, 'key1', 'Library');

      expect(fs.readFileSync(path.join(remoteRoot, 'key1', 'Library', 'ArtifactDB'), 'utf8')).toBe(
        'artifact-db',
      );

      const destination = path.join(root, 'real-restore');
      const hit = await backend.restore(location, 'key1', 'Library', destination);
      expect(hit).toMatchObject({ status: 'hit', key: 'key1', folder: 'Library' });
      expect(fs.readFileSync(path.join(destination, 'Library', 'ArtifactDB'), 'utf8')).toBe(
        'artifact-db',
      );

      const miss = await backend.restore(
        location,
        'missing-key',
        'Library',
        path.join(root, 'miss-restore'),
      );
      expect(miss.status).toBe('miss');
    },
    30000,
  );
});
