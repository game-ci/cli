import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

type Input = { hash: string; size: number; ext: string };
type Snapshot = { schema: 1; graph: string; responses: string[][]; files: Input[] };
const placeholder = '__GAME_CI_SNAPSHOT__';

function digest(file: string) {
  const hash = createHash('sha256');
  const chunk = Buffer.allocUnsafe(256 * 1024);
  const fd = fs.openSync(file, 'r');
  try {
    for (;;) {
      const length = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (!length) break;
      hash.update(chunk.subarray(0, length));
    }
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

// Source edits are expected. A different set of sources or assembly boundaries
// requires Unity to regenerate the graph before this evidence is reusable.
function graph(root: string) {
  const files = [
    'ProjectSettings/ProjectVersion.txt',
    'Packages/manifest.json',
    'Packages/packages-lock.json',
  ];
  function walk(dir: string) {
    if (!fs.existsSync(path.join(root, dir))) return;
    for (const item of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      if (item.name.startsWith('.')) continue;
      const file = dir + '/' + item.name;
      if (item.isSymbolicLink()) throw new Error('Unsupported linked compiler input: ' + file);
      if (item.isDirectory()) walk(file);
      else if (/\.(cs|asmdef|asmref|rsp|dll|dll\.meta|asmdef\.meta|asmref\.meta)$/i.test(file))
        files.push(file);
    }
  }
  walk('Assets');
  walk('Packages');
  const hash = createHash('sha256');
  for (const name of files.sort()) {
    const file = path.join(root, name);
    hash.update(name + '\0');
    if (!name.endsWith('.cs')) hash.update(fs.existsSync(file) ? digest(file) : '-');
  }
  return hash.digest('hex');
}

function storePath(root: string, store: string) {
  const relative = path.relative(root, store);
  if (
    !path.isAbsolute(store) ||
    (!path.isAbsolute(relative) && !relative.startsWith('..' + path.sep))
  ) {
    throw new Error('Use an absolute trusted compiler snapshot path outside the project');
  }
  return path.resolve(store);
}

function key(root: string, file: string) {
  const absolute = path.resolve(root, file);
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

/** Call only after a successful, trusted Unity compilation. */
export function captureUnityCompilerSnapshot(
  projectPath: string,
  directory: string,
  responses: string[],
) {
  const root = path.resolve(projectPath);
  const store = storePath(root, directory);
  if (!responses?.length) throw new Error('Snapshot capture needs --compileResponse');
  const snapshot: Snapshot = { schema: 1, graph: graph(root), responses: [], files: [] };
  const id = randomUUID();
  const stage = path.join(store, '.stage-' + id);
  const index = path.join(store, '.current-' + id);
  const outputs = new Map<string, string>();
  const copied = new Map<string, string>();
  let totalBytes = 0;
  const names = new Set<string>();
  const sources = responses.map((file) => {
    const responseFile = path.resolve(root, file);
    if (!fs.lstatSync(responseFile).isFile()) throw new Error('Invalid response file');
    const lines = fs
      .readFileSync(responseFile, 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'));
    for (const line of lines) {
      if (
        !/^(?:[^"\s]|"[^"]*")+$/.test(line) ||
        line.replaceAll('"', '').startsWith('@') ||
        line.includes(placeholder)
      ) {
        throw new Error('Unsafe response line in ' + file);
      }
      const output = /^[-/](out|refout):(.+)$/i.exec(line.replaceAll('"', ''));
      if (!output) continue;
      const filePath = path.resolve(root, output[2]);
      const name = path.basename(filePath);
      if (
        !/\.dll$/i.test(name) ||
        names.has(name.toLowerCase()) ||
        !fs.lstatSync(filePath).isFile() ||
        !fs.statSync(filePath).size
      ) {
        throw new Error('Invalid completed assembly output: ' + filePath);
      }
      names.add(name.toLowerCase());
      outputs.set(key(root, filePath), name);
    }
    return lines;
  });
  function stageFile(file: string) {
    const source = path.resolve(root, file);
    if (copied.has(source)) return copied.get(source)!;
    const stat = fs.lstatSync(source);
    const ext = path.extname(source);
    if (!stat.isFile() || !/^\.[a-z0-9_-]+$/i.test(ext))
      throw new Error('Invalid compiler input: ' + source);
    totalBytes += stat.size;
    if (totalBytes > 1024 ** 3) throw new Error('Compiler snapshot inputs exceed 1 GiB');
    const temp = path.join(stage, randomUUID());
    fs.copyFileSync(source, temp);
    const hash = digest(temp);
    const name = hash + ext;
    if (fs.existsSync(path.join(stage, name))) fs.unlinkSync(temp);
    else {
      fs.renameSync(temp, path.join(stage, name));
      snapshot.files.push({ hash, size: stat.size, ext });
    }
    const result = placeholder + '/' + name;
    copied.set(source, result);
    return result;
  }
  fs.mkdirSync(stage, { recursive: true });
  try {
    const ready = new Set<string>();
    for (const lines of sources) {
      let hasSource = false;
      let hasOut = false;
      const produced: string[] = [];
      const args = lines.map((line) => {
        const arg = line.replaceAll('"', '');
        const output = /^[-/](out|refout):(.+)$/i.exec(arg);
        if (output) {
          if (output[1].toLowerCase() === 'out') hasOut = true;
          const file = key(root, output[2]);
          produced.push(file);
          return '-' + output[1] + ':"' + outputs.get(file) + '"';
        }
        const reference =
          /^[-/]((?:r|reference):(?:[^=]*=)?|(?:analyzer|additionalfile|analyzerconfig|ruleset):)(.+)$/i.exec(
            arg,
          );
        if (reference) {
          const file = key(root, reference[2]);
          if (outputs.has(file) && !ready.has(file))
            throw new Error('Supply responses dependency-first');
          return '-' + reference[1] + '"' + (outputs.get(file) || stageFile(reference[2])) + '"';
        }
        if (/\.cs$/i.test(arg) && !/^[-/]\w+:/.test(arg)) {
          const src = path.resolve(root, arg);
          const rel = path.relative(root, src).replaceAll('\\', '/');
          if (!fs.lstatSync(src).isFile()) throw new Error('Invalid compiler source: ' + src);
          hasSource = true;
          if (rel.startsWith('Library/')) return '"' + stageFile(src) + '"';
          if (rel.startsWith('../') || path.isAbsolute(rel))
            throw new Error('Source outside project: ' + src);
          return '"' + rel + '"';
        }
        if (
          /^[-/](lib|link|resource|linkresource|embed|recurse|keyfile|appconfig|win32res|win32icon|win32manifest|addmodule):/i.test(
            arg,
          )
        ) {
          throw new Error('Unsupported path option in compiler snapshot: ' + arg);
        }
        return line;
      });
      if (!hasSource || !hasOut) throw new Error('Incomplete compiler response');
      snapshot.responses.push(args);
      for (const file of produced) ready.add(file);
    }
    if (graph(root) !== snapshot.graph)
      throw new Error('Project changed while capturing compiler snapshot');
    fs.writeFileSync(path.join(stage, 'snapshot.json'), JSON.stringify(snapshot));
    fs.renameSync(stage, path.join(store, id));
    // Publish the checksum and generation together. A process killed before
    // the atomic pointer swap leaves the prior complete snapshot active.
    fs.writeFileSync(index, id + ':' + digest(path.join(store, id, 'snapshot.json')));
    fs.renameSync(index, path.join(store, 'current'));
    return id;
  } finally {
    fs.rmSync(stage, { force: true, recursive: true });
    fs.rmSync(index, { force: true });
  }
}

export function materializeCompilerSnapshot(root: string, directory: string, scratch: string) {
  const store = storePath(root, directory);
  const pointer = /^([a-f0-9-]{36}):([a-f0-9]{64})$/.exec(
    fs.readFileSync(path.join(store, 'current'), 'utf8'),
  );
  if (!pointer) throw new Error('Invalid compiler snapshot generation');
  const folder = path.join(store, pointer[1]);
  const manifest = path.join(folder, 'snapshot.json');
  if (digest(manifest) !== pointer[2]) throw new Error('Damaged compiler manifest');
  const snapshot: Snapshot = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  if (snapshot.schema !== 1 || !snapshot.responses.length || snapshot.graph !== graph(root)) {
    throw new Error(
      'Compiler graph changed or snapshot invalid. Capture from a fresh Unity build.',
    );
  }
  for (const { hash, size, ext } of snapshot.files) {
    if (!/^[a-f0-9]{64}$/.test(hash) || !/^\.[a-z0-9_-]+$/i.test(ext))
      throw new Error('Invalid compiler input name');
    const file = path.join(folder, hash + ext);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size !== size || digest(file) !== hash)
      throw new Error('Damaged compiler input: ' + file);
  }
  return snapshot.responses.map((args, i) => {
    const response = path.join(scratch, 'snapshot-' + i + '.rsp');
    fs.writeFileSync(
      response,
      args.join('\n').replaceAll(placeholder, () => folder),
    );
    return response;
  });
}
