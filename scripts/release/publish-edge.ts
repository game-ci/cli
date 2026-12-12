/**
 * Publishes a build of `main` to the rolling `edge` prerelease.
 *
 *   bun scripts/release/publish-edge.ts commit  <dir> <sha>
 *     Uploads the Linux archives in <dir> under per-commit names, with
 *     checksums-<sha>.txt. Never overwrites another commit's assets, so it
 *     needs no serialising.
 *
 *   bun scripts/release/publish-edge.ts rolling <sha>
 *     Finds the newest commit with per-commit assets (by git ancestry, so run
 *     from a checkout of main with full history), and unless `edge` already
 *     holds a newer commit, moves the tag there and replaces the
 *     rolling assets with that commit's build, downloaded from its run. Then
 *     deletes the per-commit assets of all but the newest EDGE_KEEP_COMMITS
 *     (default 100) commits.
 *
 * Needs GH_TOKEN with contents: write and actions: read, and GITHUB_REPOSITORY.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EdgeAssets, type ReleaseAsset } from './edge-assets';

const TAG = 'edge';
const PER_COMMIT_ARCHIVES = ['game-ci-linux-x64.tar.gz', 'game-ci-linux-arm64.tar.gz'];
const WORKFLOW = 'publish-edge.yml';

const fail = (message: string): never => {
  console.error(`publish-edge: ${message}`);
  process.exit(1);
};

const repo = process.env.GITHUB_REPOSITORY || fail('GITHUB_REPOSITORY is not set.');

const KEEP_COMMITS = (() => {
  try {
    return EdgeAssets.keepCommits(process.env.EDGE_KEEP_COMMITS);
  } catch (error) {
    return fail((error as Error).message);
  }
})();

type GhResult = { ok: boolean; stdout: string; stderr: string };

const gh = (...args: string[]): GhResult => {
  const result = spawnSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { ok: result.status === 0, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
};

const ghOrFail = (...args: string[]): string => {
  const result = gh(...args);
  if (!result.ok) fail(`gh ${args.slice(0, 3).join(' ')} failed: ${result.stderr.trim()}`);
  return result.stdout;
};

const sha256 = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

const checksumList = (files: string[]) =>
  files.map((file) => `${sha256(file)}  ${path.basename(file)}\n`).join('');

const notes = (commit: string) =>
  `Rolling build of \`main\`, currently at ${commit}. Not a release: it moves on every push.\n\n` +
  `Linux archives of the last ${KEEP_COMMITS} commits stay here as \`game-ci-linux-<arch>-<sha>.tar.gz\`, ` +
  `for remote build containers to download the build that matches their CLI.`;

const ensureRelease = (commit: string) => {
  if (gh('release', 'view', TAG, '--repo', repo, '--json', 'tagName').ok) return;

  console.log(`Creating the ${TAG} prerelease at ${commit}`);
  const created = gh(
    'release', 'create', TAG, '--repo', repo, '--prerelease', '--latest=false',
    '--target', commit, '--title', 'Edge', '--notes', notes(commit),
  );
  // A concurrent run may have created it first.
  if (!created.ok && !gh('release', 'view', TAG, '--repo', repo, '--json', 'tagName').ok) {
    fail(`could not create the ${TAG} release: ${created.stderr.trim()}`);
  }
};

const upload = (files: string[]) => {
  console.log(`Uploading ${files.map((file) => path.basename(file)).join(', ')}`);
  ghOrFail('release', 'upload', TAG, ...files, '--repo', repo, '--clobber');
};

const publishCommit = (dir: string, commit: string) => {
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-commit-'));
  try {
    const files = PER_COMMIT_ARCHIVES.map((name) => {
      const source = path.join(dir, name);
      if (!fs.existsSync(source)) fail(`${source} is missing.`);
      const target = path.join(staging, EdgeAssets.forCommit(name, commit));
      fs.copyFileSync(source, target);
      return target;
    });
    const checksums = path.join(staging, EdgeAssets.forCommit('checksums.txt', commit));
    fs.writeFileSync(checksums, checksumList(files));

    ensureRelease(commit);
    upload([...files, checksums]);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
};

/** Where `edge` points, or null when the tag does not exist yet. Any other failure stops the run. */
const edgeCommit = (): string | null => {
  const current = gh('api', `repos/${repo}/git/ref/tags/${TAG}`, '--jq', '.object.sha');
  if (current.ok) return current.stdout.trim();
  if (/HTTP 404|Not Found/.test(current.stderr)) return null;

  return fail(`could not read the ${TAG} tag: ${current.stderr.trim()}`);
};

/** Whether `older` is `newer` or one of its ancestors in this checkout; null when git does not know either. */
const isAncestor = (older: string, newer: string): boolean | null => {
  const result = spawnSync('git', ['merge-base', '--is-ancestor', older, newer], { stdio: 'ignore' });
  if (result.status === 0) return true;
  if (result.status === 1) return false;

  return null;
};

