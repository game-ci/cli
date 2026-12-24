import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ensureHydrated } from './library-lfs';

const data = Buffer.from('asset contents');
const oid = createHash('sha256').update(data).digest('hex');
const key = path.join(oid.slice(0, 2), oid.slice(2, 4), oid);
const pointer =
  'version https://git-lfs.github.com/spec/v1\noid sha256:' + oid + '\nsize ' + data.length + '\n';
const file = 'model asset.bin';

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'protocol.file.allow=always', ...args], {
    cwd,
    env: { ...process.env, GIT_LFS_SKIP_SMUDGE: '1' },
    stdio: 'pipe',
  });
}

function init(repo: string) {
  fs.mkdirSync(repo);
  git(repo, 'init', '--quiet');
  git(repo, 'config', 'user.name', 'Cache Test');
  git(repo, 'config', 'user.email', 'fixture@example.invalid');
  git(repo, 'config', 'core.hooksPath', 'no-hooks');
  fs.writeFileSync(
    path.join(repo, '.gitattributes'),
    '*.bin filter=lfs diff=lfs merge=lfs -text\n',
  );
  fs.writeFileSync(path.join(repo, file), pointer);
  git(repo, 'add', '.');
  git(repo, 'commit', '--no-gpg-sign', '-qm', 'fixture');
}

function seed(store: string, bytes = data) {
  const target = path.join(store, key);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, bytes);
}

it('validates the LFS policy before invoking Git', () => {
  expect(() => ensureHydrated('.', { mode: 'fetch' as any })).toThrow('Invalid Library LFS');
  expect(() => ensureHydrated('.', { mode: 'repair', donors: ['../donor'] })).toThrow('absolute');
});

describe.skipIf(spawnSync('git', ['lfs', 'version']).status !== 0)('local Git LFS guard', () => {
  let dir: string;
  let root: string;
  let store: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'library-lfs-'));
    root = path.join(dir, 'project');
    store = path.join(root, '.git', 'lfs', 'objects');
    init(root);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('allows a repository with no tracked LFS files', () => {
    git(root, 'rm', '--force', '--', file);
    git(root, 'commit', '--no-gpg-sign', '-qm', 'empty');
    ensureHydrated(root, { mode: 'verify' });
  }, 30000);

  it('verifies without mutation, then checks out an existing local object', () => {
    seed(store);
    expect(() => ensureHydrated(root, { mode: 'verify' })).toThrow(file);
    expect(fs.readFileSync(path.join(root, file), 'utf8')).toBe(pointer);
    ensureHydrated(root, { mode: 'repair' });
    expect(fs.readFileSync(path.join(root, file))).toEqual(data);
    ensureHydrated(root, { mode: 'verify' });
  }, 30000);

  it('rejects a wrong hash and repairs an initialized submodule from the next donor', () => {
    const module = path.join(dir, 'source');
    init(module);
    git(root, 'submodule', 'add', '--quiet', module, 'nested module');
    const bad = path.join(dir, 'bad');
    const good = path.join(dir, 'good');
    seed(bad, Buffer.alloc(data.length));
    seed(good);
    expect(() => ensureHydrated(root, { mode: 'repair', donors: [bad] })).toThrow('nested module');
    expect(fs.existsSync(path.join(store, key))).toBe(false);
    ensureHydrated(root, { mode: 'repair', donors: [bad, good] });
    expect(fs.readFileSync(path.join(root, file))).toEqual(data);
    expect(fs.readFileSync(path.join(root, 'nested module', file))).toEqual(data);
  }, 60000);
});
