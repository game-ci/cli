import { yaml, yargs, getHomeDir, __dirname, isCompiledBinary, path, process, fs } from "./dependencies.ts";
import type { YargsInstance, YargsArguments } from "./dependencies.ts";
import { CliBuild } from "./model/cli-build.ts";
import { CliCommand } from "./model/cli-command.ts";
import { CommandInterface } from "./command/command-interface.ts";
import { configureLogger } from "./middleware/logger-verbosity/index.ts";
import { CommandFactory } from "./command/command-factory.ts";
import { NonExistentCommand } from "./command/null/non-existent-command.ts";
import { CliCommands } from "./cli-commands.ts";
import { BuildHelp, type HelpProject } from "./build-help.ts";
import { ProjectOptions } from "./command-options/project-options.ts";
import { PluginRegistry } from "./plugin/plugin-registry.ts";
import { PluginLoader } from "./plugin/plugin-loader.ts";
import { unityPlugin } from "./plugin/builtin/unity-plugin.ts";
import { godotPlugin } from "./plugin/builtin/godot-plugin.ts";
import { unrealPlugin } from "./plugin/builtin/unreal-plugin.ts";
import { robloxPlugin } from "./plugin/builtin/roblox-plugin.ts";
import { EmbeddedAssets } from "./model/embedded-assets.ts";
import { Docker } from "./model/docker.ts";
import { SecretRedaction } from "./model/secret-redaction.ts";

const loggingOptions = {
  quiet: { alias: "q", description: "Suppress all output", type: "boolean", demandOption: false, default: false },
  verbose: { alias: "v", description: "Enable verbose logging", type: "boolean", demandOption: false, default: false },
  veryVerbose: {
    alias: "vv",
    description: "Enable very verbose logging",
    type: "boolean",
    demandOption: false,
    default: false,
  },
  maxVerbose: { alias: "vvv", description: "Enable debug logging", type: "boolean", demandOption: false, default: false },
} as const;

const pluginOptions = {
  plugin: {
    description: "Load an external plugin from npm, a local path, github:<repo>, or executable:<path>",
    type: "string",
    array: true,
  },
  plugins: {
    description: "Alias for --plugin to support config-driven plugin arrays",
    type: "string",
    array: true,
  },
} as const;

const parserConfiguration = {
  "dot-notation": false,
  "duplicate-arguments-array": false,
  "negation-prefix": false,
  "strip-aliased": true,
  "strip-dashed": true,
} as const;

export class Cli {
  private readonly yargs: ReturnType<typeof yargs>;
  private readonly cliStoragePath: string;
  private readonly cliStorageCanonicalPath: string;
  private readonly cliPath: string;
  private cliDistPath = "";
  private readonly cliCommand: string;
  private readonly configFileName!: string;
  private readonly rawArgs: string[];
  private readonly currentWorkDir: string;
  private readonly homeDir: string;
  private readonly isRunningLocally: boolean;
  private readonly hostPlatform: string;
  private hostOS: string;
  private command: CommandInterface;

  constructor(args: string[], cwd: string) {
    this.yargs = yargs(args);
    this.rawArgs = args;
    this.currentWorkDir = cwd;
    this.configFileName = ".game-ci.yml";

    this.homeDir = getHomeDir() || "";
    this.cliStoragePath = `${this.homeDir}/.game-ci`;
    this.cliStorageCanonicalPath = "~/.game-ci";
    this.isRunningLocally = !Boolean(process.env.CI);
    this.command = new NonExistentCommand("non-existent");
    this.hostPlatform = process.platform;
    this.hostOS = process.platform === "win32" ? "windows" : process.platform;

    this.cliPath = __dirname;
    // How to run this CLI again, e.g. for the orchestrator's remote-cli
    // commands on a host build.
    this.cliCommand = CliCommand.of(process.execPath, process.argv[1]);
    process.env.GAME_CI_CLI_COMMAND ??= this.cliCommand;

    // Remote build containers download the compiled CLI matching the one
    // that dispatched them. Compose the asset name from these two values;
    // source checkouts leave release empty and keep the clone fallback.
    const build = CliBuild.current();
    process.env.GAME_CI_CLI_BUILD_RELEASE ??= build.release ?? "";
    process.env.GAME_CI_CLI_BUILD_COMMIT ??= build.commit ?? "";
  }

