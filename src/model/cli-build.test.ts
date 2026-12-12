import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { CliBuild } from "./cli-build.ts";

const COMMIT = "0e0fce6a1b2c3d4e5f60718293a4b5c6d7e8f901";
const repoRoot = path.resolve(import.meta.dirname, "..", "..");

describe("CliBuild", () => {
  describe("describe", () => {
    it("names a release with the commit it was built from", () => {
      expect(CliBuild.describe({ release: "v0.1.80", commit: COMMIT })).toBe("v0.1.80 (commit 0e0fce6a1b2c)");
    });

    it("names an edge build the same way", () => {
      expect(CliBuild.describe({ release: "edge", commit: COMMIT })).toBe("edge (commit 0e0fce6a1b2c)");
    });

    it("calls an unreleased run a source checkout, with its commit", () => {
      expect(CliBuild.describe({ release: null, commit: COMMIT })).toBe("source checkout (commit 0e0fce6a1b2c)");
    });

    it("says so when even the commit is unknown", () => {
      expect(CliBuild.describe({ release: null, commit: null })).toBe("source checkout");
    });
  });

  describe("current", () => {
    it("reads a source checkout's commit from git", () => {
      const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).stdout.trim();

      expect(CliBuild.current()).toEqual({ release: null, commit: head });
    });
  });
});

describe("game-ci --version", () => {
  it("reports the build rather than package.json's version", () => {
    const result = spawnSync(process.execPath, [path.join(repoRoot, "src", "index.ts"), "--version"], {
      cwd: repoRoot,
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(CliBuild.describe(CliBuild.current()));
  });
});
