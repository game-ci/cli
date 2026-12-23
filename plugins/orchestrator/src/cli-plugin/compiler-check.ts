import { materializeCompilerSnapshot } from './compiler-snapshot';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export interface CompilerCheck {
  projectPath: string;
  compilerPath: string;
  responses?: string[];
  snapshot?: string;
}

function resolveKey(root: string, file: string): string {
  const key = path.resolve(root, file.replaceAll('"', ''));
  return process.platform === 'win32' ? key.toLowerCase() : key;
}

// Unity Bee writes one argument per line. Accepting arbitrary command lines or
// nested response files could let a second /out overwrite the warm cache.
function readAssembly(root: string, file: string, scratch: string) {
  const args = readFileSync(path.resolve(root, file), 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
  const outputs = new Map<string, string>();
  let hasSource = false;
  let hasOutput = false;
  const lines: string[] = [];
  for (const arg of args) {
    if (!/^(?:[^"\s]|"[^"]*")+$/.test(arg) || arg.startsWith('@') || arg.startsWith('"@')) {
      throw new Error(
        `Expected one compiler argument per line without nested responses in ${file}`,
      );
    }
    const value = arg.replaceAll('"', '');
    const output = /^[-/](out|refout):(.+)$/i.exec(value);
    if (output) {
      const [, option, destination] = output;
      const name = path.basename(destination);
      if (!/\.dll$/i.test(name)) throw new Error(`Expected a DLL output in ${file}`);
      const local = path.join(scratch, name);
      outputs.set(resolveKey(root, destination), local);
      lines.push(`-${option}:"${local}"`);
      if (option.toLowerCase() === 'out') hasOutput = true;
    } else if (!/^[-/](doc|pdb|errorlog|generatedfilesout|touchedfiles):/i.test(value)) {
      lines.push(arg);
      if (/\.cs$/i.test(value) && !/^[-/]\w+:/.test(value)) hasSource = true;
    }
  }
  if (!hasSource || !hasOutput) throw new Error(`No source or DLL output in ${file}`);
  return { file, lines, outputs };
}

function invoke(root: string, compiler: string, response: string): Promise<boolean> {
  const managed = /\.dll$/i.test(compiler);
  return new Promise((resolve, reject) => {
    const args = [...(managed ? [compiler] : []), '-noconfig', '@' + response];
    const child = spawn(managed ? 'dotnet' : compiler, args, { cwd: root, stdio: 'inherit' });
    child.once('error', reject);
    child.once('close', (code) => resolve(code === 0));
  });
}

/** Replay trusted compiler inputs locally without opening Unity or publishing a build. */
export async function checkUnityAssemblies(check: CompilerCheck): Promise<boolean> {
  if (!check.compilerPath || (!check.snapshot && !check.responses?.length)) {
    throw new Error(
      '--compileOnly requires --compilerPath and --compileResponse or --compilerSnapshot',
    );
  }
  const root = path.resolve(check.projectPath);
  const compiler = path.resolve(root, check.compilerPath);
  const scratch = mkdtempSync(path.join(tmpdir(), 'game-ci-compile-'));
  try {
    if (check.snapshot && check.responses?.length)
      throw new Error('Specify responses or a compiler snapshot, not both');
    const responses = check.snapshot
      ? materializeCompilerSnapshot(root, check.snapshot, scratch)
      : check.responses!;
    const assemblies = responses.map((file) => readAssembly(root, file, scratch));
    const producers = new Map<string, string>();
    const names = new Set<string>();
    for (const { outputs } of assemblies) {
      for (const [key, destination] of outputs) {
        const name = resolveKey(root, destination);
        if (names.has(name)) throw new Error(`Duplicate compiler output: ${destination}`);
        producers.set(key, destination);
        names.add(name);
      }
    }

    // Rewire references to earlier outputs. Never check against stale metadata
    // when a dependency is being recompiled in the same invocation.
    const ready = new Set<string>();
    for (const [index, { file, lines, outputs }] of assemblies.entries()) {
      const args = lines.map((line) => {
        const reference = /^[-/](?:r|reference):([^=]*=)?(.+)$/i.exec(line.replaceAll('"', ''));
        if (!reference) return line;
        const key = resolveKey(root, reference[2]);
        const local = producers.get(key);
        if (!local) return line;
        if (!ready.has(key)) throw new Error(`Order responses dependency-first before ${file}`);
        return `-r:${reference[1] || ''}"${local}"`;
      });
      const response = path.join(scratch, index + '.rsp');
      writeFileSync(response, args.join('\n') + '\n');
      if (!(await invoke(root, compiler, response))) return false;
      for (const [key, local] of outputs) {
        if (!existsSync(local))
          throw new Error(`Compiler produced no ${path.basename(local)} for ${file}`);
        ready.add(key);
      }
    }
    return true;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