  public async setup() {
    await this.configureLogger();
    this.cliDistPath = this.resolveDistPath();
    this.hostOS = await this.resolveHostOS();
    await this.configureGlobalSettings();
    await this.configureGlobalOptions();
    this.configureInternalDefaults();
    await this.loadPlugins();
  }

  /** Runs after configureLogger: unpacking the assets can fail, and then warns through `log`. */
  private resolveDistPath(): string {
    // Dev mode: __dirname is <repo>/src, so dist/ is a sibling of its parent
    // (<repo>/dist), and the working tree's own assets are used directly so
    // edits to them take effect without a rebuild.
    //
    // Compiled binary: the assets are embedded in the binary and extracted to
    // a content-addressed cache (see EmbeddedAssets). __dirname is wherever
    // the executable sits on disk, which is where dist/ used to have to be
    // shipped as a sibling - still passed as the fallback for installs made
    // from a release archive, or when the cache can't be written.
    // See game-ci/cli#73.
    const distPath = isCompiledBinary
      ? EmbeddedAssets.resolve(path.join(__dirname, "dist"))
      : path.join(path.dirname(__dirname), "dist");

    // Workspace plugins such as the orchestrator need the same platform
    // scripts and builder assets as the CLI. Expose their resolved location
    // so plugin code does not guess from the caller's working directory.
    process.env.GAME_CI_CLI_DIST_PATH ??= distPath;

    return distPath;
  }

  /**
   * Docker Desktop for Windows can run either Windows or Linux containers -
   * a Windows host running Docker in Linux-containers mode still needs
   * Linux-style image tags, workdir paths, and command shape, since the
   * container runtime is Linux regardless of the host OS. Trust the daemon
   * over process.platform by default. Reported via Discord: a Windows host
   * with Docker Desktop in Linux-containers mode was getting the
   * windows-tagged image and a `c:`-prefixed workdir, which Docker then
   * rejected as invalid for a Linux container.
   */
  private async resolveHostOS(): Promise<string> {
    const override = this.readRawFlag("container-os") ?? this.readRawFlag("containerOs");
    if (override === "linux" || override === "windows") return override;

    if (this.hostPlatform === "win32") {
      const daemonOs = await Docker.detectDaemonOs();
      if (daemonOs === "linux" || daemonOs === "windows") return daemonOs;
    }

    return this.hostOS;
  }

  /** Reads a --flag/--flag=value pair directly from argv, before yargs has parsed anything. */
  private readRawFlag(name: string): string | undefined {
    const prefix = `--${name}`;
    const index = this.rawArgs.findIndex((arg) => arg === prefix || arg.startsWith(`${prefix}=`));
    if (index === -1) return undefined;

    const arg = this.rawArgs[index];
    if (arg.includes("=")) return arg.slice(arg.indexOf("=") + 1).toLowerCase();

    return this.rawArgs[index + 1]?.toLowerCase();
  }

  private async loadPlugins() {
    await this.loadBuiltInPlugins();
    await this.loadRequestedPlugins(await this.getPreCommandOptions());
  }

