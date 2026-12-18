import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CacheLocation } from './cache-backend';
import { LocalCacheBackend } from './local-cache-backend';

describe('LocalCacheBackend', () => {
  let root: string;
  let workspace: string;
  let cacheRoot: string;
  let location: CacheLocation;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'local-cache-backend-'));
    workspace = path.join(root, 'workspace');
    cacheRoot = path.join(root, 'cache');
    location = { protocol: 'local', path: cacheRoot };
    fs.mkdirSync(path.join(workspace, 'Library'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'Library', 'ArtifactDB'), 'artifact-db');
    fs.writeFileSync(path.join(workspace, 'Library', 'extra.asset'), 'asset');
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('only claims local cache locations', () => {
    const backend = new LocalCacheBackend();
    expect(backend.isCapable(location)).toBe(true);
    expect(backend.isCapable({ protocol: 'rclone', path: 'remote:bucket' })).toBe(false);
    expect(() => backend.resolveRoot({ protocol: 'rclone', path: 'remote:bucket' })).toThrow(
      /cannot handle cache location protocol 'rclone'/,
    );
  });

  it('publishes and restores the same key using LocalCacheService layout', async () => {
    const backend = new LocalCacheBackend({
      saveMode: 'copy-directory',
      restoreMode: 'copy-directory',
    });

    await backend.publish(location, workspace, 'platform-1.0-main', 'Library');

    // Layout is <root>/<key>/<folder>, identical to LocalCacheService.
    expect(
      fs.readFileSync(path.join(cacheRoot, 'platform-1.0-main', 'Library', 'ArtifactDB'), 'utf8'),
    ).toBe('artifact-db');
    // copy-directory leaves the workspace copy in place.
    expect(fs.existsSync(path.join(workspace, 'Library', 'ArtifactDB'))).toBe(true);

    const restoredWorkspace = path.join(root, 'restored');
    const result = await backend.restore(
      location,
      'platform-1.0-main',
      'Library',
      restoredWorkspace,
    );

    expect(result).toMatchObject({ status: 'hit', key: 'platform-1.0-main', folder: 'Library' });
    expect(fs.readFileSync(path.join(restoredWorkspace, 'Library', 'ArtifactDB'), 'utf8')).toBe(
      'artifact-db',
    );
    expect(fs.readFileSync(path.join(restoredWorkspace, 'Library', 'extra.asset'), 'utf8')).toBe(
      'asset',
    );
  });

  it('returns miss (not failed) for an absent key', async () => {
    const backend = new LocalCacheBackend();

    const result = await backend.restore(
      location,
      'missing-key',
      'Library',
      path.join(root, 'out'),
    );

    expect(result.status).toBe('miss');
    expect(result).toMatchObject({ key: 'missing-key', folder: 'Library' });
  });

  it('distinguishes a failed transfer from a miss', async () => {
    const backend = new LocalCacheBackend({
      saveMode: 'copy-directory',
      restoreMode: 'copy-directory',
    });
    await backend.publish(location, workspace, 'key1', 'Library');

    // A file where the destination workspace directory should be makes the
    // local transfer fail with ENOTDIR after the cache entry was found.
    const blockedWorkspace = path.join(root, 'blocked-workspace');
    fs.writeFileSync(blockedWorkspace, 'not a directory');

    const result = await backend.restore(location, 'key1', 'Library', blockedWorkspace);

    expect(result.status).toBe('failed');
    if (result.status === 'failed') {
      expect(result.error).toBeInstanceOf(Error);
    }
  });

  // GNU tar on Windows treats drive-letter paths as remote hosts unless
  // --force-local is passed; tar mode is exercised on POSIX CI.
  it.skipIf(process.platform === 'win32')('preserves tar mode end to end', async () => {
    const backend = new LocalCacheBackend({ saveMode: 'tar', restoreMode: 'tar' });
    await backend.publish(location, workspace, 'tar-key', 'Library');

    const savedTar = fs
      .readdirSync(path.join(cacheRoot, 'tar-key', 'Library'))
      .find((name) => name.endsWith('.tar'));
    expect(savedTar).toBeDefined();

    const restoredWorkspace = path.join(root, 'tar-restored');
    const result = await backend.restore(location, 'tar-key', 'Library', restoredWorkspace);

    expect(result.status).toBe('hit');
    expect(fs.readFileSync(path.join(restoredWorkspace, 'Library', 'ArtifactDB'), 'utf8')).toBe(
      'artifact-db',
    );
  });
});
