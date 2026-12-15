import { readFileSync, statfsSync } from 'node:fs';

const gib = 1024 ** 3;

/** Best-effort host measurements, with no paths, environment values or process details in the log. */
export function logLinuxRunnerResources(workspace: string, elapsedSeconds: number): void {
  const resources: string[] = [];
  try {
    const available = readFileSync('/proc/meminfo', 'utf8').match(/^MemAvailable:\s+(\d+) kB$/m)?.[1];
    if (available) resources.push(`host memory available ${(Number(available) * 1024 / gib).toFixed(1)} GiB`);
  } catch {
    // Resource measurements can be unavailable on a restricted runner.
  }
  try {
    const disk = statfsSync(workspace);
    resources.push(`workspace disk available ${(disk.bavail * disk.bsize / gib).toFixed(1)} GiB`);
  } catch {
    // An unavailable filesystem reading should not affect the build.
  }
  if (resources.length) log.info(`[Runner resources, ${elapsedSeconds}s] ${resources.join(', ')}`);
}
