import { spawnSync } from "node:child_process";
import path from "node:path";
import { __dirname } from "../dependencies.ts";

/**
 * Set by `bun build --define` when the binary is compiled (build-cli.yml):
 * the release tag (`v0.1.80`, or `edge` for a build of main) and the commit.
 */
declare const GAME_CI_BUILD_RELEASE: string | undefined;
declare const GAME_CI_BUILD_COMMIT: string | undefined;

/** Which build of the CLI is running. Both are null for an unknown source checkout. */
export type CliBuild = {
  readonly release: string | null;
  readonly commit: string | null;
};

const SHORT_COMMIT = 12;

/** HEAD of the checkout this source runs from, or null outside a git checkout. */
const sourceCommit = (): string | null => {
  const result = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: path.dirname(__dirname),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });

  return result.status === 0 ? result.stdout.trim() : null;
};

export const CliBuild = {
  current: (): CliBuild => {
    const release = typeof GAME_CI_BUILD_RELEASE === "string" && GAME_CI_BUILD_RELEASE ? GAME_CI_BUILD_RELEASE : null;
    const commit = typeof GAME_CI_BUILD_COMMIT === "string" && GAME_CI_BUILD_COMMIT ? GAME_CI_BUILD_COMMIT : null;

    return release ? { release, commit } : { release: null, commit: commit ?? sourceCommit() };
  },

  describe: (build: CliBuild): string => {
    const name = build.release ?? "source checkout";

    return build.commit ? `${name} (commit ${build.commit.slice(0, SHORT_COMMIT)})` : name;
  },
} as const;
