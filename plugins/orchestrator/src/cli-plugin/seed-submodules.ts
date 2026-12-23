import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

function git(cwd: string, ...args: string[]) {
  // Avoid inheriting repository overrides from runners or parent Git hooks.
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
  return execFileSync('git', ['--no-replace-objects', '--literal-pathspecs', ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...env, GIT_ALLOW_PROTOCOL: 'file', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
  });
}

function inside(root: string, directory: string) {
  const rel = path.relative(root, directory);
  return rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

function safePath(root: string, directory: string) {
  if (!inside(root, directory)) return false;
  let cursor = root;
  for (const segment of path.relative(root, directory).split(path.sep)) {
    cursor = path.join(cursor, segment);
    if (fs.lstatSync(cursor, { throwIfNoEntry: false })?.isSymbolicLink()) return false;
  }
  return true;
}

function checkout(folder: string) {
  const root = fs.realpathSync(folder);
  if (
    !fs.lstatSync(path.join(root, '.git')).isDirectory() ||
    fs.realpathSync(git(root, 'rev-parse', '--show-toplevel').trimEnd()) !== root
  ) {
    throw new Error('Expected an independent Git checkout for submodule seeding');
  }
  return root;
}

function moduleAt(root: string, relative: string) {
  const module = path.resolve(root, relative);
  if (
    !safePath(root, module) ||
    !safePath(root, path.join(module, '.git')) ||
    !fs.existsSync(path.join(module, '.git'))
  )
    return;
  const [top, admin, common] = git(
    module,
    'rev-parse',
    '--path-format=absolute',
    '--show-toplevel',
    '--absolute-git-dir',
    '--git-common-dir',
  )
    .trimEnd()
    .split(/\r?\n/);
  if (fs.realpathSync(top) !== module || path.resolve(admin) !== path.resolve(common)) return;
  const dir = path.resolve(admin);
  if (dir !== path.join(module, '.git') && !inside(path.join(root, '.git', 'modules'), dir)) return;
  if (
    ![
      'objects',
      'objects/pack',
      'refs/game-ci',
      'refs/game-ci/parent-pin',
      'logs/refs/game-ci/parent-pin',
    ].every((part) => safePath(root, path.join(dir, part)))
  )
    return;
  return module;
}

/** Best-effort local prefetch. Never updates a worktree, HEAD, remote, or index. */
export function seedSubmodulePins(child: string, parent: string) {
  if (!path.isAbsolute(parent)) throw new Error('Provide an absolute trusted parent path');
  const target = checkout(child);
  const source = checkout(parent);
  if (source === target || inside(source, target) || inside(target, source)) {
    throw new Error('Use separate, non-nested trusted Git checkouts');
  }
  const counts = { seeded: 0, present: 0, skipped: 0 };
  for (const entry of git(target, 'ls-files', '--stage', '-z').split('\0')) {
    const match = /^160000 ([0-9a-f]{40}|[0-9a-f]{64}) 0\t(.+)$/s.exec(entry);
    if (!match) continue;
    const [, oid, relative] = match;
    try {
      const to = moduleAt(target, relative);
      if (!to) {
        counts.skipped++;
        continue;
      }
      try {
        git(to, 'cat-file', '-e', oid + '^{commit}');
        counts.present++;
        continue;
      } catch {
        /* Pinned commit is missing locally. */
      }
      const from = moduleAt(source, relative);
      if (!from || git(from, 'rev-parse', '--verify', 'HEAD').trim() !== oid) {
        counts.skipped++;
        continue;
      }
      const pinRef = 'refs/game-ci/parent-pin';
      try {
        git(to, 'symbolic-ref', '-q', pinRef);
        counts.skipped++;
        continue;
      } catch (error) {
        if ((error as { status?: number }).status !== 1) throw error;
      }
      git(
        to,
        'fetch',
        '--no-tags',
        '--no-write-fetch-head',
        '--no-recurse-submodules',
        '--no-auto-maintenance',
        '--no-write-commit-graph',
        '--',
        from,
        oid,
      );
      git(to, 'update-ref', '--no-deref', pinRef, oid);
      git(to, 'cat-file', '-e', oid + '^{commit}');
      counts.seeded++;
    } catch {
      // Leave missing/incompatible stores to the caller's ordinary recursive update.
      counts.skipped++;
    }
  }
  return counts;
}
