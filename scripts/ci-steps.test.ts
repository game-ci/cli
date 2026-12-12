import { describe, expect, it } from 'bun:test';
import { CiSteps } from './ci-steps';

const workflow = (steps: string) => `
name: Tests
jobs:
  tests:
    runs-on: ubuntu-latest
    steps:
${steps}
`;

describe('CiSteps.fromWorkflow', () => {
  it('reads run steps in order, skipping actions', () => {
    const result = CiSteps.fromWorkflow(
      workflow(`
      - uses: actions/checkout@v4
      - name: Install dependencies
        run: bun install
      - name: Unit tests
        run: bun run test
`),
      'tests',
    );

    expect(result).toEqual({
      ok: true,
      steps: [
        { name: 'Install dependencies', shell: 'bash', script: 'bun install', env: {}, workingDirectory: '.' },
        { name: 'Unit tests', shell: 'bash', script: 'bun run test', env: {}, workingDirectory: '.' },
      ],
    });
  });

  it('keeps the shell of a pwsh step', () => {
    const result = CiSteps.fromWorkflow(
      workflow(`
      - name: Windows tests
        shell: pwsh
        run: ./scripts/test.ps1
`),
      'tests',
    );

    expect(result.ok && result.steps[0]?.shell).toBe('pwsh');
  });

  it('names an unnamed step after its first line', () => {
    const result = CiSteps.fromWorkflow(
      workflow(`
      - run: |
          echo one
          echo two
`),
      'tests',
    );

    expect(result.ok && result.steps[0]?.name).toBe('echo one');
  });

  it('keeps literal env values and leaves expressions to the local environment', () => {
    const result = CiSteps.fromWorkflow(
      workflow(`
      - name: Smoke test
        env:
          GH_TOKEN: \${{ secrets.TOKEN || github.token }}
          MODE: smoke
        run: bash smoke.sh
`),
      'tests',
    );

    expect(result.ok && result.steps[0]?.env).toEqual({ MODE: 'smoke' });
  });

  it('keeps the working directory of a step, relative to the repository root', () => {
    const result = CiSteps.fromWorkflow(
      workflow(`
      - name: Steam deploy tests
        run: bun run test
        working-directory: plugins/steam-deploy
`),
      'tests',
    );

    expect(result.ok && result.steps[0]?.workingDirectory).toBe('plugins/steam-deploy');
  });

  it('applies the job defaults for shell and working directory, which a step overrides', () => {
    const result = CiSteps.fromWorkflow(
      `
jobs:
  tests:
    defaults:
      run:
        shell: pwsh
        working-directory: plugins/unity
    steps:
      - name: Default
        run: ./a.ps1
      - name: Overridden
        shell: bash
        working-directory: .
        run: ./b.sh
`,
      'tests',
    );

    expect(result.ok && result.steps.map(({ shell, workingDirectory }) => ({ shell, workingDirectory }))).toEqual([
      { shell: 'pwsh', workingDirectory: 'plugins/unity' },
      { shell: 'bash', workingDirectory: '.' },
    ]);
  });

  it('fails on a working directory outside the repository', () => {
    const result = CiSteps.fromWorkflow(
      workflow(`
      - name: Elsewhere
        run: ls
        working-directory: ../other
`),
      'tests',
    );

    expect(result).toEqual({
      ok: false,
      error: "Step 'Elsewhere' runs in '../other', outside the repository, which verify does not support.",
    });
  });

  it('fails on an expression in a working directory', () => {
    const result = CiSteps.fromWorkflow(
      workflow(`
      - name: Matrix dir
        run: ls
        working-directory: \${{ matrix.dir }}
`),
      'tests',
    );

    expect(result).toEqual({ ok: false, error: "Step 'Matrix dir' has a \${{ }} expression in its working directory." });
  });

  it('fails on a job the workflow does not have', () => {
    const result = CiSteps.fromWorkflow(workflow('      - run: true'), 'missing');

    expect(result).toEqual({ ok: false, error: "The workflow has no job 'missing'." });
  });

  it('fails on an expression inside a script, which only the runner can expand', () => {
    const result = CiSteps.fromWorkflow(
      workflow(`
      - name: Uses context
        run: echo \${{ github.sha }}
`),
      'tests',
    );

    expect(result).toEqual({ ok: false, error: "Step 'Uses context' has a \${{ }} expression in its script." });
  });

  it('fails on a step key it cannot reproduce locally', () => {
    const result = CiSteps.fromWorkflow(
      workflow(`
      - name: Conditional
        if: github.event_name == 'push'
        run: echo push
`),
      'tests',
    );

    expect(result).toEqual({ ok: false, error: "Step 'Conditional' uses 'if', which verify does not support." });
  });

  it('fails on a shell other than bash or pwsh', () => {
    const result = CiSteps.fromWorkflow(
      workflow(`
      - name: Python
        shell: python
        run: print(1)
`),
      'tests',
    );

    expect(result).toEqual({ ok: false, error: "Step 'Python' uses shell 'python', which verify does not support." });
  });
});
