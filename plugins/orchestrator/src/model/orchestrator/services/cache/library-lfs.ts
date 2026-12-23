import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface LibraryLfsPolicy {
  mode: 'verify' | 'repair';
  /** Absolute Git LFS objects directories, each containing aa/bb/<sha256>. */
  donors?: string[];
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' },
  });
}

type Pointer = { name: string; oid: string; size: number; checkout: boolean };

function pending(repo: string): Pointer[] {
  const { files } = JSON.parse(git(repo, 'lfs', 'ls-files', '--json'));
  // Git LFS encodes an empty result as a null slice.
  if (files === null) return [];
  if (!Array.isArray(files)) throw new Error('Expected git lfs ls-files --json support');
  return files.filter((p) => {
    if (
      !p ||
      typeof p.name !== 'string' ||
      typeof p.oid !== 'string' ||
      !/^[a-f0-9]{64}$/.test(p.oid) ||
      !Number.isSafeInteger(p.size) ||
      p.size < 0 ||
      typeof p.checkout !== 'boolean'
    ) {
      throw new Error('Malformed Git LFS file record');
    }
    return !p.checkout;
  });
}

function matches(file: string, pointer: Pointer): boolean {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size !== pointer.size) return false;
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(Math.min(Math.max(1, pointer.size), 1024 * 1024));
  const fd = fs.openSync(file, 'r');
  try {
    for (;;) {
      const count = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (!count) break;
      hash.update(buffer.subarray(0, count));
    }
    return hash.digest('hex') === pointer.oid;
  } finally {
    fs.closeSync(fd);
  }
}

function repair(repo: string, pointers: Pointer[], donors: string[]) {
  // Respect relocated module stores, linked worktrees and custom lfs.storage.
  const store = /^LocalMediaDir=(.+)$/m.exec(git(repo, 'lfs', 'env'))?.[1];
  if (!store || !path.isAbsolute(store)) throw new Error('Missing local Git LFS object store');
  for (const [oid, pointer] of new Map(pointers.map((p) => [p.oid, p]))) {
    const relative = path.join(oid.slice(0, 2), oid.slice(2, 4), oid);
    const target = path.join(store, relative);
    if (fs.existsSync(target)) {
      if (!matches(target, pointer)) throw new Error('Corrupt local Git LFS object ' + oid);
      continue;
    }

    for (const donor of donors) {
      const source = path.join(donor, relative);
      const stat = fs.lstatSync(source, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.size !== pointer.size) continue;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const staged = target + '.' + randomUUID();
      try {
        fs.copyFileSync(source, staged, fs.constants.COPYFILE_EXCL);
        if (!matches(staged, pointer)) continue;
        fs.renameSync(staged, target);
        break;
      } finally {
        fs.rmSync(staged, { force: true });
      }
    }
  }
  // Checkout uses the local object store and preserves modified files.
  git(repo, 'lfs', 'checkout');
}

/** Verify the containing checkout and all initialized submodules before Unity starts. */
export function ensureHydrated(project: string, policy: LibraryLfsPolicy): void {
  if (
    !policy ||
    !['verify', 'repair'].includes(policy.mode) ||
    (policy.donors !== undefined &&
      (!Array.isArray(policy.donors) ||
        !policy.donors.every((p) => typeof p === 'string' && path.isAbsolute(p))))
  ) {
    throw new Error('Invalid Library LFS policy. Use verify or repair and absolute donor paths.');
  }
  const root = git(project, 'rev-parse', '--show-toplevel').trimEnd();
  const repos = [root];
  if (fs.existsSync(path.join(root, '.gitmodules'))) {
    const modules = git(
      root,
      'submodule',
      'foreach',
      '--quiet',
      '--recursive',
      'printf "%s\\0" "$displaypath"',
    );
    for (const name of modules.split('\0').filter(Boolean)) repos.push(path.join(root, name));
  }
  const failures: string[] = [];
  for (const repo of repos) {
    let missing = pending(repo);
    if (missing.length && policy.mode === 'repair') {
      repair(repo, missing, policy.donors ?? []);
      missing = pending(repo);
    }
    if (missing.length) failures.push(repo + ' (' + missing.length + '): ' + missing[0].name);
  }
  if (failures.length) throw new Error('Unresolved Git LFS pointers in ' + failures.join(', '));
}
