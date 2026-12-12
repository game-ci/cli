import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SCRIPT = path.join(import.meta.dirname, 'publish-edge.ts');

/**
 * Stands in for the gh CLI: records each call, one per line with arguments
 * separated by tabs, keeps uploaded checksum lists, and answers from
 * FAKE_* variables and $FAKE_DIR/assets.tsv. `run download` lays out one
 * folder per artifact, as gh does without --pattern merging.
 */
const FAKE_GH = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\t' "$@" >> "$FAKE_DIR/calls"; echo >> "$FAKE_DIR/calls"
args="$*"
case "$args" in
  "release view"*) [ "\${FAKE_RELEASE_EXISTS:-}" = 1 ] || exit 1 ;;
  "release upload"*) for file in "$@"; do case "$file" in *.txt) cp "$file" "$FAKE_DIR/";; esac; done ;;
  "api repos/game-ci/cli/git/ref/tags/edge"*)
    case "\${FAKE_EDGE:-missing}" in
      missing) echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;
      error) echo "gh: Server Error (HTTP 502)" >&2; exit 1 ;;
      *) echo "$FAKE_EDGE" ;;
    esac ;;
  "api repos/game-ci/cli/releases/tags/edge"*) echo 7 ;;
  "api --paginate repos/game-ci/cli/releases/7/assets"*) cat "$FAKE_DIR/assets.tsv" ;;
  "run list"*) echo 4242 ;;
  "run download"*)
    dir="$(echo "$args" | sed -E 's/.*--dir ([^ ]+).*/\\1/')"
    for name in game-ci-linux-x64.tar.gz game-ci-windows-x64.zip game-ci-linux-x64; do
      mkdir -p "$dir/$name"; echo "$name" > "$dir/$name/$name"
    done ;;
esac
`;

let work: string;
let checkout: string;
let binaries: string;
/** Commits of main in the checkout, oldest first. */
let history: string[];

const git = (...args: string[]) => {
  const result = spawnSync('git', args, { cwd: checkout, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
};

const run = (args: string[], env: Record<string, string> = {}) =>
  spawnSync('bun', [SCRIPT, ...args], {
    cwd: checkout,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${path.join(work, 'bin')}:${process.env.PATH}`,
      GITHUB_REPOSITORY: 'game-ci/cli',
      FAKE_DIR: work,
      FAKE_RELEASE_EXISTS: '1',
      ...env,
    },
  });

const publishedCommits = (...commits: string[]) =>
  fs.writeFileSync(
    path.join(work, 'assets.tsv'),
    [
      ...commits.map((commit, index) => `${index + 1}\tgame-ci-linux-x64-${commit}.tar.gz\t2026-01-0${index + 1}T00:00:00Z`),
      `99\tgame-ci-linux-x64.tar.gz\t2026-01-01T00:00:00Z`,
    ].join('\n') + '\n',
  );

const calls = () =>
  (fs.existsSync(path.join(work, 'calls')) ? fs.readFileSync(path.join(work, 'calls'), 'utf8') : '')
    .split('\n')
    .filter(Boolean)
    .map((line) => line.replace(/\t$/, '').split('\t'));

const callsStartingWith = (...prefix: string[]) =>
  calls().filter((call) => prefix.every((part, index) => call[index] === part));

const uploadedNames = () =>
  callsStartingWith('release', 'upload').flatMap((call) =>
    call.filter((arg) => path.isAbsolute(arg)).map((file) => path.basename(file)),
  );

const sha256 = (contents: string) => createHash('sha256').update(contents).digest('hex');

