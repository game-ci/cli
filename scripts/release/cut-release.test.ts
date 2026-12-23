import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SCRIPT = path.join(import.meta.dirname, 'cut-release.sh');
const TAG = 'v9.9.9';
const COMMIT = 'c'.repeat(40);

const ASSETS = [
  'checksums.txt',
  'game-ci-linux-arm64',
  'game-ci-linux-arm64.tar.gz',
  'game-ci-linux-x64',
  'game-ci-linux-x64.tar.gz',
  'game-ci-macos-arm64',
  'game-ci-macos-arm64.tar.gz',
  'game-ci-macos-x64',
  'game-ci-macos-x64.tar.gz',
  'game-ci-windows-x64.exe',
  'game-ci-windows-x64.zip',
];

type Run = { databaseId: number; event: string; displayTitle: string; status: string; conclusion: string };
type Asset = { name: string; state: string };
type State = {
  release: { isDraft: boolean; targetCommitish: string; assets: Asset[] } | null;
  runs: Run[];
  /** How many `run list` calls after a dispatch still miss the new run. */
  listDelay: number;
  dispatchedConclusion: string;
  dispatchedAssets: string[];
};

/**
 * Stands in for the gh CLI, over the state in $FAKE_DIR/state.json. A run list
 * filtered with --event never shows a dispatched run, as GitHub's filtered
 * index can lag. $FAKE_FAIL names the one call that fails, as "<command> <n>".
 */
const FAKE_GH = `#!/usr/bin/env bash
set -euo pipefail
(IFS=$'\\t'; echo "$*") >> "$FAKE_DIR/calls"
command="$1 $2"
count="$(grep -c "^$1	$2" "$FAKE_DIR/calls")"
if [ "\${FAKE_FAIL:-}" = "$command $count" ]; then echo "HTTP 502: Bad Gateway" >&2; exit 1; fi

state="$FAKE_DIR/state.json"
update() { jq "$@" "$state" > "$state.new"; mv "$state.new" "$state"; }
option() { local name="$1"; shift; while [ "$1" != "$name" ]; do shift; done; echo "$2"; }

case "$command" in
  "release view")
    if [ "$(jq .release "$state")" = null ]; then echo "release not found" >&2; exit 1; fi
    jq .release "$state" | jq -r "$(option --jq "$@")" ;;
  "release create")
    update --arg commit "$(option --target "$@")" '.release = {isDraft: true, targetCommitish: $commit, assets: []}' ;;
  "release edit")
    case "$*" in *--draft=false*) update '.release.isDraft = false' ;; esac ;;
  "workflow run")
    for arg in "$@"; do case "$arg" in tag=*) tag="\${arg#tag=}" ;; commit=*) commit="\${arg#commit=}" ;; esac; done
    update --arg title "Build $tag at $commit" '.pending = {databaseId: 900, event: "workflow_dispatch", displayTitle: $title, status: "queued", conclusion: ""}' ;;
  "run list")
    case "$*" in
      *--event*) ;;
      *) update 'if .pending == null then . elif .listDelay > 0 then .listDelay -= 1 else .runs = [.pending] + .runs | del(.pending) end' ;;
    esac
    jq .runs "$state" | jq -r "$(option --jq "$@")" ;;
  "run view")
    jq --argjson id "$3" '.runs[] | select(.databaseId == $id)' "$state" | jq -r "$(option --jq "$@")"
    if [ "$(jq --argjson id "$3" '.runs[] | select(.databaseId == $id) | .status != "completed"' "$state")" = true ]; then
      update --argjson id "$3" '.dispatchedConclusion as $conclusion
        | (.runs[] | select(.databaseId == $id)) |= (.status = "completed" | .conclusion = $conclusion)
        | if $conclusion == "success" then .release.assets = [.dispatchedAssets[] | {name: ., state: "uploaded"}] else . end'
    fi ;;
  *) echo "unexpected gh call: $*" >&2; exit 1 ;;
esac
`;

const uploaded = (names: string[]): Asset[] => names.map((name) => ({ name, state: 'uploaded' }));

const buildRun = (overrides: Partial<Run> = {}): Run => ({
  databaseId: 100,
  event: 'workflow_dispatch',
  displayTitle: `Build ${TAG} at ${COMMIT}`,
  status: 'completed',
  conclusion: 'success',
  ...overrides,
});

let work: string;

const given = (overrides: Partial<State> = {}) =>
  fs.writeFileSync(
    path.join(work, 'state.json'),
    JSON.stringify({
      release: null,
      runs: [],
      listDelay: 0,
      dispatchedConclusion: 'success',
      dispatchedAssets: ASSETS,
      ...overrides,
    } satisfies State),
  );

