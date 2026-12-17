import * as fs from "node:fs";
import * as path from "node:path";
import { generateAppVdf, generateDepotVdf, type FileMappingOption, type FilePropertyOption } from "./vdf-generator";
import { SteamCmdRunner, resolveUseDocker, type RunSteamCmdOptions } from "./steamcmd-runner";
import type { SteamCmdParseResult } from "./parse-steamcmd-output";
import {
  SteamBuildVerifier,
  createRunMarker,
  type CommitVerdict,
  type SteamBuildLookup,
} from "./steam-build-verifier";

const MAX_EXTRA_DEPOTS = 9;

export interface SteamDeployOptions {
  buildPath?: string;
  appId?: string;
  depotId?: string;
  branch?: string;
  description?: string;
  mode?: string;
  steamCmdPath?: string;
  steamConfigDir?: string;
  extraExclusions?: string;
  debugBranch?: boolean;
  /**
   * When additional depots are used (depotNPath), the first extra depot ID
   * defaults to depotId+1, depotId+2, ... . Set this to override where that
   * sequence starts - matches steam-deploy's own firstDepotIdOverride input.
   */
  firstDepotIdOverride?: string;
  /** Do not build the primary --depotId depot; useful when only extra depots are configured. */
  skipPrimaryDepot?: boolean;
  depotPath?: string;
  depotInstallScriptPath?: string;
  /** Each entry "localPath=depotPath" - replaces the primary depot's single depotPath mapping with explicit FileMapping blocks. */
  fileMapping?: string[];
  /** Each entry "localPath=userconfig" or "localPath=versionedconfig" - marks files on the primary depot as user-modifiable/versioned config. */
  fileProperty?: string[];
  [key: string]: unknown;
}

export interface SteamDeployDependencies {
  runner?: { run(options: RunSteamCmdOptions): Promise<SteamCmdParseResult> };
  createVerifier?: (apiKey: string) => { verify(lookup: SteamBuildLookup): Promise<CommitVerdict> };
  warn?: (message: string) => void;
}

interface YargsLike {
  option: (name: string, config: Record<string, unknown>) => YargsLike;
}

export class SteamDeployCommand {
  public readonly name = "Deploy steam";

  private readonly runner: NonNullable<SteamDeployDependencies["runner"]>;
  private readonly createVerifier: NonNullable<SteamDeployDependencies["createVerifier"]>;
  private readonly warn: NonNullable<SteamDeployDependencies["warn"]>;

  constructor(dependencies: SteamDeployDependencies = {}) {
    this.runner = dependencies.runner ?? new SteamCmdRunner();
    this.createVerifier = dependencies.createVerifier ?? ((apiKey) => new SteamBuildVerifier(apiKey));
    this.warn = dependencies.warn ?? ((message) => console.warn(message));
  }

