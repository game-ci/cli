import path from 'node:path';
import { parse } from 'yaml';

/** A `run` step of a GitHub Actions job, as `bun run verify` replays it. */
export type CiStep = {
  readonly name: string;
  readonly shell: CiShell;
  readonly script: string;
  readonly env: Readonly<Record<string, string>>;
  /** Where the step runs, relative to the repository root, as the runner resolves it against the workspace. */
  readonly workingDirectory: string;
};

export type CiShell = 'bash' | 'pwsh';

export type CiStepsResult = { ok: true; steps: CiStep[] } | { ok: false; error: string };

type WorkflowStep = Record<string, unknown> & {
  name?: string;
  run?: string;
  uses?: string;
  shell?: string;
  env?: Record<string, unknown>;
  'working-directory'?: string;
};

/** The job's `defaults.run`, which every step inherits unless it sets its own. */
type RunDefaults = { shell?: string; 'working-directory'?: string };

const SHELLS: ReadonlySet<string> = new Set<CiShell>(['bash', 'pwsh']);

/** Keys verify reproduces faithfully; any other key could make a local run differ from CI. */
const SUPPORTED_KEYS: ReadonlySet<string> = new Set(['name', 'run', 'shell', 'env', 'working-directory']);

const EXPRESSION = /\$\{\{/;

const toStep = (step: WorkflowStep, defaults: RunDefaults): CiStep | string => {
  const script = step.run ?? '';
  const name = step.name ?? script.split('\n')[0] ?? '';
  const unsupportedKey = Object.keys(step).find((key) => !SUPPORTED_KEYS.has(key));
  const shell = step.shell ?? defaults.shell ?? 'bash';
  const workingDirectory = path.posix.normalize(step['working-directory'] ?? defaults['working-directory'] ?? '.');

  if (unsupportedKey) return `Step '${name}' uses '${unsupportedKey}', which verify does not support.`;
  if (!SHELLS.has(shell)) return `Step '${name}' uses shell '${shell}', which verify does not support.`;
  if (EXPRESSION.test(script)) return `Step '${name}' has a \${{ }} expression in its script.`;
  if (EXPRESSION.test(workingDirectory)) return `Step '${name}' has a \${{ }} expression in its working directory.`;
  if (path.posix.isAbsolute(workingDirectory) || workingDirectory.startsWith('..')) {
    return `Step '${name}' runs in '${workingDirectory}', outside the repository, which verify does not support.`;
  }

  // An expression (a secret, a context) has no local value: the variable is
  // left out, so the local environment's own value, if any, applies.
  const env = Object.fromEntries(
    Object.entries(step.env ?? {})
      .map(([key, value]) => [key, String(value)] as const)
      .filter(([, value]) => !EXPRESSION.test(value)),
  );

  return { name, shell: shell as CiShell, script, env, workingDirectory };
};

export const CiSteps = {
  /** The `run` steps of one job, in order; `uses` steps (checkout, toolchain setup) are left to the developer. */
  fromWorkflow: (workflowText: string, jobId: string): CiStepsResult => {
    const workflow = parse(workflowText) as {
      jobs?: Record<string, { steps?: WorkflowStep[]; defaults?: { run?: RunDefaults } }>;
    };
    const job = workflow.jobs?.[jobId];
    if (!job) return { ok: false, error: `The workflow has no job '${jobId}'.` };

    const steps: CiStep[] = [];
    for (const step of job.steps ?? []) {
      if (step.uses !== undefined) continue;
      const parsed = toStep(step, job.defaults?.run ?? {});
      if (typeof parsed === 'string') return { ok: false, error: parsed };
      steps.push(parsed);
    }

    return { ok: true, steps };
  },
} as const;
