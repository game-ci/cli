import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface DllStamp {
  path: string;
  sha256: string;
  size: number;
  mtimeMs: number;
}

// Only Git can select a file to touch. A cache entry supplies comparison data,
// never an absolute path, glob, or path to open.
export function syncDllTimestamps(project: string, prior?: DllStamp[]): DllStamp[] {
  const start = Date.now();
  const old = new Map(
    (Array.isArray(prior) ? prior : []).filter((row) => row?.path).map((row) => [row.path, row]),
  );
  const result: DllStamp[] = [];
  const buffer = Buffer.allocUnsafe(256 * 1024);
  const canonical = fs.realpathSync(project);
  let restored = 0,
    skipped = 0;
  const entries = execFileSync(
    'git',
    ['ls-files', '-z', '--stage', '--', ':(icase)Assets/*.dll', ':(icase)Packages/*.dll'],
    {
      cwd: project,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024,
      timeout: 30000,
    },
  );
  for (const entry of entries.split('\0')) {
    const name = /^100(?:644|755) [0-9a-f]+ 0\t((?:Assets|Packages)\/[^:\\]+\.dll)$/i.exec(
      entry,
    )?.[1];
    if (!name || name.includes('\ufffd') || name.split('/').some((p) => p === '..' || p === '.'))
      continue;
    try {
      const file = path.join(project, name);
      const stat = fs.lstatSync(file);
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.size < 512 ||
        fs.realpathSync(file) !== path.join(canonical, name)
      ) {
        skipped++;
        continue;
      }
      const previous = old.get(name);
      const canRestore =
        previous &&
        previous.size === stat.size &&
        Number.isFinite(previous.mtimeMs) &&
        previous.mtimeMs > 0 &&
        previous.mtimeMs < stat.mtimeMs;
      const fd = fs.openSync(file, canRestore ? 'r+' : 'r');
      try {
        const hash = createHash('sha256');
        let count: number;
        let total = 0;
        while ((count = fs.readSync(fd, buffer, 0, buffer.length, null))) {
          if (
            total === 0 &&
            buffer
              .toString('ascii', 0, Math.min(count, 64))
              .startsWith('version https://git-lfs.github.com/spec/v1')
          )
            break;
          hash.update(buffer.subarray(0, count));
          total += count;
        }
        if (total !== stat.size) {
          skipped++;
          continue;
        }
        const sha256 = hash.digest('hex');
        const after = fs.fstatSync(fd);
        if (
          after.ino !== stat.ino ||
          after.dev !== stat.dev ||
          after.size !== stat.size ||
          after.mtimeMs !== stat.mtimeMs ||
          after.nlink !== 1
        ) {
          skipped++;
          continue;
        }
        let mtimeMs = stat.mtimeMs;
        if (canRestore && previous.sha256 === sha256) {
          fs.futimesSync(fd, stat.atimeMs / 1000, previous.mtimeMs / 1000);
          mtimeMs = fs.fstatSync(fd).mtimeMs;
          restored++;
        }
        result.push({ path: name, sha256, size: stat.size, mtimeMs });
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      skipped++;
    }
  }
  console.info(
    '[LibraryCache] trackedDlls=' +
      result.length +
      ' timestampsRestored=' +
      restored +
      ' skipped=' +
      skipped +
      ' elapsedMs=' +
      (Date.now() - start),
  );
  return result;
}
