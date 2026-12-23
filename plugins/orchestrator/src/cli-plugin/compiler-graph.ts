import fs from 'node:fs';
import path from 'node:path';

export interface CompilerCaptureOptions {
  scope?: string;
  responseDirectory?: string;
}

export interface CompilerSelection {
  scope?: string;
  changedOnly?: boolean;
  assemblies?: string[];
  maxAssemblies?: number;
  maxSources?: number;
}

export interface AssemblyNode {
  name: string;
  sources: string[];
  dependencies: string[];
}

export function discoverResponses(root: string, directory: string) {
  const folder = path.resolve(root, directory);
  const rel = path.relative(root, folder);
  if (
    !rel ||
    path.isAbsolute(rel) ||
    rel.startsWith('..') ||
    path.relative(fs.realpathSync(root), fs.realpathSync(folder)) !== rel
  )
    throw new Error('Choose one project-relative trusted Bee target directory');
  const files = fs
    .readdirSync(folder, { withFileTypes: true })
    .filter((item) => item.name.endsWith('.rsp') && item.isFile())
    .map((item) => path.join(folder, item.name))
    .sort();
  // Bee may write supplementary responses with no assembly output.
  return files.filter((file) => /^[-/]out:/im.test(fs.readFileSync(file, 'utf8').trim()));
}

export function describeAssemblies(
  root: string,
  responses: string[][],
  key: (root: string, file: string) => string,
) {
  const outputs = new Map<string, string>();
  const assemblies = responses.map((lines) => {
    const args = lines.map((line) => line.replaceAll('"', ''));
    const out = args.filter((arg) => /^[-/]out:/i.test(arg));
    if (out.length !== 1) throw new Error('Expected a single assembly output');
    const name = path.basename(out[0].slice(5)).slice(0, -4);
    for (const arg of args) {
      const output = /^[-/](?:out|refout):(.+)$/i.exec(arg);
      if (output) outputs.set(key(root, output[1]), name);
    }
    const sources = args
      .filter((arg) => /\.cs$/i.test(arg) && !/^[-/]\w+:/.test(arg))
      .map((arg) => path.relative(root, path.resolve(root, arg)).replaceAll('\\', '/'));
    return { name, sources, args };
  });
  return assemblies.map(({ name, sources, args }) => {
    const dependencies = new Set<string>();
    for (const arg of args) {
      const reference = /^[-/](?:r|reference):(?:[^=]*=)?(.+)$/i.exec(arg);
      const producer = reference && outputs.get(key(root, reference[1]));
      if (producer) dependencies.add(producer);
    }
    return { name, sources, dependencies: [...dependencies] };
  });
}

export function dependencyOrder(nodes: AssemblyNode[]) {
  const pending = new Map(nodes.map((node, i) => [node.name, i]));
  const order: number[] = [];
  while (pending.size) {
    const count = pending.size;
    for (const [name, i] of pending) {
      if (nodes[i].dependencies.some((dep) => pending.has(dep))) continue;
      order.push(i);
      pending.delete(name);
    }
    if (pending.size === count) throw new Error('Circular compiler assembly dependencies');
  }
  return order;
}

export function selectAssemblies(
  nodes: AssemblyNode[],
  changed: string[],
  options: CompilerSelection,
) {
  if (!options.changedOnly && !options.assemblies) return nodes.map((node) => node.name);
  const selected = new Set(options.assemblies);
  if (options.assemblies && !selected.size) throw new Error('Empty assembly selection');
  for (const name of selected)
    if (!nodes.some((node) => node.name === name)) throw new Error('Unknown assembly: ' + name);
  if (changed.length > (options.maxSources ?? 32))
    throw new Error('Changed source budget exceeded');
  for (const file of changed) {
    const owners = nodes.filter((node) => node.sources.includes(file));
    if (!owners.length) throw new Error('Changed source outside captured graph: ' + file);
    if (options.changedOnly) for (const owner of owners) selected.add(owner.name);
  }
  // Dependency-first graph. First include affected consumers, then rebuild
  // every required reference without pulling in unrelated sibling consumers.
  for (const node of nodes)
    if (node.dependencies.some((dep) => selected.has(dep))) selected.add(node.name);
  for (const node of [...nodes].reverse())
    if (selected.has(node.name)) for (const dep of node.dependencies) selected.add(dep);
  if (selected.size > (options.maxAssemblies ?? 8)) throw new Error('Assembly budget exceeded');
  return nodes.map((node) => node.name).filter((name) => selected.has(name));
}
