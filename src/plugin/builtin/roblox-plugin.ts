import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CommandBase } from '../../command/command-base.ts';
import { ProjectOptions } from '../../command-options/project-options.ts';
import type { YargsArguments, YargsInstance } from '../../dependencies.ts';
import type { GameCIPlugin } from '../plugin-interface.ts';

function run(tool: string, args: string[], cwd: string) {
  const result = spawnSync(tool, args, { cwd, stdio: 'inherit' });
  if (result.error) throw new Error(`Could not run ${tool}: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`${tool} failed (${result.status ?? result.signal})`);
}

function id(value: unknown, option: string): string {
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) {
    throw new Error(`Supply a numeric --${option}.`);
  }
  return value;
}

async function cloud(path: string, body?: string | Uint8Array, contentType = 'application/json') {
  const key = process.env.ROBLOX_API_KEY?.trim();
  if (!key) throw new Error('Set ROBLOX_API_KEY to an Open Cloud API key.');
  const response = await fetch(`https://apis.roblox.com/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'x-api-key': key, 'content-type': contentType },
    body: body as BodyInit | undefined,
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`Roblox Open Cloud returned HTTP ${response.status} for ${path}`);
  return response.json();
}

class RobloxCommand extends CommandBase {
  constructor(private readonly operation: string) {
    super(operation);
  }

  async configureOptions(yargs: YargsInstance) {
    if (this.operation !== 'deploy') await ProjectOptions.configure(yargs);
    if (this.operation === 'build') {
      yargs.option('output-path', {
        describe: 'Path of the place file to build',
        type: 'string',
        default: 'build/place.rbxl',
      });
    }
    if (this.operation === 'test' || this.operation === 'deploy') {
      yargs.option('universe-id', { type: 'string', demandOption: true });
      yargs.option('place-id', { type: 'string', demandOption: true });
    }
    if (this.operation === 'test') {
      yargs.option('place-version', { type: 'string' });
      yargs.option('script-file', { type: 'string', demandOption: true });
      yargs.option('report-path', { type: 'string', default: 'build/roblox-tests.json' });
      yargs.option('junit-path', { type: 'string' });
    }
    if (this.operation === 'deploy') yargs.option('publish-result', { type: 'string' });
  }

  async execute(options: YargsArguments): Promise<boolean> {
    const project = resolve(String(options.projectPath || '.'));
    if (this.operation === 'build' || this.operation === 'validate') {
      const cwd = statSync(project).isDirectory() ? project : dirname(project);
      if (this.operation === 'validate') {
        run('stylua', ['--check', '.'], cwd);
        run('selene', ['.'], cwd);
      } else {
        const output = resolve(String(options.outputPath || 'build/place.rbxl'));
        mkdirSync(dirname(output), { recursive: true });
        run('rojo', ['build', project, '-o', output], cwd);
      }
      return true;
    }

    const universe = id(options.universeId, 'universe-id');
    const place = id(options.placeId, 'place-id');
    const target = `universes/${universe}/places/${place}`;
    if (this.operation === 'deploy') {
      const artifact = String(options.buildPath || '');
      if (!/\.rbxlx?$/i.test(artifact)) throw new Error('Supply a .rbxl or .rbxlx place artifact.');
      const result = await cloud(
        `universes/v1/${target}/versions?versionType=Published`,
        readFileSync(artifact),
        artifact.toLowerCase().endsWith('.rbxlx') ? 'application/xml' : 'application/octet-stream',
      );
      if (options.publishResult) {
        const output = resolve(String(options.publishResult));
        mkdirSync(dirname(output), { recursive: true });
        writeFileSync(output, JSON.stringify(result, null, 2));
      }
      console.log(JSON.stringify(result));
      return true;
    }

    const version = options.placeVersion ? `/versions/${id(options.placeVersion, 'place-version')}` : '';
    const script = readFileSync(resolve(String(options.scriptFile)), 'utf8');
    let task = await cloud(`cloud/v2/${target}${version}/luau-execution-session-tasks`, JSON.stringify({ script }));
    const taskPath = task.path;
    if (typeof taskPath !== 'string' || !taskPath.startsWith(`${target}/`) ||
        !/^universes\/\d+\/places\/\d+\/versions\/\d+\/luau-execution-sessions\/[\w-]+\/tasks\/[\w-]+$/.test(taskPath)) {
      throw new Error('Roblox returned an invalid task path.');
    }
    const deadline = Date.now() + 360_000;
    while (task.state === 'PROCESSING') {
      if (Date.now() >= deadline) throw new Error('Timed out waiting for the Roblox test task.');
      await delay(3000);
      task = await cloud(`cloud/v2/${taskPath}`);
    }
    const logs = await cloud(`cloud/v2/${taskPath}/logs`);
    const report = resolve(String(options.reportPath));
    mkdirSync(dirname(report), { recursive: true });
    writeFileSync(report, JSON.stringify({ task, logs }, null, 2));
    if (options.junitPath) {
      const junit = resolve(String(options.junitPath));
      const failed = task.state !== 'COMPLETE';
      mkdirSync(dirname(junit), { recursive: true });
      writeFileSync(junit, [
        '<?xml version="1.0" encoding="UTF-8"?>',
        `<testsuite name="Roblox Open Cloud" tests="1" failures="${Number(failed)}">`,
        '<testcase classname="Roblox" name="Luau execution task">',
        failed ? '<failure message="Luau execution failed. See the JSON task report." />' : '',
        '</testcase></testsuite>',
      ].join('\n'));
    }
    console.log(`Roblox test task: ${task.state}. Report: ${report}`);
    return task.state === 'COMPLETE';
  }
}

export const robloxPlugin: GameCIPlugin = {
  name: 'roblox',
  engineDetectors: [{
    name: 'roblox',
    detect(projectPath) {
      const config = projectPath.endsWith('.project.json') ? projectPath : resolve(projectPath, 'default.project.json');
      if (!existsSync(config)) return null;
      try {
        const project = JSON.parse(readFileSync(config, 'utf8'));
        return typeof project.name === 'string' && project.tree && typeof project.tree === 'object'
          ? { engine: 'roblox', engineVersion: '' }
          : null;
      } catch {
        return null;
      }
    },
  }],
  commands: [
    { engine: 'roblox', createCommand: (command) => ['build', 'validate', 'test'].includes(command) ? new RobloxCommand(command) : null },
    { engine: '*', createCommand: (command, [target]) => command === 'deploy' && target === 'roblox' ? new RobloxCommand(command) : null },
  ],
};
