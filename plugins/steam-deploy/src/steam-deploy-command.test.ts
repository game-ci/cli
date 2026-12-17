import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SteamDeployCommand } from "./steam-deploy-command";
import type { SteamCmdParseResult } from "./parse-steamcmd-output";
import type { CommitVerdict, SteamBuildLookup } from "./steam-build-verifier";

describe("SteamDeployCommand fileMapping/fileProperty parsing", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "steam-deploy-command-test-"));
    process.env.STEAM_USERNAME = "u";
    process.env.STEAM_PASSWORD = "p";
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
    delete process.env.STEAM_USERNAME;
    delete process.env.STEAM_PASSWORD;
  });

  async function runAndReadPrimaryDepotVdf(fileMapping?: string[], fileProperty?: string[]) {
    const command = new SteamDeployCommand();
    try {
      await command.execute({
        buildPath: tempDir,
        appId: "999",
        depotId: "1000",
        mode: "local",
        steamCmdPath: path.join(tempDir, "does-not-exist.sh"),
        fileMapping,
        fileProperty,
      });
    } catch {
      // steamcmd isn't actually available in this test env - execute()
      // throws after the VDF files are already written, which is all these
      // tests need.
    }
    return fs.readFileSync(path.join(tempDir, "depot_build_1000.vdf"), "utf8");
  }

  it("writes multiple FileMapping blocks from --fileMapping entries", async () => {
    const vdf = await runAndReadPrimaryDepotVdf(["bin/*=executables/", "docs/*=documentation/"]);

    expect(vdf.split('"FileMapping"').length - 1).toBe(2);
    expect(vdf).toContain('"LocalPath"\t"bin/*"');
    expect(vdf).toContain('"DepotPath"\t"executables/"');
    expect(vdf).toContain('"LocalPath"\t"docs/*"');
    expect(vdf).toContain('"DepotPath"\t"documentation/"');
  });

  it("writes FileProperties blocks from --fileProperty entries", async () => {
    const vdf = await runAndReadPrimaryDepotVdf(undefined, ["bin/config.cfg=userconfig"]);

    expect(vdf).toContain('"FileProperties"');
    expect(vdf).toContain('"LocalPath"\t"bin/config.cfg"');
    expect(vdf).toContain('"Attributes"\t"userconfig"');
  });

  it("throws a clear error for a malformed --fileMapping entry", async () => {
    const command = new SteamDeployCommand();
    await expect(
      command.execute({
        buildPath: tempDir,
        appId: "999",
        depotId: "1000",
        mode: "local",
        steamCmdPath: path.join(tempDir, "does-not-exist.sh"),
        fileMapping: ["no-equals-sign"],
      }),
    ).rejects.toThrow(/Invalid --fileMapping/);
  });

  it("throws a clear error for a malformed --fileProperty entry", async () => {
    const command = new SteamDeployCommand();
    await expect(
      command.execute({
        buildPath: tempDir,
        appId: "999",
        depotId: "1000",
        mode: "local",
        steamCmdPath: path.join(tempDir, "does-not-exist.sh"),
        fileProperty: ["bin/config.cfg=notarealattribute"],
      }),
    ).rejects.toThrow(/Invalid --fileProperty/);
  });
});