  private async loadBuiltInPlugins() {
    await PluginRegistry.registerOnce(unityPlugin);
    await PluginRegistry.registerOnce(godotPlugin);
    await PluginRegistry.registerOnce(unrealPlugin);
    await PluginRegistry.registerOnce(robloxPlugin);

    // Orchestrator is a genuinely separate package (plugins/orchestrator),
    // not core-internal like unity/godot/unreal above (which live inside
    // src/plugin/builtin/ itself). "Built-in" here just means "always in
    // the default load list", not "statically imported": the package is
    // still resolved by its public name/exports (@game-ci/orchestrator/cli-plugin),
    // never a relative path into its src/ tree.
    //
    // Its provider adapters pull in the AWS/K8s/GCP SDKs (~200ms just to
    // import from source), and only `orchestrate`/`remote`/`remote-cli-*`
    // use them, so registration is deferred until one of those commands or
    // the orchestrator's `*` options are actually needed. `--help`, `build`,
    // `test`, `deploy` and the rest never pay for it.
    //
    // Literal `import()` expressions (not PluginLoader.load's string-parameter
    // path) because Bun's --compile bundler can only trace a dynamic import
    // whose specifier is a source-level string literal - `import(variable)`
    // inside a shared helper throws "Cannot find module" in the compiled
    // binary the moment a real command needs a plugin (game-ci/cli#151).
    PluginRegistry.registerLazy({
      name: "orchestrator",
      load: async () => (await import("@game-ci/orchestrator/cli-plugin")).default,
      commands: ["orchestrate", "remote", "remote-cli-*"],
      options: ["*"],
    });
    await PluginLoader.loadModule(await import("@game-ci/steam-deploy"), "@game-ci/steam-deploy");
    await PluginLoader.loadModule(
      await import("@game-ci/runtime-test-framework"),
      "@game-ci/runtime-test-framework",
    );
    // EXPERIMENTAL (see plugins/bevy/README.md), but always registered like
    // the other workspace plugins above rather than gated behind --plugin:
    // detection only fires for a project with a real `bevy` dependency in
    // Cargo.toml, so registering it unconditionally costs nothing for
    // non-Bevy projects. Not published to npm - PluginLoader.load's
    // string-parameter/--plugin path (loadFromNpm) can't resolve it, so it
    // must go through this literal `import()` instead, same reasoning as
    // orchestrator/steam-deploy/runtime-test-framework above.
    await PluginLoader.loadModule(await import("@game-ci/bevy"), "@game-ci/bevy");
    // Same reasoning as bevy above: functional, but not published to npm,
    // so --plugin (loadFromNpm) can't reach them either - only a literal
    // import() traced into the compiled binary works. Each registers its
    // own subcommand(s) rather than doing engine-style project detection,
    // so - like steam-deploy above - there's no auto-detection cost to
    // registering them unconditionally; they only activate when their own
    // subcommand is actually invoked.
    await PluginLoader.loadModule(
      await import("@game-ci/github-release-deploy"),
      "@game-ci/github-release-deploy",
    );
    await PluginLoader.loadModule(await import("@game-ci/itch-deploy"), "@game-ci/itch-deploy");
    await PluginLoader.loadModule(
      await import("@game-ci/pseudo-localization"),
      "@game-ci/pseudo-localization",
    );
    await PluginLoader.loadModule(await import("@game-ci/code-signing"), "@game-ci/code-signing");
    await PluginLoader.loadModule(
      await import("@game-ci/steam-workshop"),
      "@game-ci/steam-workshop",
    );
  }

  private async loadRequestedPlugins(options: Record<string, unknown>) {
    const pluginSources = this.getPluginSources(options);
    if (pluginSources.length === 0) {
      return;
    }

    await PluginLoader.loadAll(pluginSources);
  }

  public async registerCommands() {
    await this.nonStrict(async () => {
      const register = (yargs: any) => yargs.middleware([this.registerCommand.bind(this)]);
      await new CliCommands(this.yargs as any, register).registerAll();
      await this.yargs.parseAsync();
    });
  }

  public async registerSchemaForChosenCommand() {
    await this.command.configureOptions(this.yargs as any);
  }

  public async validateAndParseArguments() {
    // Parsing may happen many times before this point as well.
    const options = await this.finalParse();

    if (log.isVeryVerbose) {
      console.log("cliPath", this.cliPath);
      console.log("distPath", this.cliDistPath);
    }

    return {
      command: this.command,
      options,
    };
  }

  private async configureLogger() {
    const request = await this.readRequest();

    await this.nonStrict(async () => {
      this.yargs.options(loggingOptions).middleware([configureLogger], true);

      // The first parse is the one that answers --version; left to yargs, it
      // reports package.json's version, which releases do not bump.
      if (request.isBuildVersionGiven) this.yargs.version(false);
      else this.yargs.version(CliBuild.describe(CliBuild.current()));

      if (request.isHelp) await this.describeCommands(request.command);

      await this.yargs.default([{ logLevel: "placeholder" }, { logLevelName: "placeholder" }]).parseAsync();
    });
  }

