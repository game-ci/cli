import { describe, it, expect, beforeEach, afterEach, mock } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configureLogger, Verbosity } from './index.ts';

describe('logger groups', () => {
  const originalGithubActions = process.env.GITHUB_ACTIONS;
  const originalConsoleLog = console.log;
  let logLines: string[] = [];

  beforeEach(async () => {
    logLines = [];
    console.log = mock((...args: any[]) => {
      logLines.push(args.join(' '));
    });
    await configureLogger(Verbosity.normal);
  });

  afterEach(() => {
    // console.log is a shared global — restore it so other test files that
    // exercise real console output aren't affected by this file's mock.
    console.log = originalConsoleLog;
    if (originalGithubActions === undefined) {
      delete process.env.GITHUB_ACTIONS;
    } else {
      process.env.GITHUB_ACTIONS = originalGithubActions;
    }
  });

  it('emits ::group::/::endgroup:: markers when running in GitHub Actions', () => {
    process.env.GITHUB_ACTIONS = 'true';

    (globalThis as any).log.startGroup('My Group');
    (globalThis as any).log.endGroup();

    expect(logLines).toContain('::group::My Group');
    expect(logLines).toContain('::endgroup::');
  });

  it('falls back to a plain separator outside GitHub Actions', () => {
    delete process.env.GITHUB_ACTIONS;

    (globalThis as any).log.startGroup('My Group');

    expect(logLines.some((line) => line.includes('My Group'))).toBe(true);
    expect(logLines.some((line) => line.includes('::group::'))).toBe(false);
  });

  it('group() closes the group even when the callback throws', async () => {
    process.env.GITHUB_ACTIONS = 'true';

    await expect(
      (globalThis as any).log.group('Failing group', () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    expect(logLines).toContain('::endgroup::');
  });

  it('group() returns the callback result', async () => {
    const result = await (globalThis as any).log.group('Group', () => 42);
    expect(result).toBe(42);
  });
});

describe('logger error formatting', () => {
  const originalConsoleError = console.error;
  let errorLines: string[] = [];

  beforeEach(async () => {
    errorLines = [];
    console.error = mock((...args: any[]) => {
      errorLines.push(args.join(' '));
    });
    await configureLogger(Verbosity.normal);
  });

  afterEach(() => {
    console.error = originalConsoleError;
  });

  it('prints an Error object\'s message and stack, not "{}"', () => {
    // Real bug: Error's message/stack/name are non-enumerable own
    // properties, so JSON.stringify(error) - the previous fallback for any
    // non-string value - silently produced '{}', masking every uncaught
    // failure's actual message (see game-ci/unity-activate#111).
    (globalThis as any).log.error(new Error('something specific broke'));

    expect(errorLines.some((line) => line.includes('something specific broke'))).toBe(true);
    expect(errorLines.some((line) => line.trim() === '[ERROR] {}')).toBe(false);
  });
});

describe('logger without a writable home', () => {
  const originalHome = process.env.HOME;
  const originalConsoleWarn = console.warn;
  let home: string;
  let warnings: string[] = [];

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'game-ci-logger-test-'));
    // A file where the folder should go fails for root too, unlike permissions.
    fs.writeFileSync(path.join(home, '.game-ci'), 'not a directory');
    process.env.HOME = home;
    warnings = [];
    console.warn = mock((...args: any[]) => {
      warnings.push(args.join(' '));
    });
  });

  afterEach(() => {
    console.warn = originalConsoleWarn;
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('keeps logging to the console, and says why there is no log file', async () => {
    await configureLogger(Verbosity.normal);

    (globalThis as any).log.warning('still here');

    expect(warnings[0]).toContain(`Could not write ${path.join(home, '.game-ci', 'game-ci.log')}`);
    expect(warnings[0]).toContain('logged to the console only');
    expect(warnings[1]).toBe('[WARN] still here');
  });

  it('says so once, however often it is configured', async () => {
    await configureLogger(Verbosity.normal);
    await configureLogger(Verbosity.normal);

    expect(warnings).toHaveLength(1);
  });

  it('says so when the folder is there but the log file cannot be written', async () => {
    fs.rmSync(path.join(home, '.game-ci'));
    // A folder in place of the file fails for root too, unlike permissions.
    fs.mkdirSync(path.join(home, '.game-ci', 'game-ci.log'), { recursive: true });
    await configureLogger(Verbosity.normal);

    (globalThis as any).log.warning('first');
    (globalThis as any).log.warning('second');

    expect(warnings).toHaveLength(3);
    expect(warnings[0]).toContain('logged to the console only');
    expect(warnings.slice(1)).toEqual(['[WARN] first', '[WARN] second']);
  });

  it('stays silent about it when quiet', async () => {
    await configureLogger(Verbosity.quiet);
    (globalThis as any).log.info('nobody asked');

    expect(warnings).toEqual([]);
  });
});
