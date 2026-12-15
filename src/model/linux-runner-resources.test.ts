import { expect, it, spyOn } from 'bun:test';
import { logLinuxRunnerResources } from './linux-runner-resources.ts';

it.skipIf(process.platform !== 'linux')('reports resource figures without exposing the workspace path', () => {
  const info = spyOn(log, 'info').mockImplementation(() => {});
  try {
    logLinuxRunnerResources(process.cwd(), 60);
    const summary = info.mock.calls.map(([line]) => String(line)).join('\n');
    expect(summary).toContain('[Runner resources, 60s]');
    expect(summary).toMatch(/host memory available \d+\.\d GiB/);
    expect(summary).toMatch(/workspace disk available \d+\.\d GiB/);
    expect(summary).not.toContain(process.cwd());
  } finally {
    info.mockRestore();
  }
});
