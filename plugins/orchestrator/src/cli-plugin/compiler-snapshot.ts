import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

import {
  type CompilerCaptureOptions,
  type CompilerSelection,
  type AssemblyNode,
  discoverResponses,
  describeAssemblies,
  dependencyOrder,
  selectAssemblies,
} from './compiler-graph';

type Input = { hash: string; size: number; ext: string };
type Snapshot = {
  schema: 3;
  scope?: string;
  origin: string;
  configInputs: Record<string, string>;
  hashes: Record<string, string>;
  assemblies: AssemblyNode[];
  graph: string;
  responses: string[][];
  files: Input[];
  // Source path -> archived object, or null for current checkout sources.
  tree: Record<string, string | null>;
};
const treeRoot = '__GAME_CI_PROJECT__';
const configName = /\.(editorconfig|globalconfig)$/i;
const placeholder = '__GAME_CI_SNAPSHOT__';

function digest(file: string) {
  const hash = createHash('sha256');
  const chunk = Buffer.allocUnsafe(32 * 1024);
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
function graph(root: string, compareSources = true) {
  const hashes: Record<string, string> = Object.create(null);
  const files = ['.gitmodules', 'Packages/manifest.json', 'Packages/packages-lock.json'];
  for (const item of fs.readdirSync(root, { withFileTypes: true })) {
    if (item.isFile() && configName.test(item.name)) files.push(item.name);
    if (item.isSymbolicLink() && (configName.test(item.name) || item.name === '.gitmodules'))
      throw new Error('Unsupported linked compiler input: ' + item.name);
  }
  function walk(dir: string) {
    const stat = fs.lstatSync(path.join(root, dir), { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isDirectory()) throw new Error('Unsupported compiler directory: ' + dir);
    for (const item of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      if (item.name.startsWith('.') && !configName.test(item.name)) continue;
      const file = dir + '/' + item.name;
      if (item.isSymbolicLink()) throw new Error('Unsupported linked compiler input: ' + file);
      if (item.isDirectory()) walk(file);
      else if (
        dir.startsWith('ProjectSettings') ||
        configName.test(item.name) ||
        /\.(cs|asmdef|asmref|rsp|dll|dll\.meta|asmdef\.meta|asmref\.meta)$/i.test(file)
      )
        files.push(file);
    }
  }
  walk('Assets');
  walk('Packages');
  walk('ProjectSettings');
  const hash = createHash('sha256');
  for (const name of files.sort()) {
    const file = path.join(root, name);
    hash.update(name + '\0');
    if (/\.cs$/i.test(name)) {
      if (compareSources) hashes[name] = digest(file);
    } else hash.update(fs.existsSync(file) ? digest(file) : '-');
  }
  return { graph: hash.digest('hex'), hashes };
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
  responses: string[] = [],
  options: CompilerCaptureOptions = {},
) {
  const root = path.resolve(projectPath);
  const store = storePath(root, directory);
  if (options.responseDirectory) {
    if (responses.length) throw new Error('Choose a response directory or explicit responses');
    responses = discoverResponses(root, options.responseDirectory);
  }
  if (!responses?.length) throw new Error('Snapshot capture needs --compileResponse');
  const snapshot: Snapshot = {
    schema: 3,
    scope: options.scope,
    origin: root,
    configInputs: Object.create(null),
    assemblies: [],
    ...graph(root),
    tree: Object.create(null),
    responses: [],
    files: [],
  };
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
        line.includes(placeholder) ||
        line.includes(treeRoot)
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
  const nodes = describeAssemblies(root, sources, key);
  const order = options.responseDirectory ? dependencyOrder(nodes) : sources.map((_, i) => i);
  snapshot.assemblies = order.map((i) => nodes[i]);
  function stageFile(file: string, config = false) {
    const source = path.resolve(root, file);
    if (copied.has(source)) return copied.get(source)!;
    const stat = fs.lstatSync(source);
    const ext =
      config && /^\.(editorconfig|globalconfig)$/i.test(path.basename(source))
        ? path.basename(source)
        : path.extname(source);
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
  function stageScoped(file: string, scoped: boolean, config = false) {
    const source = path.resolve(root, file);
    const rel = path.relative(root, source).replaceAll('\\', '/');
    if (rel.startsWith('../') || path.isAbsolute(rel) || !fs.lstatSync(source).isFile())
      throw new Error('Expected a project-relative compiler input: ' + source);
    const generated = rel.startsWith('Library/');
    const archived = config || generated ? stageFile(source, config) : null;
    if (!scoped) return archived || rel;
    snapshot.tree[rel] = archived;
    return treeRoot + '/' + rel;
  }
  fs.mkdirSync(stage, { recursive: true });
  try {
    const ready = new Set<string>();
    for (const i of order) {
      const lines = sources[i];
      const scoped = lines.some((line) => /^[-/]analyzerconfig:/i.test(line.replaceAll('"', '')));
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
          if (reference[1].toLowerCase() === 'analyzerconfig:')
            return '-analyzerconfig:"' + stageScoped(reference[2], scoped, true) + '"';
          const file = key(root, reference[2]);
          const relative = path
            .relative(root, path.resolve(root, reference[2]))
            .replaceAll('\\', '/');
          if (
            /^(Assets|Packages)\//.test(relative) &&
            !outputs.has(file) &&
            !Object.hasOwn(snapshot.configInputs, relative)
          )
            snapshot.configInputs[relative] = digest(file);
          if (outputs.has(file) && !ready.has(file))
            throw new Error('Supply responses dependency-first');
          return '-' + reference[1] + '"' + (outputs.get(file) || stageFile(reference[2])) + '"';
        }
        if (/\.cs$/i.test(arg) && !/^[-/]\w+:/.test(arg)) {
          hasSource = true;
          return '"' + stageScoped(arg, scoped) + '"';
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
    const final = graph(root);
    if (
      final.graph !== snapshot.graph ||
      JSON.stringify(final.hashes) !== JSON.stringify(snapshot.hashes)
    )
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

export function materializeCompilerSnapshot(
  root: string,
  directory: string,
  scratch: string,
  options: CompilerSelection = {},
) {
  const store = storePath(root, directory);
  const pointer = /^([a-f0-9-]{36}):([a-f0-9]{64})$/.exec(
    fs.readFileSync(path.join(store, 'current'), 'utf8'),
  );
  if (!pointer) throw new Error('Invalid compiler snapshot generation');
  const folder = path.join(store, pointer[1]);
  const manifest = path.join(folder, 'snapshot.json');
  if (digest(manifest) !== pointer[2]) throw new Error('Damaged compiler manifest');
  const snapshot: Snapshot = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  const current = graph(root, !!options.changedOnly || !!options.assemblies);
  if (snapshot.schema !== 3 || !snapshot.responses.length || snapshot.graph !== current.graph) {
    throw new Error(
      'Compiler graph changed or snapshot invalid. Capture from a fresh Unity build.',
    );
  }
  if (snapshot.scope !== options.scope) throw new Error('Compiler snapshot scope mismatch');
  for (const [relative, hash] of Object.entries(snapshot.configInputs)) {
    const input = path.join(root, relative);
    if (!fs.lstatSync(input, { throwIfNoEntry: false })?.isFile() || digest(input) !== hash)
      throw new Error('Compiler project input changed: ' + relative);
  }
  const changed = Object.keys(current.hashes).filter(
    (file) => current.hashes[file] !== snapshot.hashes[file],
  );
  if (
    (options.changedOnly || options.assemblies) &&
    snapshot.assemblies.some((node) =>
      node.sources.some(
        (source) => !source.startsWith('Library/') && !Object.hasOwn(snapshot.hashes, source),
      ),
    )
  )
    throw new Error('Selective replay requires all checkout sources under Assets or Packages');
  const selected = selectAssemblies(snapshot.assemblies, changed, options);
  for (const { hash, size, ext } of snapshot.files) {
    if (!/^[a-f0-9]{64}$/.test(hash) || !/^\.[a-z0-9_-]+$/i.test(ext))
      throw new Error('Invalid compiler input name');
    const file = path.join(folder, hash + ext);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size !== size || digest(file) !== hash)
      throw new Error('Damaged compiler input: ' + file);
  }
  // Roslyn resolves analyzer config sections relative to the config's directory.
  // Recreate that layout only for scoped snapshots, including generated sources.
  const neededSources = new Set(
    snapshot.assemblies
      .filter((node) => selected.includes(node.name))
      .flatMap((node) => node.sources),
  );
  const tree = path.join(scratch, 'project');
  for (const [rel, archived] of Object.entries(snapshot.tree)) {
    const dest = path.resolve(tree, rel);
    if (!dest.startsWith(tree + path.sep)) throw new Error('Invalid compiler tree path');
    const original = path.join(root, rel);
    const source = archived ? archived.replace(placeholder, () => folder) : original;
    if (
      archived &&
      !rel.startsWith('Library/') &&
      (!fs.lstatSync(original, { throwIfNoEntry: false })?.isFile() ||
        digest(original) !== path.basename(source).slice(0, 64))
    )
      throw new Error('Analyzer config changed: ' + rel);
    if (!selected.length || (!neededSources.has(rel) && !archived)) continue;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (archived && configName.test(rel)) {
      // Global analyzer sections use absolute paths. Rebase those paths only,
      // preserving relative section globs and ordinary config values.
      const origin = snapshot.origin.replaceAll('\\', '/') + '/';
      const content = fs
        .readFileSync(source, 'utf8')
        .replace(/^(\s*\[)([^\r\n]+)(\]\s*)$/gm, (line, open, section, close) => {
          const normalized = section.replaceAll('\\', '/');
          return normalized.startsWith(origin)
            ? open + tree.replaceAll('\\', '/') + '/' + normalized.slice(origin.length) + close
            : line;
        });
      fs.writeFileSync(dest, content);
    } else fs.copyFileSync(source, dest, fs.constants.COPYFILE_FICLONE);
  }
  const responses = snapshot.responses
    .filter((_, i) => selected.includes(snapshot.assemblies[i].name))
    .map((args, i) => {
      const response = path.join(scratch, 'snapshot-' + i + '.rsp');
      fs.writeFileSync(
        response,
        args
          .join('\n')
          .replaceAll(placeholder, () => folder)
          .replaceAll(treeRoot, () => tree),
      );
      return response;
    });
  return { responses, selected, changed, generation: pointer[1] };
}
