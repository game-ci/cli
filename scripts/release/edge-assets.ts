/**
 * Naming and retention for the rolling `edge` prerelease, which carries the
 * latest build of `main` under the release's usual asset names, plus the
 * Linux archives of recent commits under names that end in the commit SHA.
 * Remote build containers download the per-commit archive matching the CLI
 * that dispatched them.
 */
export type ReleaseAsset = {
  readonly name: string;
  /** ISO 8601, as the GitHub API reports `created_at`. */
  readonly createdAt: string;
};

const FULL_SHA = /^[0-9a-f]{40}$/;
const PER_COMMIT = /-([0-9a-f]{40})\./;

/** Splits off the extension, counting `.tar.gz` as one. */
const splitExtension = (name: string): [string, string] => {
  const match = name.match(/^(.*?)((?:\.tar)?\.[^.]+)$/);

  return match ? [match[1], match[2]] : [name, ''];
};

const DEFAULT_KEEP_COMMITS = 100;

export const EdgeAssets = {
  /**
   * How many commits keep their per-commit assets. Anything but a positive
   * whole number is refused: slice(0, NaN) keeps nothing, so a typo would
   * delete every per-commit asset, the current commit's included.
   */
  keepCommits: (configured: string | undefined): number => {
    if (configured === undefined) return DEFAULT_KEEP_COMMITS;
    if (!/^[1-9][0-9]*$/.test(configured)) {
      throw new Error(`EDGE_KEEP_COMMITS must be a positive whole number, got '${configured}'.`);
    }

    return Number(configured);
  },

  /**
   * The commit all the others lead to. isAncestor answers whether the first
   * commit is the second or one of its ancestors, or null when git does not
   * know one of them; unknown commits are skipped.
   */
  newest: (commits: readonly string[], isAncestor: (older: string, newer: string) => boolean | null): string | null => {
    let newest: string | null = null;
    for (const commit of commits) {
      if (isAncestor(commit, commit) === null) continue;
      if (newest === null || isAncestor(newest, commit)) newest = commit;
    }

    return newest;
  },

  forCommit: (assetName: string, commit: string): string => {
    if (!FULL_SHA.test(commit)) throw new Error(`Expected a full commit SHA, got '${commit}'.`);
    const [stem, extension] = splitExtension(assetName);

    return `${stem}-${commit}${extension}`;
  },

  commitOf: (assetName: string): string | null => assetName.match(PER_COMMIT)?.[1] ?? null,

  /** Per-commit assets of every commit but the `keepCommits` most recently uploaded. */
  stale: (assets: readonly ReleaseAsset[], keepCommits: number): string[] => {
    const newestUpload = new Map<string, string>();
    for (const asset of assets) {
      const commit = EdgeAssets.commitOf(asset.name);
      if (!commit) continue;
      const known = newestUpload.get(commit);
      if (!known || asset.createdAt > known) newestUpload.set(commit, asset.createdAt);
    }

    const kept = new Set(
      [...newestUpload.entries()]
        .sort(([, a], [, b]) => b.localeCompare(a))
        .slice(0, keepCommits)
        .map(([commit]) => commit),
    );

    return assets
      .filter((asset) => {
        const commit = EdgeAssets.commitOf(asset.name);
        return commit !== null && !kept.has(commit);
      })
      .map((asset) => asset.name);
  },
} as const;