  /** Reads the arguments the way yargs does, so `--help`, `help` and `--help=false` mean the same in both. */
  private async readRequest(): Promise<{ command: string; isHelp: boolean; isBuildVersionGiven: boolean }> {
    const {
      help,
      version,
      _: [command = "", ...words],
    } = await this.readArguments(this.rawArgs).string("version").parseAsync();

    return {
      command: String(command),
      isHelp: Boolean(help) || [command, ...words].at(-1) === "help",
      isBuildVersionGiven: Boolean(command && version),
    };
  }

  /** A reader apart from `this.yargs`, which can only be asked once the commands are known. */
  private readArguments(args: string[]) {
    return yargs(args)
      .parserConfiguration(parserConfiguration)
      .options(loggingOptions)
      .options(pluginOptions)
      .boolean("help")
      .help(false)
      .version(false);
  }

  /**
   * The first parse answers a request for help, so it has to know the commands
   * by then. Every other run registers them after the plugins are loaded.
   */
  private async describeCommands(command: string) {
    this.configureGlobalOptions();
    this.yargs
      .parserConfiguration(parserConfiguration)
      .scriptName("game-ci")
      // yargs' ESM build wraps in the middle of a word.
      .wrap(null)
      .epilogue("for more information, find our manual at https://game.ci/docs/cli");
    await new CliCommands(this.yargs as any, async (yargs) => {
      if (command === "build") await this.describeBuild(yargs);
    }).registerAll();
  }

  private async describeBuild(yargs: YargsInstance) {
    const { usage, description } = CliCommands.build;
    const note = await this.addEngineOptions(yargs);

    yargs.usage(`$0 ${usage}\n\n${description}${note && `\n\n${note}`}`);
  }

  private async addEngineOptions(yargs: YargsInstance): Promise<string> {
    let project: HelpProject;
    try {
      project = await this.findProject();
    } catch (error) {
      return `Could not look for a project: ${(error as Error).message}`;
    }

    return BuildHelp.addEngineOptions(yargs, project);
  }

  /** Finds the project and its engine through the options that a build uses. */
  private async findProject(): Promise<HelpProject> {
    const args = this.rawArgs.at(-1) === "help" ? this.rawArgs.slice(0, -1) : this.rawArgs;
    const read = () =>
      this.readArguments(args)
        .env("GAME_CI")
        .config("config", (configPath: string) => this.loadConfig(configPath))
        .exitProcess(false)
        .fail(false);

    const given = await read().parseAsync();
    await this.loadBuiltInPlugins();
    await this.loadRequestedPlugins(given);

    const { projectPath, engine, engineVersion } = (await read()
      .command(CliCommands.build.usage, false, (yargs) => ProjectOptions.configureEngine(yargs as YargsInstance))
      .parseAsync()) as Record<string, string>;

    return { path: projectPath, engine, engineVersion, isEngineGiven: Boolean(given.engine) };
  }

  protected configureGlobalSettings() {
    const defaultCanonicalPath = `${this.cliStorageCanonicalPath}/${this.configFileName}`;

    this.yargs
      .parserConfiguration(parserConfiguration)
      .fail(Cli.handleFailure)
      .help(false) // Fixes broken `_handle` in yargs 17.0.0
      .version(false) // Fixes broken `_handle` in yargs 17.0.0
      .showHelpOnFail(false) // Fixes broken `_handle` in yargs 17.0.0
      .middleware([])
      .exitProcess(true) // Fixes broken `_handle` in yargs 17.0.0
      .strict(true)
      // Every option is also settable as GAME_CI_<SCREAMING_SNAKE_CASE>, so
      // `--dockerMemoryLimit 14g` and GAME_CI_DOCKER_MEMORY_LIMIT=14g are
      // equivalent. This exists for the thin wrappers (unity-builder,
      // unity-test-runner, unity-activate): each one spawns this CLI as a
      // host child process that inherits the workflow environment, so a
      // workflow `env:` block reaches options the wrapper's action.yml has
      // no input for. Without it, every new option here needs a matching
      // input added to - and a release cut for - each wrapper before anyone
      // can use it.
      //
      // The prefix is what makes this safe. A blanket .env() genuinely does
      // break under strict(true) - it maps EVERY process env var to an
      // option name, and strict then rejects the whole invocation with
      // "Unknown arguments: allusersprofile, appdata, ..." - which is why
      // this was previously avoided altogether. .env(prefix) only maps vars
      // that carry the prefix, so unrelated environment variables are never
      // considered in the first place.
      //
      // Precedence is arg > GAME_CI_* env > option default, so a wrapper
      // passing an explicit flag still wins and these only fill what it
      // left unset. The tradeoff is that GAME_CI_* is now a reserved
      // namespace: a GAME_CI_ var matching no option is a hard strict-mode
      // failure rather than being ignored, which surfaces typos instead of
      // silently dropping them.
      //
      // Note this is a superset of, not a replacement for, the unprefixed
      // env fallbacks that secret-bearing options set in their own
      // .option() default (UNITY_EMAIL etc. - see unity-options.ts). Those
      // are long-standing public contract and keep working unchanged.
      .env("GAME_CI");
  }

