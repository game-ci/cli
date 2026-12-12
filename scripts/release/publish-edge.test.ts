import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SCRIPT = path.join(import.meta.dirname, 'publish-edge.ts');
const COMMIT = 'c'.repeat(40);
const OLD = 'a'.repeat(40);

/**
 * Stands in for the gh CLI: records each call, one per line with arguments
 * separated by tabs, keeps uploaded checksum lists, and answers from
 * FAKE_* variables.
 */
const FAKE_GH = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\t' "$@" >> "$FAKE_DIR/calls"; echo >> "$FAKE_DIR/calls"
args="$*"
case "$args" in
  "release view"*) [ "\${FAKE_RELEASE_EXISTS:-}" = 1 ] || exit 1 ;;
  "release upload"*) for file in "$@"; do case "$file" in *.txt) cp "$file" "$FAKE_DIR/";; esac; done ;;
  "api repos/game-ci/cli/git/ref/tags/edge"*) echo "${OLD}" ;;
  "api repos/game-ci/cli/compare/"*) echo "\${FAKE_COMPARE:-ahead}" ;;
  "api repos/game-ci/cli/releases/tags/edge"*) echo 7 ;;
  "api --paginate repos/game-ci/cli/releases/7/assets"*) cat "$FAKE_DIR/assets.tsv" ;;
esac
`;

let work: string;
let binaries: string;

const run = (mode: string, env: Record<string, string> = {}) =>
  spawnSync('bun', [SCRIPT, mode, binaries, COMMIT], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${path.join(work, 'bin')}:${process.env.PATH}`,
      GITHUB_REPOSITORY: 'game-ci/cli',
      FAKE_DIR: work,
      ...env,
    },
  });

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
    binaries = path.join(work, 'binaries');
    fs.mkdirSync(path.join(work, 'bin'));
    fs.writeFileSync(path.join(work, 'bin', 'gh'), FAKE_GH, { mode: 0o755 });
    fs.mkdirSync(binaries);
    for (const name of ['game-ci-linux-x64.tar.gz', 'game-ci-linux-arm64.tar.gz', 'game-ci-windows-x64.zip', 'game-ci-linux-x64']) {
      fs.writeFileSync(path.join(binaries, name), name);
    }
    fs.writeFileSync(
      path.join(work, 'assets.tsv'),
      [
        `1\tgame-ci-linux-x64-${OLD}.tar.gz\t2026-01-01T00:00:00Z`,
        `2\tgame-ci-linux-x64-${COMMIT}.tar.gz\t2026-01-02T00:00:00Z`,
        `3\tgame-ci-linux-x64.tar.gz\t2026-01-02T00:00:00Z`,
      ].join('\n') + '\n',
    );
  });

  afterEach(() => {
    fs.rmSync(work, { recursive: true, force: true });
  });

  describe('commit', () => {
    it('creates the edge prerelease, never as latest, when it does not exist yet', () => {
      const result = run('commit');

      expect(result.status).toBe(0);
      const [create] = callsStartingWith('release', 'create', 'edge');
      expect(create).toContain('--prerelease');
      expect(create).toContain('--latest=false');
      expect(create[create.indexOf('--target') + 1]).toBe(COMMIT);
    });

    it('uploads the Linux archives under per-commit names with their checksums', () => {
      const result = run('commit', { FAKE_RELEASE_EXISTS: '1' });

      expect(result.status).toBe(0);
      expect(callsStartingWith('release', 'create')).toEqual([]);
      expect(uploadedNames().sort()).toEqual([
        `checksums-${COMMIT}.txt`,
        `game-ci-linux-arm64-${COMMIT}.tar.gz`,
        `game-ci-linux-x64-${COMMIT}.tar.gz`,
      ]);
      expect(fs.readFileSync(path.join(work, `checksums-${COMMIT}.txt`), 'utf8')).toBe(
        `${sha256('game-ci-linux-x64.tar.gz')}  game-ci-linux-x64-${COMMIT}.tar.gz\n` +
          `${sha256('game-ci-linux-arm64.tar.gz')}  game-ci-linux-arm64-${COMMIT}.tar.gz\n`,
      );
    });

    it('fails when a Linux archive is missing', () => {
      fs.rmSync(path.join(binaries, 'game-ci-linux-arm64.tar.gz'));

      const result = run('commit', { FAKE_RELEASE_EXISTS: '1' });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('game-ci-linux-arm64.tar.gz is missing');
      expect(uploadedNames()).toEqual([]);
    });
  });

  describe('rolling', () => {
    it('moves edge to the commit and replaces every rolling asset', () => {
      const result = run('rolling', { FAKE_RELEASE_EXISTS: '1' });

      expect(result.status).toBe(0);
      const [move] = callsStartingWith('api', '-X', 'PATCH', 'repos/game-ci/cli/git/refs/tags/edge');
      expect(move).toContain(`sha=${COMMIT}`);
      expect(uploadedNames()).toEqual([
        'game-ci-linux-arm64.tar.gz',
        'game-ci-linux-x64',
        'game-ci-linux-x64.tar.gz',
        'game-ci-windows-x64.zip',
        'checksums.txt',
      ]);
      expect(callsStartingWith('release', 'edit', 'edge')[0]).toContain('--latest=false');
    });

    it('leaves edge alone when it already holds a newer commit', () => {
      const result = run('rolling', { FAKE_RELEASE_EXISTS: '1', FAKE_COMPARE: 'behind' });

      expect(result.status).toBe(0);
      expect(callsStartingWith('api', '-X', 'PATCH')).toEqual([]);
      expect(uploadedNames()).toEqual([]);
    });

    it('deletes the per-commit assets of commits past the retention count', () => {
      const result = run('rolling', { FAKE_RELEASE_EXISTS: '1', EDGE_KEEP_COMMITS: '1' });

      expect(result.status).toBe(0);
      expect(callsStartingWith('api', '-X', 'DELETE').map((call) => call[3])).toEqual([
        'repos/game-ci/cli/releases/assets/1',
      ]);
    });
  });
});
