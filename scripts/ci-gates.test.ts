import { describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';

type Job = { if?: string; needs?: string | string[]; steps?: { run?: string; env?: Record<string, string> }[] };

const WORKFLOWS = path.resolve(import.meta.dirname, '../.github/workflows');

const GATES = [
  { file: 'tests.yml', gate: 'tests-gate' },
  { file: 'engine-smoke-test.yml', gate: 'smoke-gate' },
  { file: 'real-project-examples.yml', gate: 'real-project-gate' },
];

const readJobs = (file: string): Record<string, Job> => parse(fs.readFileSync(path.join(WORKFLOWS, file), 'utf8')).jobs;

describe.each(GATES)('$gate of $file', ({ file, gate }) => {
  const jobs = readJobs(file);
  const suites = [jobs[gate]?.needs ?? []].flat();
  const step = jobs[gate]?.steps?.[0];

  /** Runs the gate's own script as the runner does, with one suite ending in `result` and the others green. */
  const runGate = (result: string, suite = suites[0]) => {
    const needs = Object.fromEntries(
      suites.map((name) => [name, { result: name === suite ? result : 'success', outputs: {} }]),
    );
    const { status, stdout } = spawnSync('bash', ['--noprofile', '--norc', '-e', '-c', step?.run ?? 'exit 99'], {
      env: { PATH: process.env.PATH, NEEDS: JSON.stringify(needs) },
      encoding: 'utf8',
    });
    return { status, stdout };
  };

  it('runs whatever its suites did, as a skipped gate counts as passed', () => {
    expect(jobs[gate]?.if).toBe('always()');
  });

  it('reads the results of the jobs it needs', () => {
    expect(step?.env?.NEEDS).toBe('${{ toJSON(needs) }}');
    expect(step?.run).not.toContain('${{');
  });

  it.each(['success', 'skipped'])('passes when a suite ends in %s', (result) => {
    expect(runGate(result).status).toBe(0);
  });

  it.each(['failure', 'cancelled', 'abandoned', 'a-result-of-tomorrow', ''])(
    'fails and names the suite when it ends in "%s"',
    (result) => {
      const suite = suites.at(-1);

      const { status, stdout } = runGate(result, suite);

      expect(status).toBe(1);
      expect(stdout).toContain(`::error::Did not pass: ${suite}\n`);
    },
  );

  it('needs the job that decides which suites run, as its failure skips them all', () => {
    if (jobs.changes) expect(suites).toContain('changes');
  });
});
