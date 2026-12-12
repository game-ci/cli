/**
 * Publishes a build of `main` to the rolling `edge` prerelease.
 *
 *   bun scripts/release/publish-edge.ts commit  <dir> <sha>
 *     Uploads the Linux archives in <dir> under per-commit names, with
 *     checksums-<sha>.txt. Never overwrites another commit's assets, so it
 *     needs no serialising.
 *
 *   bun scripts/release/publish-edge.ts rolling <dir> <sha>
 *     Moves the `edge` tag to <sha> and replaces the rolling assets with every
 *     file in <dir>, unless `edge` already holds a newer commit; then deletes
 *     the per-commit assets of all but the newest EDGE_KEEP_COMMITS commits.
 *
 * Needs GH_TOKEN with contents: write, and GITHUB_REPOSITORY.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EdgeAssets, type ReleaseAsset } from './edge-assets';

const TAG = 'edge';
const PER_COMMIT_ARCHIVES = ['game-ci-linux-x64.tar.gz', 'game-ci-linux-arm64.tar.gz'];
const KEEP_COMMITS = Number(process.env.EDGE_KEEP_COMMITS || 100);

const fail = (message: string): never => {
  console.error(`publish-edge: ${message}`);
  process.exit(1);
};

const repo = process.env.GITHUB_REPOSITORY || fail('GITHUB_REPOSITORY is not set.');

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

/** Whether `edge` already points at a commit this one does not descend from. */
const edgeIsNewer = (commit: string): boolean => {
  const current = gh('api', `repos/${repo}/git/ref/tags/${TAG}`, '--jq', '.object.sha');
  if (!current.ok) return false;
  const edgeCommit = current.stdout.trim();
  const status = ghOrFail('api', `repos/${repo}/compare/${edgeCommit}...${commit}`, '--jq', '.status').trim();
  console.log(`${TAG} is at ${edgeCommit}; ${commit} is ${status} of it.`);

  return status === 'behind';
};

const moveTag = (commit: string) => {
  const moved = gh('api', '-X', 'PATCH', `repos/${repo}/git/refs/tags/${TAG}`, '-f', `sha=${commit}`, '-F', 'force=true');
  if (!moved.ok) ghOrFail('api', '-X', 'POST', `repos/${repo}/git/refs`, '-f', `ref=refs/tags/${TAG}`, '-f', `sha=${commit}`);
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

const prune = () => {
  const assets = releaseAssets();
  const stale = new Set(EdgeAssets.stale(assets, KEEP_COMMITS));
  for (const asset of assets.filter((candidate) => stale.has(candidate.name))) {
    console.log(`Deleting ${asset.name}`);
    ghOrFail('api', '-X', 'DELETE', `repos/${repo}/releases/assets/${asset.id}`);
  }
  console.log(`Kept per-commit assets of the newest ${KEEP_COMMITS} commits; deleted ${stale.size} stale assets.`);
};

const publishRolling = (dir: string, commit: string) => {
  ensureRelease(commit);
  if (edgeIsNewer(commit)) {
    console.log(`Leaving the rolling assets alone: ${TAG} already holds a newer commit.`);
  } else {
    const files = fs
      .readdirSync(dir)
      .filter((name) => name.startsWith('game-ci-') && EdgeAssets.commitOf(name) === null)
      .sort()
      .map((name) => path.join(dir, name));
    if (files.length === 0) fail(`no game-ci-* assets in ${dir}.`);
    const checksums = path.join(dir, 'checksums.txt');
    fs.writeFileSync(checksums, checksumList(files));

    moveTag(commit);
    upload([...files, checksums]);
    ghOrFail('release', 'edit', TAG, '--repo', repo, '--prerelease', '--latest=false', '--notes', notes(commit));
    console.log(`${TAG} now holds ${commit}.`);
  }
  prune();
};

const [mode, dir, commit] = process.argv.slice(2);
if (!dir || !commit) fail('usage: publish-edge.ts commit|rolling <dir> <sha>');
if (!/^[0-9a-f]{40}$/.test(commit)) fail(`expected a full commit SHA, got '${commit}'.`);

if (mode === 'commit') publishCommit(dir, commit);
else if (mode === 'rolling') publishRolling(dir, commit);
else fail(`unknown mode '${mode}'; expected commit or rolling.`);
