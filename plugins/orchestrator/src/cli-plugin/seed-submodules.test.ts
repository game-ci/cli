import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { it, expect } from 'vitest';
import { seedSubmodulePins } from './seed-submodules';

function git(root: string, ...args: string[]) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=Example',
      '-c',
      'user.email=example@example.invalid',
      '-c',
      'protocol.file.allow=always',
      ...args,
    ],
    {
      env,
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  ).trim();
}

it('seeds only exact missing commits and preserves both checkout states and configured remotes', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'parent pin '));
  const source = path.join(temp, 'source');
  const parent = path.join(temp, 'parent');
  const child = path.join(temp, 'child');
  const name = 'sample module';
  const to = path.join(child, name),
    from = path.join(parent, name);
  try {
    for (const root of [source, parent, child]) {
      fs.mkdirSync(root);
      git(root, 'init', '-q');
    }
    git(source, 'commit', '--allow-empty', '-m', 'old');
    for (const project of [parent, child]) git(project, 'submodule', 'add', '-q', source, name);
    const old = git(to, 'rev-parse', 'HEAD');
    const remote = git(to, 'remote', 'get-url', 'origin');
    git(from, 'commit', '--allow-empty', '-m', 'new');
    const pin = git(from, 'rev-parse', 'HEAD');
    git(child, 'update-index', '--cacheinfo', '160000,' + pin + ',' + name);
    git(from, 'commit', '--allow-empty', '-m', 'mismatch');
    expect(seedSubmodulePins(child, parent).skipped).toBe(1);
    git(from, 'checkout', '--detach', pin);
    const backup = to + '.backup';
    fs.renameSync(to, backup);
    fs.symlinkSync(from, to, process.platform === 'win32' ? 'junction' : 'dir');
    expect(seedSubmodulePins(child, parent).skipped).toBe(1);
    fs.unlinkSync(to);
    fs.renameSync(backup, to);
    git(to, 'symbolic-ref', 'refs/game-ci/parent-pin', git(to, 'symbolic-ref', 'HEAD'));
    expect(seedSubmodulePins(child, parent).skipped).toBe(1);
    expect(git(to, 'rev-parse', 'HEAD')).toBe(old);
    git(to, 'symbolic-ref', '--delete', 'refs/game-ci/parent-pin');
    expect(seedSubmodulePins(child, parent)).toEqual({ seeded: 1, present: 0, skipped: 0 });
    expect(seedSubmodulePins(child, parent).present).toBe(1);
    expect(git(to, 'rev-parse', 'refs/game-ci/parent-pin')).toBe(pin);
    expect(git(from, 'rev-parse', 'HEAD')).toBe(pin);
    expect(git(to, 'rev-parse', 'HEAD')).toBe(old);
    expect(git(to, 'remote', 'get-url', 'origin')).toBe(remote);
    git(child, 'submodule', 'update', '--init', '--recursive', '--no-fetch');
    expect(git(to, 'rev-parse', 'HEAD')).toBe(pin);
    expect(() => seedSubmodulePins(child, child)).toThrow(/separate/);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}, 30000);