  public async configureOptions(yargs: YargsLike): Promise<void> {
    yargs
      .option("appId", {
        describe: "Steam App ID",
        type: "string",
        demandOption: true,
      })
      .option("depotId", {
        describe: "Steam Depot ID",
        type: "string",
        demandOption: true,
      })
      .option("branch", {
        describe: 'Steam branch to publish to (SteamCMD\'s "setlive" field)',
        type: "string",
        default: "default",
      })
      .option("description", {
        describe:
          "Build description shown in the Steam build history. Defaults to the branch name and current timestamp.",
        type: "string",
      })
      .option("mode", {
        describe: "How to run steamcmd: auto (default), local, or docker",
        type: "string",
        default: "auto",
      })
      .option("steamCmdPath", {
        describe: "Explicit path to the steamcmd executable. Recommended for CI determinism; skips auto-detection.",
        type: "string",
      })
      .option("steamConfigDir", {
        describe:
          "Host directory containing Steam's config.vdf, mounted into the container in docker mode so login sessions persist.",
        type: "string",
      })
      .option("extraExclusions", {
        describe:
          "Comma-separated extra file-exclusion glob patterns for the depot, beyond the built-in defaults (logs, generated SteamCMD manifests, and debug files).",
        type: "string",
      })
      .option("debugBranch", {
        describe: "Ship debug symbols (*.pdb, Burst debug/backup folders) instead of excluding them.",
        type: "boolean",
        default: false,
      })
      .option("firstDepotIdOverride", {
        describe:
          "Depot ID to start numbering extra depots (depot1Path..depot9Path) from. Defaults to depotId+1, depotId+2, ...",
        type: "string",
      })
      .option("skipPrimaryDepot", {
        describe: "Do not include the primary --depotId depot in this app build.",
        type: "boolean",
        default: false,
      })
      .option("depotPath", {
        describe: "Path (relative to the build) mapped by the primary --depotId depot. Defaults to the whole build.",
        type: "string",
      })
      .option("depotInstallScriptPath", {
        describe: "Install script (relative to the primary depot's content) to run after it installs.",
        type: "string",
      })
      .option("fileMapping", {
        describe:
          'One or more explicit FileMapping blocks for the primary depot, each "localPath=depotPath" (e.g. "bin/*=executables/"). Repeatable. Overrides --depotPath when set - use this instead when a depot needs more than one mapping.',
        type: "string",
        array: true,
      })
      .option("fileProperty", {
        describe:
          'Marks a file on the primary depot as user-modifiable config, each "localPath=userconfig" or "localPath=versionedconfig". Repeatable.',
        type: "string",
        array: true,
      });

    for (let index = 1; index <= MAX_EXTRA_DEPOTS; index++) {
      yargs
        .option(`depot${index}Id`, {
          describe: `Explicit Steam depot ID for extra depot #${index}. Defaults to depotId+${index} (or firstDepotIdOverride+${index - 1}).`,
          type: "string",
        })
        .option(`depot${index}Path`, {
          describe: `Path (relative to the build) mapped by extra depot #${index}, beyond the primary --depotId depot.`,
          type: "string",
        })
        .option(`depot${index}InstallScriptPath`, {
          describe: `Install script (relative to extra depot #${index}'s content) to run after it installs.`,
          type: "string",
        });
    }
  }