  protected configureGlobalOptions() {
    const defaultAbsolutePath = `${this.cliStoragePath}/${this.configFileName}`;
    this.yargs
      .options(pluginOptions)
      .option("profile", {
        description: "Select a named build profile from the profiles: map in the config file",
        type: "string",
        demandOption: false,
      })
      .config("config", `default: .game-ci.yml`, (override: string) => {
        // Todo - remove hardcoded. Yargs override seems to be bugged though.
        //const configPath = `${this.currentWorkDir}/.game-ci.yml`;
        const configPath = override || defaultAbsolutePath;

        return this.loadConfig(configPath);
      })
      .option("containerOs", {
        description:
          "Which Docker container OS to target for local builds: auto (ask the Docker daemon), linux, or windows.",
        type: "string",
        default: "auto",
      });
  }

  /** What the CLI finds out by itself and hands to every command. Not for the user, so `--help` leaves it out. */
  protected configureInternalDefaults() {
    this.yargs
      .default("homeDir", this.homeDir)
      .default("runnerTempPath", process.env.RUNNER_TEMP ?? "")
      .default("currentWorkDir", this.currentWorkDir)
      .default("cliPath", this.cliPath)
      .default("cliDistPath", this.cliDistPath)
      .default("cliCommand", this.cliCommand)
      .option("cliBuildRelease", {
        description: "Internal: host CLI build release identity for remote builder downloads",
        type: "string",
        default: process.env.GAME_CI_CLI_BUILD_RELEASE ?? "",
        hidden: true,
      })
      .option("cliBuildCommit", {
        description: "Internal: host CLI build commit identity for remote builder downloads",
        type: "string",
        default: process.env.GAME_CI_CLI_BUILD_COMMIT ?? "",
        hidden: true,
      })
      .default("cliStoragePath", this.cliStoragePath)
      .default("isRunningLocally", this.isRunningLocally)
      .default("hostPlatform", this.hostPlatform)
      .default("hostOS", this.hostOS);
  }

  private async getPreCommandOptions() {
    let options: Record<string, unknown> = {};

    await this.nonStrict(async () => {
      options = await this.finalParse();
    });

    return options;
  }

  private getPluginSources(options: Record<string, unknown>): string[] {
    const configOptions = this.getConfigOptions(options);
    const sources = [
      ...this.normalizePluginOption(configOptions.plugin),
      ...this.normalizePluginOption(configOptions.plugins),
      ...this.normalizePluginOption(options.plugin),
      ...this.normalizePluginOption(options.plugins),
    ];

    return Array.from(new Set(sources));
  }

  private getConfigOptions(options: Record<string, unknown>): Record<string, unknown> {
    const explicitConfigPath = typeof options.config === "string" ? options.config : "";
    const configPath = explicitConfigPath || path.join(this.currentWorkDir, this.configFileName);

    return this.loadConfig(configPath);
  }

  private normalizePluginOption(value: unknown): string[] {
    if (typeof value === "string") {
      return value.trim() ? [value.trim()] : [];
    }

    if (Array.isArray(value)) {
      return value
        .filter((entry): entry is string => typeof entry === "string")
        .map((entry) => entry.trim())
        .filter(Boolean);
    }

    return [];
  }

