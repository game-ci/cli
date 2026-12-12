import { describe, expect, it } from 'bun:test';
import { type Area, ImportBoundaries, type SourceFile } from './import-boundaries';

const cli: Area = { kind: 'app', root: 'src', packageName: '@game-ci/cli', exports: ['.'] };
const orchestrator: Area = {
  kind: 'plugin',
  root: 'plugins/orchestrator',
  packageName: '@game-ci/orchestrator',
  exports: ['.', './cli-plugin'],
};
const steam: Area = { kind: 'plugin', root: 'plugins/steam-deploy', packageName: '@game-ci/steam-deploy', exports: ['.'] };
const contracts: Area = {
  kind: 'package',
  root: 'packages/contracts',
  packageName: '@game-ci/contracts',
  exports: ['.', './host/*'],
};
const areas = [cli, orchestrator, steam, contracts];

const file = (path: string, text: string): SourceFile => ({ path, text });

const messages = (files: SourceFile[]) => ImportBoundaries.check(areas, files).violations.map((v) => v.message);

describe('ImportBoundaries.check', () => {
  it('accepts relative imports that stay inside their own area', () => {
    const result = ImportBoundaries.check(areas, [
      file('src/command/a.ts', "import { b } from '../model/b.ts';"),
      file('plugins/orchestrator/src/model/x.ts', "import y from '../../src/y';"),
    ]);

    expect(result.violations).toEqual([]);
    expect(result.importsChecked).toBe(2);
  });

  it('rejects an app reaching into plugin internals by relative path', () => {
    const result = ImportBoundaries.check(areas, [
      file(
        'src/command/orchestrate/cmd.ts',
        "import { a } from './a.ts';\nimport { Orchestrator } from '../../../plugins/orchestrator/src/model/index.ts';",
      ),
    ]);

    expect(result.violations).toEqual([
      {
        file: 'src/command/orchestrate/cmd.ts',
        line: 2,
        specifier: '../../../plugins/orchestrator/src/model/index.ts',
        message:
          "src/command/orchestrate/cmd.ts:2 imports '../../../plugins/orchestrator/src/model/index.ts', which leaves src for plugins/orchestrator; import @game-ci/orchestrator by a public export instead.",
      },
    ]);
  });

  it('rejects a plugin reaching into the app by relative path', () => {
    expect(messages([file('plugins/steam-deploy/src/index.ts', "import { log } from '../../../src/core/logger';")])).toEqual([
      "plugins/steam-deploy/src/index.ts:1 imports '../../../src/core/logger', which leaves plugins/steam-deploy for src; a plugin must not depend on an app.",
    ]);
  });

  it('rejects a relative import that leaves every area', () => {
    expect(messages([file('plugins/steam-deploy/src/index.ts', "import pkg from '../../../package.json';")])).toEqual([
      "plugins/steam-deploy/src/index.ts:1 imports '../../../package.json', which leaves plugins/steam-deploy for package.json, outside every area.",
    ]);
  });

  it('sees type-only, re-exported, dynamic and required imports', () => {
    const text = [
      "import type { A } from '../../plugins/steam-deploy/src/a';",
      "export { B } from '../../plugins/steam-deploy/src/b';",
      "const c = await import('../../plugins/steam-deploy/src/c');",
      "const d = require('../../plugins/steam-deploy/src/d');",
    ].join('\n');

    expect(ImportBoundaries.check(areas, [file('src/x/y.ts', text)]).violations.map((v) => v.line)).toEqual([1, 2, 3, 4]);
  });

  it('ignores import-like text in comments and strings', () => {
    const text = [
      "// from '../../plugins/orchestrator/src/cli-plugin/index.ts'",
      "const s = \"import x from '../../plugins/orchestrator/src/x'\";",
    ].join('\n');

    expect(ImportBoundaries.check(areas, [file('src/x/y.ts', text)]).importsChecked).toBe(0);
  });

  it('accepts an app importing a plugin through its public exports', () => {
    expect(
      messages([
        file('src/cli.ts', "await import('@game-ci/orchestrator/cli-plugin');\nimport { Orchestrator } from '@game-ci/orchestrator';"),
      ]),
    ).toEqual([]);
  });

  it('rejects a package-name import of a subpath the package does not export', () => {
    expect(messages([file('src/cli.ts', "import { x } from '@game-ci/orchestrator/src/model/index.ts';")])).toEqual([
      "src/cli.ts:1 imports '@game-ci/orchestrator/src/model/index.ts', but @game-ci/orchestrator exports only '.', './cli-plugin'.",
    ]);
  });

  it('matches wildcard export patterns', () => {
    expect(messages([file('src/cli.ts', "import { x } from '@game-ci/contracts/host/plugin';")])).toEqual([]);
  });

  it('rejects a plugin importing an app by package name', () => {
    expect(messages([file('plugins/steam-deploy/src/index.ts', "import { Cli } from '@game-ci/cli';")])).toEqual([
      "plugins/steam-deploy/src/index.ts:1 imports '@game-ci/cli': a plugin must not depend on an app.",
    ]);
  });

  it('rejects a plugin importing another plugin', () => {
    expect(messages([file('plugins/steam-deploy/src/index.ts', "import { O } from '@game-ci/orchestrator';")])).toEqual([
      "plugins/steam-deploy/src/index.ts:1 imports '@game-ci/orchestrator': plugins are self-contained; share code through a package instead.",
    ]);
  });

  it('rejects a package importing a plugin or an app', () => {
    expect(
      messages([file('packages/contracts/src/index.ts', "import '@game-ci/steam-deploy';\nimport '@game-ci/cli';")]),
    ).toEqual([
      "packages/contracts/src/index.ts:1 imports '@game-ci/steam-deploy': a package must not depend on a plugin.",
      "packages/contracts/src/index.ts:2 imports '@game-ci/cli': a package must not depend on an app.",
    ]);
  });

  it('accepts apps and plugins importing a package, and an area importing itself by name', () => {
    expect(
      messages([
        file('src/a.ts', "import '@game-ci/contracts';"),
        file('plugins/steam-deploy/src/a.ts', "import '@game-ci/contracts/host/plugin';"),
        file('plugins/orchestrator/src/a.ts', "import '@game-ci/orchestrator/cli-plugin';"),
      ]),
    ).toEqual([]);
  });

  it('leaves third-party packages alone', () => {
    expect(messages([file('src/a.ts', "import yargs from 'yargs';\nimport fs from 'node:fs';")])).toEqual([]);
  });
});

describe('ImportBoundaries.exportsOf', () => {
  it('lists the keys of a subpath exports map', () => {
    expect(ImportBoundaries.exportsOf({ exports: { '.': {}, './cli-plugin': {} } })).toEqual(['.', './cli-plugin']);
  });

  it('treats a string or conditions-only exports map as the root export', () => {
    expect(ImportBoundaries.exportsOf({ exports: './dist/index.js' })).toEqual(['.']);
    expect(ImportBoundaries.exportsOf({ exports: { bun: './src/index.ts', default: './dist/index.js' } })).toEqual(['.']);
  });

  it('treats a package without an exports map as exporting only its root', () => {
    expect(ImportBoundaries.exportsOf({ main: 'dist/index.js' })).toEqual(['.']);
  });
});

describe('ImportBoundaries.kindOf', () => {
  it('names the kind of area from its workspace folder', () => {
    expect(ImportBoundaries.kindOf('plugins/bevy')).toBe('plugin');
    expect(ImportBoundaries.kindOf('packages/contracts')).toBe('package');
    expect(ImportBoundaries.kindOf('apps/web')).toBe('app');
    expect(ImportBoundaries.kindOf('tools/x')).toBeUndefined();
  });
});