const moveTag = (commit: string) => {
  const moved = gh('api', '-X', 'PATCH', `repos/${repo}/git/refs/tags/${TAG}`, '-f', `sha=${commit}`, '-F', 'force=true');
  if (!moved.ok) ghOrFail('api', '-X', 'POST', `repos/${repo}/git/refs`, '-f', `ref=refs/tags/${TAG}`, '-f', `sha=${commit}`);
};

/** Every file of the build workflow's artifacts for `commit`, downloaded from its run. */
const downloadBuild = (commit: string, into: string): string[] => {
  const runId = ghOrFail(
    'run', 'list', '--repo', repo, '--workflow', WORKFLOW, '--commit', commit, '--branch', 'main',
    '--json', 'databaseId', '--jq', '.[0].databaseId',
  ).trim();
  if (!runId) fail(`no ${WORKFLOW} run found for ${commit}.`);
  console.log(`Downloading the build of ${commit} from run ${runId}`);
  ghOrFail('run', 'download', runId, '--repo', repo, '--dir', into, '--pattern', 'game-ci-*');

  return fs
    .readdirSync(into, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.startsWith('game-ci-') && EdgeAssets.commitOf(entry.name) === null)
    .map((entry) => path.join(entry.parentPath, entry.name))
    .sort((a, b) => path.basename(a).localeCompare(path.basename(b)));
};

const releaseAssets = (): (ReleaseAsset & { id: number })[] => {
  const releaseId = ghOrFail('api', `repos/${repo}/releases/tags/${TAG}`, '--jq', '.id').trim();
  const lines = ghOrFail(
    'api', '--paginate', `repos/${repo}/releases/${releaseId}/assets?per_page=100`,
    '--jq', '.[] | [.id, .name, .created_at] | @tsv',
  );

  return lines
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [id, name, createdAt] = line.split('\t');
      return { id: Number(id), name, createdAt };
    });
};

const prune = (assets: (ReleaseAsset & { id: number })[]) => {
  const stale = new Set(EdgeAssets.stale(assets, KEEP_COMMITS));
  for (const asset of assets.filter((candidate) => stale.has(candidate.name))) {
    console.log(`Deleting ${asset.name}`);
    ghOrFail('api', '-X', 'DELETE', `repos/${repo}/releases/assets/${asset.id}`);
  }
  console.log(`Kept per-commit assets of the newest ${KEEP_COMMITS} commits; deleted ${stale.size} stale assets.`);
};

/**
 * Publishes the newest commit whose per-commit assets are up, not
 * necessarily the one that started this run: GitHub keeps one waiting job
 * per concurrency group, so a newer commit's rolling job can be replaced by
 * an older one's that finished building later. Whichever runs publishes the
 * newest build there is.
 */
const publishRolling = (commit: string) => {
  ensureRelease(commit);
  const assets = releaseAssets();
  const published = [...new Set(assets.map((asset) => EdgeAssets.commitOf(asset.name)).filter((sha) => sha !== null))];
  const target = EdgeAssets.newest(published, isAncestor) ?? fail('no published commit is known to this checkout.');
  const current = edgeCommit();
  console.log(`Newest published commit: ${target}; ${TAG} is at ${current ?? '(no tag yet)'}.`);

  // Only a strictly newer edge is left alone: at the target itself, the
  // rolling assets may be missing (the commit job creates the tag; an upload
  // may have failed after the tag moved), and uploading them again is safe.
  if (current && current !== target && isAncestor(target, current)) {
    console.log(`Leaving the rolling assets alone: ${TAG} already holds a newer commit.`);
  } else {
    const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-rolling-'));
    try {
      const files = downloadBuild(target, staging);
      if (files.length === 0) fail(`the build of ${target} has no game-ci-* assets.`);
      const checksums = path.join(staging, 'checksums.txt');
      fs.writeFileSync(checksums, checksumList(files));

      moveTag(target);
      upload([...files, checksums]);
      ghOrFail('release', 'edit', TAG, '--repo', repo, '--prerelease', '--latest=false', '--notes', notes(target));
      console.log(`${TAG} now holds ${target}.`);
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }
  prune(assets);
};

const [mode, ...args] = process.argv.slice(2);
const commit = args.at(-1) ?? '';
if (!/^[0-9a-f]{40}$/.test(commit)) fail(`expected a full commit SHA, got '${commit}'.`);

if (mode === 'commit' && args.length === 2) publishCommit(args[0], commit);
else if (mode === 'rolling' && args.length === 1) publishRolling(commit);
else fail('usage: publish-edge.ts commit <dir> <sha> | rolling <sha>');
