import { materializeCompilerSnapshot } from './compiler-snapshot';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { CompilerSelection } from './compiler-graph';

export interface CompilerReport {
  status: 'PASS' | 'UNCHANGED' | 'FAIL' | 'SKIP';
  reason: string;
  generation?: string;
  changedSources: string[];
  assemblies: string[];
  completed: string[];
  diagnostics: string[];
  elapsedMs: number;
}

export interface CompilerHooks {
  onAssembly?: (name: string) => void;
  onDiagnostic?: (line: string) => void;
}

export interface CompilerCheck extends CompilerSelection {
  timeoutSeconds?: number;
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
  let assemblyName = '';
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
      if (option.toLowerCase() === 'out') assemblyName = name.slice(0, -4);
    } else if (!/^[-/](doc|pdb|errorlog|generatedfilesout|touchedfiles):/i.test(value)) {
      lines.push(arg);
      if (/\.cs$/i.test(value) && !/^[-/]\w+:/.test(value)) hasSource = true;
    }
  }
  if (!hasSource || !assemblyName) throw new Error(`No source or DLL output in ${file}`);
  return { file, lines, outputs, assemblyName };
}

function invoke(
  root: string,
  compiler: string,
  response: string,
  timeout: number,
  report: CompilerReport,
  hooks: CompilerHooks,
): Promise<boolean> {
  const managed = /\.dll$/i.test(compiler);
  return new Promise((resolve, reject) => {
    const args = [...(managed ? [compiler] : []), '-noconfig', '@' + response];
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) =>
        /^(path|systemroot|windir|temp|tmp|tmpdir|home|userprofile|lang|lc_all|dotnet_root|dotnet_root_x64)$/i.test(
          name,
        ),
      ),
    );
    const child = spawn(managed ? 'dotnet' : compiler, args, {
      cwd: root,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let timedOut = false;
    const timer = timeout
      ? setTimeout(() => {
          timedOut = true;
          child.kill('SIGKILL');
        }, timeout)
      : undefined;
    let hookFailure: unknown;
    for (const output of [child.stdout, child.stderr]) {
      let buffer = '';
      function emit(line: string) {
        if (!line) return;
        if (report.diagnostics.length < 100) report.diagnostics.push(line.slice(0, 2048));
        try {
          if (hooks.onDiagnostic) hooks.onDiagnostic(line);
          else console.log(line);
        } catch (error) {
          hookFailure = error;
          child.kill('SIGKILL');
        }
      }
      output.setEncoding('utf8');
      output.on('data', (chunk: string) => {
        const lines = (buffer + chunk).split(/\r?\n/);
        buffer = lines.pop() || '';
        if (buffer.length > 8192) {
          lines.push(buffer);
          buffer = '';
        }
        for (const line of lines) emit(line);
      });
      output.on('end', () => emit(buffer));
    }
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (hookFailure) reject(hookFailure);
      else if (timedOut) reject(new Error('Compiler time budget exceeded'));
      else if (code === null) reject(new Error('Compiler interrupted'));
      else resolve(code === 0);
    });
  });
}

/** Replay trusted compiler inputs locally without opening Unity or publishing a build. */
async function execute(
  check: CompilerCheck,
  report: CompilerReport,
  hooks: CompilerHooks,
): Promise<boolean> {
  const limited = check.changedOnly || check.assemblies;
  if (check.maxSources !== undefined && !limited)
    throw new Error('Source budget requires selective replay');
  if (!check.snapshot && (limited || check.scope !== undefined))
    throw new Error('Scoped or selective replay requires a compiler snapshot');
  for (const value of [check.maxAssemblies, check.maxSources, check.timeoutSeconds]) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483))
      throw new Error('Compiler budgets must be positive integers within timer limits');
  }
  const timeout = check.timeoutSeconds ?? (limited ? 120 : 0);
  const deadline = Date.now() + timeout * 1000;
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
    const snapshot = check.snapshot
      ? materializeCompilerSnapshot(root, check.snapshot, scratch, check)
      : undefined;
    const responses = snapshot?.responses ?? check.responses!;
    report.generation = snapshot?.generation;
    report.changedSources = snapshot?.changed ?? [];
    const assemblies = responses.map((file) => readAssembly(root, file, scratch));
    report.assemblies = assemblies.map((assembly) => assembly.assemblyName);
    if (check.maxAssemblies !== undefined && assemblies.length > check.maxAssemblies)
      throw new Error('Assembly budget exceeded');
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
    for (const [index, { file, lines, outputs, assemblyName }] of assemblies.entries()) {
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
      hooks.onAssembly?.(assemblyName);
      const remaining = timeout ? deadline - Date.now() : 0;
      if (timeout && remaining <= 0) throw new Error('Compiler time budget exceeded');
      if (!(await invoke(root, compiler, response, remaining, report, hooks))) {
        report.reason = 'Compiler failed for ' + assemblyName;
        return false;
      }
      for (const [key, local] of outputs) {
        if (!existsSync(local))
          throw new Error(`Compiler produced no ${path.basename(local)} for ${file}`);
        ready.add(key);
      }
      report.completed.push(assemblyName);
    }
    return true;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function newReport(): CompilerReport {
  return {
    status: 'SKIP',
    reason: '',
    changedSources: [],
    assemblies: [],
    completed: [],
    diagnostics: [],
    elapsedMs: 0,
  };
}

/** Compatibility entry point retains throwing validation failures. */
export async function checkUnityAssemblies(check: CompilerCheck): Promise<boolean> {
  return execute(check, newReport(), {});
}

/** An unavailable check is explicit so the caller can schedule its own fallback. */
export async function runUnityCompileCheck(
  check: CompilerCheck,
  hooks: CompilerHooks = {},
): Promise<CompilerReport> {
  const start = Date.now();
  const report = newReport();
  try {
    const success = await execute(check, report, hooks);
    report.status = !success ? 'FAIL' : report.assemblies.length ? 'PASS' : 'UNCHANGED';
    if (success)
      report.reason = report.assemblies.length
        ? 'Compiled selected assemblies'
        : 'No changed sources';
  } catch (error) {
    report.reason = error instanceof Error ? error.message : String(error);
  }
  report.elapsedMs = Date.now() - start;
  return report;
}