  public async execute(options: SteamDeployOptions): Promise<boolean> {
    const buildPath = options.buildPath;
    if (!buildPath) {
      throw new Error("A build path is required: game-ci deploy steam <buildPath>");
    }
    if (!fs.existsSync(buildPath)) {
      throw new Error(`Build path does not exist: ${buildPath}`);
    }

    const username = process.env.STEAM_USERNAME;
    const password = process.env.STEAM_PASSWORD;
    const totp = process.env.STEAM_TOTP;
    const configVdfBase64 = process.env.STEAM_CONFIG_VDF_BASE64;
    if (!username) {
      throw new Error(
        "STEAM_USERNAME must be set as an environment variable (never as a CLI argument - argv can leak through process listings).",
      );
    }
    // Password is required unless a configVdf (a session already authorized
    // outside CI) or a TOTP code is given - matches the old standalone
    // game-ci/steam-deploy action's own behavior.
    if (!password && !totp && !configVdfBase64) {
      throw new Error(
        "STEAM_PASSWORD must be set as an environment variable, unless STEAM_TOTP or STEAM_CONFIG_VDF_BASE64 is set (never as a CLI argument - argv can leak through process listings).",
      );
    }

    const appId = options.appId!;
    const depotId = options.depotId!;
    if (!/^\d+$/.test(depotId)) {
      throw new Error(`Invalid Steam depot ID "${depotId}": depot IDs must contain digits only.`);
    }
    if (options.firstDepotIdOverride && !/^\d+$/.test(options.firstDepotIdOverride)) {
      throw new Error(
        `Invalid first depot ID override "${options.firstDepotIdOverride}": depot IDs must contain digits only.`,
      );
    }
    const branch = options.branch ?? "default";
    // A publisher key lets the deploy ask Steam about a commit SteamCMD could
    // not confirm; the run marker is how Steam's build history names this run.
    const webApiKey = process.env.STEAM_WEB_API_KEY?.trim() || undefined;
    const runMarker = webApiKey ? createRunMarker() : undefined;
    const baseDescription = options.description ?? `${branch} build ${new Date().toISOString()}`;
    const description = runMarker ? `${baseDescription} ${runMarker}` : baseDescription;
    const mode = (options.mode ?? "auto") as "auto" | "local" | "docker";
    const extraExclusions = options.extraExclusions
      ? options.extraExclusions.split(",").map((s) => s.trim())
      : undefined;
    const includeDebugSymbols = options.debugBranch ?? false;
    const fileMappings = this.parseFileMappings(options.fileMapping);
    const fileProperties = this.parseFileProperties(options.fileProperty);
    const skipPrimaryDepot = options.skipPrimaryDepot ?? false;

    if (
      skipPrimaryDepot &&
      (options.depotPath || options.depotInstallScriptPath || fileMappings || fileProperties || extraExclusions)
    ) {
      throw new Error(
        "--skipPrimaryDepot cannot be combined with --depotPath, --depotInstallScriptPath, --fileMapping, --fileProperty, or --extraExclusions.",
      );
    }

    const absoluteBuildPath = path.resolve(buildPath);
    const contentRoot = resolveUseDocker(mode, options.steamCmdPath) ? "/build" : absoluteBuildPath.replace(/\\/g, "/");

    const extraDepots = this.collectExtraDepots(options, depotId);
    const primaryLocalPath = options.depotPath ? `./${options.depotPath.replace(/^\.?\/*/, "")}/*` : undefined;
    const allDepots = [
      ...(skipPrimaryDepot
        ? []
        : [{ depotId, localPath: primaryLocalPath, installScript: options.depotInstallScriptPath, isPrimary: true }]),
      ...extraDepots.map((depot) => ({ ...depot, isPrimary: false })),
    ];

    if (allDepots.length === 0) {
      throw new Error("At least one depot path must be configured when --skipPrimaryDepot is set.");
    }

    const configuredDepotIds = new Set<string>();
    for (const depot of allDepots) {
      if (!/^\d+$/.test(depot.depotId)) {
        throw new Error(`Invalid Steam depot ID "${depot.depotId}": depot IDs must contain digits only.`);
      }
      if (configuredDepotIds.has(depot.depotId)) {
        throw new Error(`Duplicate Steam depot ID "${depot.depotId}" in this app build.`);
      }
      configuredDepotIds.add(depot.depotId);
    }

    const depotEntries = allDepots.map((depot) => ({
      depotId: depot.depotId,
      vdfFileName: `depot_build_${depot.depotId}.vdf`,
    }));

    for (const depot of allDepots) {
      const depotVdf = generateDepotVdf({
        depotId: depot.depotId,
        localPath: depot.localPath,
        fileMappings: depot.isPrimary ? fileMappings : undefined,
        fileProperties: depot.isPrimary ? fileProperties : undefined,
        installScript: depot.installScript,
        extraExclusions: depot.isPrimary ? extraExclusions : undefined,
        includeDebugSymbols,
      });
      fs.writeFileSync(path.join(absoluteBuildPath, `depot_build_${depot.depotId}.vdf`), depotVdf, "utf8");
    }

    const appVdf = generateAppVdf({ appId, depots: depotEntries, branch, description })
      // generateAppVdf's contentroot/buildoutput default to "./" - override to
      // the path the running steamcmd process will actually see (an absolute
      // host path for local mode, or the container mount point for docker).
      .replace('"contentroot" "./"', `"contentroot" "${contentRoot}"`)
      .replace('"buildoutput" "./"', `"buildoutput" "${contentRoot}"`);

    fs.writeFileSync(path.join(absoluteBuildPath, "manifest.vdf"), appVdf, "utf8");

    const depotIdList = depotEntries.map((d) => d.depotId).join(", ");
    console.log(`Deploying ${absoluteBuildPath} to Steam app ${appId}, depot(s) ${depotIdList}, branch "${branch}"`);

    // Steam Guard TOTP and a pre-authorized config.vdf are both credentials -
    // env vars only, never CLI arguments (argv can leak through process listings).
    const result = await this.runner.run({
      buildDir: absoluteBuildPath,
      username,
      password,
      mode,
      steamCmdPath: options.steamCmdPath,
      steamConfigDir: options.steamConfigDir,
      totp,
      configVdfBase64,
    });

    if (!result.success) {
      if (result.commitUnconfirmed && webApiKey && runMarker) {
        const verdict = await this.createVerifier(webApiKey).verify({ appId, marker: runMarker, branch });
        return this.settleUnconfirmedCommit(result.failureReason ?? "", verdict, branch, runMarker);
      }
      throw new Error(`Steam deployment failed: ${result.failureReason}`);
    }

    if (result.buildId) {
      console.log(`Steam deployment succeeded. BuildID: ${result.buildId}`);
    } else {
      console.log("Steam deployment succeeded (no BuildID found in output).");
    }

    return true;
  }