describe("SteamDeployCommand when SteamCMD cannot confirm the commit", () => {
  const COMMIT_FAILURE: SteamCmdParseResult = {
    success: false,
    buildId: "",
    failureReason: "SteamCMD could not confirm the build commit for AppID 999.",
    commitUnconfirmed: true,
  };
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "steam-deploy-verify-test-"));
    process.env.STEAM_USERNAME = "u";
    process.env.STEAM_PASSWORD = "p";
    process.env.STEAM_WEB_API_KEY = "publisher-key";
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
    delete process.env.STEAM_USERNAME;
    delete process.env.STEAM_PASSWORD;
    delete process.env.STEAM_WEB_API_KEY;
  });

  function deploy(result: SteamCmdParseResult, verdict: CommitVerdict, branch = "default") {
    const lookups: SteamBuildLookup[] = [];
    const keys: string[] = [];
    const warnings: string[] = [];
    const command = new SteamDeployCommand({
      runner: { run: async () => result },
      createVerifier: (apiKey) => {
        keys.push(apiKey);
        return {
          verify: async (lookup) => {
            lookups.push(lookup);
            return verdict;
          },
        };
      },
      warn: (message) => warnings.push(message),
    });
    const outcome = command.execute({
      buildPath: tempDir,
      appId: "999",
      depotId: "1000",
      mode: "local",
      branch,
      description: "release 1.2.3",
    });
    const manifest = () => fs.readFileSync(path.join(tempDir, "manifest.vdf"), "utf8");
    return { outcome, lookups, keys, warnings, manifest };
  }

  it("writes a run marker into the build description and looks for it", async () => {
    const { outcome, lookups, keys, manifest } = deploy(COMMIT_FAILURE, {
      kind: "registered",
      buildId: "101",
      branch: "not-checked",
    });

    await outcome;

    const desc = /"desc" "release 1\.2\.3 (\[game-ci [0-9a-f]{16}\])"/.exec(manifest());
    expect(desc).not.toBeNull();
    expect(lookups).toEqual([{ appId: "999", marker: desc![1], branch: "default" }]);
    expect(keys).toEqual(["publisher-key"]);
  });

  it("succeeds with a warning when Steam registered the build", async () => {
    const { outcome, warnings } = deploy(COMMIT_FAILURE, { kind: "registered", buildId: "101", branch: "not-checked" });

    await expect(outcome).resolves.toBe(true);
    expect(warnings.join("\n")).toContain("BuildID 101");
  });

  it("succeeds with a warning when the build is live on the beta branch", async () => {
    const { outcome, warnings } = deploy(COMMIT_FAILURE, { kind: "registered", buildId: "101", branch: "live" }, "beta");

    await expect(outcome).resolves.toBe(true);
    expect(warnings.join("\n")).toContain('live on branch "beta"');
  });

  it("fails without a retry hint when the build registered but the branch points elsewhere", async () => {
    const { outcome } = deploy(
      COMMIT_FAILURE,
      { kind: "registered", buildId: "101", branch: "not-live", liveBuildId: "90" },
      "beta",
    );

    await expect(outcome).rejects.toThrow(/BuildID 101.*"beta" points at BuildID 90.*instead of retrying/);
  });

  it("fails naming the problem when the branch could not be read", async () => {
    const { outcome } = deploy(
      COMMIT_FAILURE,
      { kind: "registered", buildId: "101", branch: "unknown", reason: "GetAppBetas answered HTTP 500" },
      "beta",
    );

    await expect(outcome).rejects.toThrow(/BuildID 101.*GetAppBetas answered HTTP 500/);
  });

  it("fails as before when Steam lists no build from this run", async () => {
    const { outcome } = deploy(COMMIT_FAILURE, { kind: "not-found" });

    await expect(outcome).rejects.toThrow(/could not confirm the build commit.*no build with this run's marker/);
  });

  it("fails with both reasons when Steam could not be asked", async () => {
    const { outcome } = deploy(COMMIT_FAILURE, { kind: "unverifiable", reason: "Steam refused STEAM_WEB_API_KEY" });

    await expect(outcome).rejects.toThrow(/could not confirm the build commit.*Steam refused STEAM_WEB_API_KEY/);
  });

  it("does not ask Steam about any other failure", async () => {
    const { outcome, lookups } = deploy(
      { success: false, buildId: "", failureReason: "login failed", commitUnconfirmed: false },
      { kind: "registered", buildId: "101", branch: "not-checked" },
    );

    await expect(outcome).rejects.toThrow("Steam deployment failed: login failed");
    expect(lookups).toEqual([]);
  });

  it("leaves the description alone and asks nothing without a key", async () => {
    delete process.env.STEAM_WEB_API_KEY;
    const { outcome, lookups, manifest } = deploy(COMMIT_FAILURE, {
      kind: "registered",
      buildId: "101",
      branch: "not-checked",
    });

    await expect(outcome).rejects.toThrow(/could not confirm the build commit/);
    expect(manifest()).toContain('"desc" "release 1.2.3"');
    expect(lookups).toEqual([]);
  });
});