  private async registerCommand(args: YargsArguments) {
    const { engine, engineVersion, _: command, target } = args;
    const commandCast = command as string[];
    // `deploy <target> [buildPath]`'s <target> is a named yargs positional
    // (e.g. args.target === 'steam'), not part of `_` - yargs only puts
    // bare, undeclared trailing tokens into `_`. Fold it back in so
    // CommandFactory's [command, ...subCommands] dispatch still sees it as
    // subCommands[0], exactly as if it actually were the second `_` entry.
    const fullCommand = target ? [...commandCast, target as string] : commandCast;
    if (fullCommand[0]) await PluginRegistry.ensureForCommand(fullCommand[0]);
    this.command = new CommandFactory().selectEngine(engine, engineVersion).createCommand(fullCommand);
  }

  protected async finalParse() {
    const { _, $0, ...options } = await this.yargs.parseAsync();

    // Registered before the dump below, not after finalParse returns: this
    // line hands the whole options bag - unityPassword included - to the
    // logger, so registering any later would leave the very first thing that
    // logs a secret unredacted.
    SecretRedaction.registerFromOptions(options);

    if (log.isVeryVerbose) log.info("parsed:", _, $0, options);

    return options;
  }

  protected static handleFailure(message: string, error: Error, yargs: any) {
    if (error) throw error;

    log.warning(message);
    process.exit(1);
  }

  protected loadConfig(configPath: string) {
    let rootConfig: any;
    // --help reads the config before there is a logger.
    const isMaxVerbose = "log" in globalThis && log.isMaxVerbose;

    try {
      const { readFileSync } = require("node:fs");
      const configFile = readFileSync(configPath, "utf-8");

      try {
        rootConfig = JSON.parse(configFile);
        // A .game-ci.yml/.json can carry unityPassword et al, and this runs
        // well before the options bag exists, so register straight from the
        // config block before logging it.
        SecretRedaction.registerFromOptions(rootConfig?.cliOptions);
        if (isMaxVerbose) log.debug("jsonConfig", rootConfig?.cliOptions);
      } catch {
        rootConfig = yaml.parse(configFile) as any;
        SecretRedaction.registerFromOptions(rootConfig?.cliOptions);
        if (isMaxVerbose) log.debug("yamlConfig", rootConfig?.cliOptions);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return {};
      }

      throw new Error(`Could not parse config file ${configPath}`);
    }

    return this.resolveCliOptions(rootConfig, configPath);
  }

  // Merges the base `cliOptions:` block with the selected `--profile`'s
  // overrides (profile wins on key conflicts) *before* handing the result
  // back to yargs' .config() callback. This keeps yargs' own (already
  // correct) precedence between config-sourced values and explicit CLI
  // flags intact - explicit flags still win over whatever this returns.
  private resolveCliOptions(rootConfig: any, configPath: string): Record<string, unknown> {
    const cliOptions = (rootConfig?.cliOptions ?? {}) as Record<string, unknown>;
    const profiles = (rootConfig?.profiles ?? {}) as Record<string, unknown>;
    const profileName = this.getRequestedProfileName();

    if (!profileName) {
      return cliOptions;
    }

    if (!Object.prototype.hasOwnProperty.call(profiles, profileName)) {
      const availableProfiles = Object.keys(profiles);
      const availableList = availableProfiles.length > 0 ? availableProfiles.join(", ") : "(no profiles defined)";

      throw new Error(
        `Unknown profile "${profileName}" passed via --profile. ` +
          `Available profiles in ${configPath}: ${availableList}`,
      );
    }

    const profileOptions = profiles[profileName] as Record<string, unknown>;

    return { ...cliOptions, ...profileOptions };
  }

  // --profile is read directly from the raw argv rather than from a parsed
  // yargs result: this method is called from inside the yargs .config()
  // callback, which only receives the resolved "config" value - not the
  // rest of the parsed argv - so we can't rely on yargs having parsed
  // --profile yet at this point.
  private getRequestedProfileName(): string | undefined {
    for (let index = 0; index < this.rawArgs.length; index++) {
      const arg = this.rawArgs[index];

      if (arg === "--profile") {
        return this.rawArgs[index + 1];
      }

      if (arg?.startsWith("--profile=")) {
        return arg.slice("--profile=".length);
      }
    }

    return undefined;
  }

  protected async nonStrict(fn: () => void) {
    const previousStrict = this.yargs.getStrict();
    this.yargs.strict(false);
    await fn();
    this.yargs.strict(previousStrict);
  }
}