  /**
   * Decides a deploy SteamCMD reported as an unconfirmed commit from what
   * Steam itself lists. A registered build must not be uploaded again, so
   * every failure from here on says what to do instead of retrying.
   */
  private settleUnconfirmedCommit(
    steamCmdReason: string,
    verdict: CommitVerdict,
    branch: string,
    runMarker: string,
  ): boolean {
    if (verdict.kind === "not-found") {
      throw new Error(
        `Steam deployment failed: ${steamCmdReason} Steam's build history lists no build with this run's marker ${runMarker}.`,
      );
    }
    if (verdict.kind === "unverifiable") {
      throw new Error(
        `Steam deployment failed: ${steamCmdReason} Could not ask Steam whether the build registered: ${verdict.reason}`,
      );
    }

    const registered = `Steam registered this run's build as BuildID ${verdict.buildId}`;
    const instead = `Set BuildID ${verdict.buildId} live on "${branch}" in the Steamworks build manager instead of retrying, which would upload a duplicate.`;
    if (verdict.branch === "not-live") {
      const pointsAt = verdict.liveBuildId ? `BuildID ${verdict.liveBuildId}` : "no build";
      throw new Error(`Steam deployment failed: ${registered}, but branch "${branch}" points at ${pointsAt}. ${instead}`);
    }
    if (verdict.branch === "unknown") {
      throw new Error(
        `Steam deployment failed: ${registered}, but its branch "${branch}" could not be read: ${verdict.reason}. ${instead}`,
      );
    }

    const live = verdict.branch === "live" ? `, live on branch "${branch}"` : "";
    this.warn(
      `[game-ci] WARNING: SteamCMD reported a failure, but ${registered}${live}, so the deploy succeeded. SteamCMD said: ${steamCmdReason}`,
    );
    console.log(`Steam deployment succeeded. BuildID: ${verdict.buildId}`);
    return true;
  }

  /** Parses --fileMapping "localPath=depotPath" entries. Throws on a malformed entry rather than silently dropping it. */
  private parseFileMappings(entries?: string[]): FileMappingOption[] | undefined {
    if (!entries || entries.length === 0) return undefined;

    return entries.map((entry) => {
      const separatorIndex = entry.indexOf("=");
      if (separatorIndex <= 0) {
        throw new Error(`Invalid --fileMapping "${entry}": expected "localPath=depotPath".`);
      }
      return {
        localPath: entry.slice(0, separatorIndex),
        depotPath: entry.slice(separatorIndex + 1),
      };
    });
  }

  /** Parses --fileProperty "localPath=userconfig|versionedconfig" entries. Throws on a malformed entry rather than silently dropping it. */
  private parseFileProperties(entries?: string[]): FilePropertyOption[] | undefined {
    if (!entries || entries.length === 0) return undefined;

    return entries.map((entry) => {
      const separatorIndex = entry.indexOf("=");
      const attribute = separatorIndex >= 0 ? entry.slice(separatorIndex + 1) : "";
      if (separatorIndex <= 0 || (attribute !== "userconfig" && attribute !== "versionedconfig")) {
        throw new Error(
          `Invalid --fileProperty "${entry}": expected "localPath=userconfig" or "localPath=versionedconfig".`,
        );
      }
      return { localPath: entry.slice(0, separatorIndex), attribute };
    });
  }

  /**
   * Reads depot1Path..depot9Path (+ matching depot{n}InstallScriptPath) and
   * assigns each its explicit depotNId when supplied, otherwise deriving its
   * ID from its slot (so unset slots do not renumber later depots).
   */
  private collectExtraDepots(
    options: SteamDeployOptions,
    primaryDepotId: string,
  ): Array<{ depotId: string; localPath: string; installScript?: string }> {
    const firstExtraId = options.firstDepotIdOverride
      ? Number.parseInt(options.firstDepotIdOverride, 10)
      : Number.parseInt(primaryDepotId, 10) + 1;

    const extras: Array<{ depotId: string; localPath: string; installScript?: string }> = [];
    for (let index = 1; index <= MAX_EXTRA_DEPOTS; index++) {
      const localPath = options[`depot${index}Path`] as string | undefined;
      const explicitDepotId = options[`depot${index}Id`] as string | undefined;
      if (!localPath) {
        if (explicitDepotId) {
          throw new Error(`--depot${index}Id requires --depot${index}Path.`);
        }
        continue;
      }

      extras.push({
        depotId: explicitDepotId ?? String(firstExtraId + index - 1),
        localPath: `./${localPath.replace(/^\.?\/*/, "")}/*`,
        installScript: options[`depot${index}InstallScriptPath`] as string | undefined,
      });
    }
    return extras;
  }
}
