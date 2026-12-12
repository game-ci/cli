import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

const GENERATOR = path.join(import.meta.dirname, 'generate-embedded-assets.mjs');

let repo: string;

const git = (...args: string[]) => {
  const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout;
};

const write = (relativePath: string, contents: string) => {
  const absolutePath = path.join(repo, relativePath);
  fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
  fs.writeFileSync(absolutePath, contents);
};

const generate = (...args: string[]) =>
  spawnSync('node', [path.join(repo, 'scripts', 'generate-embedded-assets.mjs'), ...args], {
    cwd: repo,
    encoding: 'utf8',
  });

const generatedModule = () => fs.readFileSync(path.join(repo, 'src', 'generated', 'embedded-assets.ts'), 'utf8');

const embeddedHash = () => generatedModule().match(/HASH = '([^']+)'/)?.[1];

/** The embedded files as path -> contents, decoded the way the CLI decodes them. */
const embeddedFiles = (): Map<string, string> => {
  const module = generatedModule();
  const index: { p: string; o: number; l: number }[] = JSON.parse(
    module.match(/EMBEDDED_ASSETS_INDEX[^=]*= (\[.*?\]);/s)?.[1] ?? '[]',
  );
  const blob = gunzipSync(Buffer.from(module.match(/GZIP_BASE64 =\s*'([^']*)'/)?.[1] ?? '', 'base64'));

  return new Map(index.map((entry) => [entry.p, blob.subarray(entry.o, entry.o + entry.l).toString('utf8')]));
};

describe('generate-embedded-assets', () => {
  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-assets-'));
    git('init', '--quiet');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'test');
    git('config', 'core.autocrlf', 'false');
    fs.mkdirSync(path.join(repo, 'scripts'));
    fs.copyFileSync(GENERATOR, path.join(repo, 'scripts', 'generate-embedded-assets.mjs'));
    write('dist/step.sh', 'echo committed\n');
    write('dist/index.js', 'bundle\n');
    git('add', '.');
    git('commit', '--quiet', '-m', 'init');
  });

  afterEach(() => {
    fs.rmSync(repo, { recursive: true, force: true });
  });

  it('embeds a clean dist/', () => {
    const result = generate();

    expect(result.status).toBe(0);
    expect(embeddedHash()).toMatch(/^[0-9a-f]{16}$/);
    expect(embeddedFiles().get('step.sh')).toBe('echo committed\n');
  });

  it('embeds an unstaged change', () => {
    write('dist/step.sh', 'echo changed\n');

    const result = generate();

    expect(result.status).toBe(0);
    expect(embeddedFiles().get('step.sh')).toBe('echo changed\n');
  });

  it('embeds an untracked file', () => {
    write('dist/new-step.sh', 'echo new\n');

    const result = generate();

    expect(result.status).toBe(0);
    expect(embeddedFiles().get('new-step.sh')).toBe('echo new\n');
  });

  it('leaves out an unstaged deletion', () => {
    write('dist/other.sh', 'echo other\n');
    git('add', 'dist');
    fs.rmSync(path.join(repo, 'dist', 'step.sh'));

    const result = generate();

    expect(result.status).toBe(0);
    expect([...embeddedFiles().keys()]).toEqual(['other.sh']);
  });

  it('leaves out files git ignores', () => {
    write('.gitignore', 'dist/*.log\n');
    write('dist/debug.log', 'noise\n');

    const result = generate();

    expect(result.status).toBe(0);
    expect(embeddedFiles().has('debug.log')).toBe(false);
  });

  it('converts line endings the way git commits them', () => {
    write('.gitattributes', '*.sh text eol=lf\n');
    write('dist/step.sh', 'echo crlf\r\n');

    const result = generate();

    expect(result.status).toBe(0);
    expect(embeddedFiles().get('step.sh')).toBe('echo crlf\n');
  });

  it('leaves the real index untouched', () => {
    write('dist/step.sh', 'echo changed\n');
    write('dist/new-step.sh', 'echo new\n');

    generate();

    expect(git('diff', '--cached', '--name-only')).toBe('');
    expect(git('status', '--porcelain', '--', 'dist')).toBe(' M dist/step.sh\n?? dist/new-step.sh\n');
  });

  it('agrees with --check after embedding unstaged changes', () => {
    write('dist/step.sh', 'echo changed\n');
    generate();

    const result = generate('--check');

    expect(result.status).toBe(0);
  });

  it('fails --check once dist/ changes again', () => {
    generate();
    write('dist/step.sh', 'echo changed\n');

    const result = generate('--check');

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('out of date');
  });

  it('ignores dist/index.js, which is rebuilt from src/ and not embedded', () => {
    write('dist/index.js', 'rebuilt bundle\n');

    const result = generate();

    expect(result.status).toBe(0);
    expect(embeddedFiles().has('index.js')).toBe(false);
  });
  it('rehashes an edit git would otherwise mistake for clean (racy git)', () => {
    git('config', 'core.trustctime', 'false');
    const step = path.join(repo, 'dist', 'step.sh');
    write('dist/step.sh', 'echo AAAA\n');
    git('add', 'dist');
    // Backdated, so a copy made now is not in the same second as the stage.
    const staged = new Date(fs.statSync(step).mtimeMs - 10_000);
    fs.utimesSync(step, staged, staged);
    git('update-index', '--refresh');
    write('dist/step.sh', 'echo BBBB\n');
    fs.utimesSync(step, staged, staged);
    fs.utimesSync(path.join(repo, '.git', 'index'), staged, staged);

    const result = generate();

    expect(result.status).toBe(0);
    expect(embeddedFiles().get('step.sh')).toBe('echo BBBB\n');
  });
});