const cutRelease = ({ args = [], failingCall = '' }: { args?: string[]; failingCall?: string } = {}) =>
  spawnSync('bash', [SCRIPT, TAG, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${path.join(work, 'bin')}:${process.env.PATH}`,
      FAKE_DIR: work,
      FAKE_FAIL: failingCall,
      CUT_RELEASE_POLL_SECONDS: '0',
      CUT_RELEASE_FIND_RUN_ATTEMPTS: '5',
    },
  });

const calls = (...prefix: string[]) =>
  fs
    .readFileSync(path.join(work, 'calls'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split('\t'))
    .filter((call) => prefix.every((part, index) => call[index] === part));

const isPublished = () => JSON.parse(fs.readFileSync(path.join(work, 'state.json'), 'utf8')).release?.isDraft === false;

describe('cut-release', () => {
  beforeEach(() => {
    work = fs.mkdtempSync(path.join(os.tmpdir(), 'cut-release-'));
    fs.mkdirSync(path.join(work, 'bin'));
    fs.writeFileSync(path.join(work, 'bin', 'gh'), FAKE_GH, { mode: 0o755 });
    fs.writeFileSync(path.join(work, 'bin', 'git'), `#!/bin/sh\necho ${COMMIT}\n`, { mode: 0o755 });
  });

  afterEach(() => {
    fs.rmSync(work, { recursive: true, force: true });
  });

  it('drafts, builds, checks and then publishes a new release', () => {
    given();

    const result = cutRelease();

    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(calls('release', 'create')[0]).toContain('--draft');
    expect(calls('workflow', 'run')[0]).toContain(`commit=${COMMIT}`);
    expect(isPublished()).toBe(true);
  });

  it('finds the run it dispatched when the run list lags', () => {
    given({ listDelay: 3 });

    const result = cutRelease();

    expect(result.status).toBe(0);
    expect(calls('run', 'view')[0][2]).toBe('900');
    expect(isPublished()).toBe(true);
  });

  it('does not take another run for the one it dispatched', () => {
    given({
      listDelay: 2,
      runs: [
        buildRun({ databaseId: 803, displayTitle: `Build v9.9.90 at ${COMMIT}` }),
        buildRun({ databaseId: 802, event: 'release' }),
        buildRun({ databaseId: 801, conclusion: 'failure' }),
      ],
    });

    const result = cutRelease();

    expect(result.status).toBe(0);
    expect(calls('run', 'view').map((call) => call[2])).toEqual(['801', '900', '900']);
  });

  it('leaves the draft unpublished when the dispatched run never appears', () => {
    given({ listDelay: 1000 });

    const result = cutRelease();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Could not find the dispatched run');
    expect(isPublished()).toBe(false);
  });

  it('leaves the draft unpublished when the build fails', () => {
    given({ dispatchedConclusion: 'failure' });

    const result = cutRelease();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('actions/runs/900');
    expect(isPublished()).toBe(false);
  });

  it('leaves the draft unpublished when an asset is missing', () => {
    given({ dispatchedAssets: ASSETS.filter((name) => name !== 'game-ci-windows-x64.zip') });

    const result = cutRelease();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('MISSING: game-ci-windows-x64.zip');
    expect(isPublished()).toBe(false);
  });

  describe('with a draft of the tag', () => {
    const draft = (assets: Asset[] = []) => ({ isDraft: true, targetCommitish: COMMIT, assets });

    it('publishes the draft without building when its build succeeded', () => {
      given({ release: draft(uploaded(ASSETS)), runs: [buildRun()] });

      const result = cutRelease();

      expect(result.status).toBe(0);
      expect(calls('release', 'create')).toEqual([]);
      expect(calls('workflow', 'run')).toEqual([]);
      expect(isPublished()).toBe(true);
    });

    it('waits for a build that is still running', () => {
      given({ release: draft(), runs: [buildRun({ status: 'in_progress', conclusion: '' })] });

      const result = cutRelease();

      expect(result.status).toBe(0);
      expect(calls('workflow', 'run')).toEqual([]);
      expect(isPublished()).toBe(true);
    });

    it('builds again when the last build failed', () => {
      given({ release: draft(uploaded(ASSETS)), runs: [buildRun({ conclusion: 'failure' }), buildRun({ databaseId: 99 })] });

      const result = cutRelease();

      expect(result.status).toBe(0);
      expect(calls('workflow', 'run')).toHaveLength(1);
      expect(isPublished()).toBe(true);
    });

    it('builds again when an asset did not finish uploading', () => {
      const assets = [...uploaded(ASSETS.slice(1)), { name: ASSETS[0], state: 'starter' }];
      given({ release: draft(assets), runs: [buildRun()] });

      const result = cutRelease();

      expect(result.status).toBe(0);
      expect(calls('workflow', 'run')).toHaveLength(1);
    });

    it('applies the notes file it is given', () => {
      given({ release: draft(uploaded(ASSETS)), runs: [buildRun()] });

      cutRelease({ args: ['notes.md'] });

      expect(calls('release', 'edit')[0]).toEqual(expect.arrayContaining(['--notes-file', 'notes.md']));
    });

    it('refuses a draft of another commit', () => {
      given({ release: { ...draft(), targetCommitish: 'd'.repeat(40) } });

      const result = cutRelease();

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('d'.repeat(40));
      expect(calls('workflow', 'run')).toEqual([]);
    });
  });

  it('refuses a tag that is already published', () => {
    given({ release: { isDraft: false, targetCommitish: COMMIT, assets: uploaded(ASSETS) } });

    const result = cutRelease();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('already published');
    expect(calls('workflow', 'run')).toEqual([]);
  });

  it('stops when the release cannot be read, rather than drafting a second one', () => {
    given();

    const result = cutRelease({ failingCall: 'release view 1' });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('HTTP 502');
    expect(calls('release', 'create')).toEqual([]);
  });

  it('dispatches nothing when it cannot tell which builds came before', () => {
    given({ runs: [buildRun({ conclusion: 'failure' })] });

    const result = cutRelease({ failingCall: 'run list 2' });

    expect(result.status).toBe(1);
    expect(calls('workflow', 'run')).toEqual([]);
  });

  it('leaves the draft unpublished when the run cannot be read', () => {
    given();

    const result = cutRelease({ failingCall: 'run view 1' });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('rerun this script to continue');
    expect(isPublished()).toBe(false);
  });
});