describe('publish-edge', () => {
  beforeEach(() => {
    work = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-edge-'));
    checkout = path.join(work, 'checkout');
    binaries = path.join(work, 'binaries');
    fs.mkdirSync(path.join(work, 'bin'));
    fs.writeFileSync(path.join(work, 'bin', 'gh'), FAKE_GH, { mode: 0o755 });

    fs.mkdirSync(checkout);
    git('init', '--quiet');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'test');
    history = ['one', 'two', 'three'].map((name) => {
      git('commit', '--quiet', '--allow-empty', '-m', name);
      return git('rev-parse', 'HEAD');
    });

    fs.mkdirSync(binaries);
    for (const name of ['game-ci-linux-x64.tar.gz', 'game-ci-linux-arm64.tar.gz', 'game-ci-windows-x64.zip']) {
      fs.writeFileSync(path.join(binaries, name), name);
    }
  });

  afterEach(() => {
    fs.rmSync(work, { recursive: true, force: true });
  });

  describe('commit', () => {
    it('creates the edge prerelease, never as latest, when it does not exist yet', () => {
      const result = run(['commit', binaries, history[2]], { FAKE_RELEASE_EXISTS: '' });

      expect(result.status).toBe(0);
      const [create] = callsStartingWith('release', 'create', 'edge');
      expect(create).toContain('--prerelease');
      expect(create).toContain('--latest=false');
      expect(create[create.indexOf('--target') + 1]).toBe(history[2]);
    });

    it('uploads the Linux archives under per-commit names with their checksums', () => {
      const commit = history[2];

      const result = run(['commit', binaries, commit]);

      expect(result.status).toBe(0);
      expect(callsStartingWith('release', 'create')).toEqual([]);
      expect(uploadedNames().sort()).toEqual([
        `checksums-${commit}.txt`,
        `game-ci-linux-arm64-${commit}.tar.gz`,
        `game-ci-linux-x64-${commit}.tar.gz`,
      ]);
      expect(fs.readFileSync(path.join(work, `checksums-${commit}.txt`), 'utf8')).toBe(
        `${sha256('game-ci-linux-x64.tar.gz')}  game-ci-linux-x64-${commit}.tar.gz\n` +
          `${sha256('game-ci-linux-arm64.tar.gz')}  game-ci-linux-arm64-${commit}.tar.gz\n`,
      );
    });

    it('fails when a Linux archive is missing', () => {
      fs.rmSync(path.join(binaries, 'game-ci-linux-arm64.tar.gz'));

      const result = run(['commit', binaries, history[2]]);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('game-ci-linux-arm64.tar.gz is missing');
      expect(uploadedNames()).toEqual([]);
    });
  });

  describe('rolling', () => {
    it("publishes the newest published commit's build, even from an older commit's run", () => {
      publishedCommits(history[2], history[1]);

      const result = run(['rolling', history[1]], { FAKE_EDGE: history[0] });

      expect(result.status).toBe(0);
      const [list] = callsStartingWith('run', 'list');
      expect(list[list.indexOf('--commit') + 1]).toBe(history[2]);
      expect(list[list.indexOf('--branch') + 1]).toBe('main');
      const [move] = callsStartingWith('api', '-X', 'PATCH', 'repos/game-ci/cli/git/refs/tags/edge');
      expect(move).toContain(`sha=${history[2]}`);
      expect(uploadedNames()).toEqual([
        'game-ci-linux-x64',
        'game-ci-linux-x64.tar.gz',
        'game-ci-windows-x64.zip',
        'checksums.txt',
      ]);
      expect(callsStartingWith('release', 'edit', 'edge')[0]).toContain('--latest=false');
    });

    it('creates the edge tag when it does not exist yet', () => {
      publishedCommits(history[0]);

      const result = run(['rolling', history[0]], { FAKE_EDGE: 'missing' });

      expect(result.status).toBe(0);
      expect(uploadedNames()).toContain('checksums.txt');
    });

    it('completes the rolling assets when edge already points at the newest commit', () => {
      publishedCommits(history[1]);

      const result = run(['rolling', history[1]], { FAKE_EDGE: history[1] });

      expect(result.status).toBe(0);
      expect(uploadedNames()).toContain('checksums.txt');
    });

    it('leaves edge alone when it already holds a newer commit', () => {
      publishedCommits(history[0], history[1]);

      const result = run(['rolling', history[1]], { FAKE_EDGE: history[2] });

      expect(result.status).toBe(0);
      expect(callsStartingWith('api', '-X', 'PATCH')).toEqual([]);
      expect(callsStartingWith('run', 'download')).toEqual([]);
      expect(uploadedNames()).toEqual([]);
    });

    it('stops without publishing when the edge tag cannot be read', () => {
      publishedCommits(history[2]);

      const result = run(['rolling', history[2]], { FAKE_EDGE: 'error' });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('HTTP 502');
      expect(callsStartingWith('api', '-X', 'PATCH')).toEqual([]);
      expect(uploadedNames()).toEqual([]);
    });

    it('deletes the per-commit assets of commits past the retention count', () => {
      publishedCommits(history[0], history[1]);

      const result = run(['rolling', history[1]], { FAKE_EDGE: history[1], EDGE_KEEP_COMMITS: '1' });

      expect(result.status).toBe(0);
      expect(callsStartingWith('api', '-X', 'DELETE').map((call) => call[3])).toEqual([
        'repos/game-ci/cli/releases/assets/1',
      ]);
    });

    it('refuses a retention count that would delete everything, before touching anything', () => {
      publishedCommits(history[0], history[1]);

      const result = run(['rolling', history[1]], { EDGE_KEEP_COMMITS: 'oops' });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('EDGE_KEEP_COMMITS');
      expect(calls()).toEqual([]);
    });
  });
});
