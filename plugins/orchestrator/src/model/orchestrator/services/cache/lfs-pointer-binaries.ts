import fs from 'node:fs';
import path from 'node:path';

const pointerHeader = 'version https://git-lfs.github.com/spec/v1';
const pointerMaxBytes = 200;
const binary = /\.(dll|so|dylib)$/i;

function scan(directory: string, pointers: string[]): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      scan(file, pointers);
      continue;
    }

    if (!entry.isFile() || !binary.test(entry.name)) continue;

    try {
      const { size } = fs.statSync(file);
      if (size === 0 || size > pointerMaxBytes) continue;
      if (fs.readFileSync(file, 'utf8').startsWith(pointerHeader)) pointers.push(file);
    } catch {
      // Skip unreadable files
    }
  }
}

/**
 * Native and managed binaries in a Unity Library that are still Git LFS pointers.
 * Unity treats these folders as finished output, so a restore would keep them broken.
 */
export function findLfsPointerBinaries(library: string): string[] {
  const pointers: string[] = [];
  for (const folder of ['ScriptAssemblies', 'PackageCache']) {
    const target = path.join(library, folder);
    if (fs.existsSync(target)) scan(target, pointers);
  }

  return pointers;
}
