import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as process from "node:process";
import { spawn } from "node:child_process";
import { Cli } from "./cli.ts";
import { UnityOrchestrateCommand } from "./command/orchestrate/unity-orchestrate-command.ts";
import { CommandFactory } from "./command/command-factory.ts";
import { unityPlugin } from "./plugin/builtin/unity-plugin.ts";
import { PluginRegistry } from "./plugin/plugin-registry.ts";
import { Docker } from "./model/docker.ts";

describe("Cli plugin loading", () => {
  beforeEach(() => {
    PluginRegistry.reset();
  });

  afterEach(() => {
    PluginRegistry.reset();
  });

  it("loads executable plugins from the --plugin flag during setup", async () => {
    const cli = new Cli(["--plugin", `executable:${process.execPath}`], process.cwd());

    await cli.setup();

    expect(PluginRegistry.getAvailableProviders()).toContain("cli-protocol");
    expect(PluginRegistry.getRegisteredPlugins().some((plugin) => plugin.name.startsWith("executable:"))).toBe(true);
  });

  // Regression test: orchestrator used to be registered via a static,
  // compile-time import straight into plugins/orchestrator's internals
  // (`from '../plugins/orchestrator/src/cli-plugin/index.ts'`) - core
  // depending directly on a plugin, not "loaded using a mechanism" the way
  // every other plugin is. It is resolved by its public package name/export
  // map, and deferred now: loading its provider SDKs on every CLI invocation
  // was measurable (~200ms from source), and only orchestrate/remote need it.
  it("defers the orchestrator plugin until a command that needs it runs", async () => {
    const cli = new Cli([], process.cwd());

    await cli.setup();

    expect(PluginRegistry.hasPlugin("orchestrator")).toBe(false);
    expect(PluginRegistry.isDeferred("orchestrator")).toBe(true);

    await PluginRegistry.ensureForCommand("orchestrate");

    expect(PluginRegistry.hasPlugin("orchestrator")).toBe(true);
  }, 30000);

  it("loads steam-deploy through PluginLoader and resolves `deploy steam` without engine detection", async () => {
    const cli = new Cli([], process.cwd());

    await cli.setup();

    expect(PluginRegistry.getRegisteredPlugins().some((plugin) => plugin.name === "steam-deploy")).toBe(true);

    // No engine detected (Engine.unknown) - deploy must resolve via the '*'
    // wildcard bypass in CommandFactory, not the normal engine-scoped path.
    const command = new CommandFactory().createCommand(["deploy", "steam"]);
    expect(command.name).toBe("Deploy steam");
  });

  it("loads runtime-test-framework through PluginLoader and resolves `test-runtime` without engine detection", async () => {
    const cli = new Cli([], process.cwd());

    await cli.setup();

    expect(PluginRegistry.getRegisteredPlugins().some((plugin) => plugin.name === "runtime-test-framework")).toBe(true);

    const command = new CommandFactory().createCommand(["test-runtime"]);
    expect(command.name).toBe("Test runtime");
  });

  // Remote build containers run these through this CLI (orchestrator's
  // BuildAutomationWorkflow), from a directory with no project in it.
  it("resolves the orchestrator's remote-cli commands without engine detection", async () => {
    const cli = new Cli([], process.cwd());

    await cli.setup();

    for (const name of [
      "remote-cli-pre-build",
      "remote-cli-post-build",
      "remote-cli-log-stream",
      "remote-cli-async-workflow",
    ]) {
      await PluginRegistry.ensureForCommand(name);
      expect(new CommandFactory().createCommand([name]).name).toBe(name);
    }
  });

  it("runs remote-cli-log-stream as a remote build container does", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "game-ci-log-stream-"));
    const logFile = path.join(tempDir, "job-log.txt");

    try {
      const { code, stderr } = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          ["run", path.join(process.cwd(), "src", "index.ts"), "remote-cli-log-stream", "--logFile", logFile],
          { cwd: tempDir },
        );
        let stderr = "";
        child.stderr.on("data", (chunk) => (stderr += chunk));
        child.on("error", reject);
        child.on("exit", (code) => resolve({ code, stderr }));
        child.stdin.end("build output line\n");
      });

      expect(stderr).not.toContain("Unknown argument");
      expect(code).toBe(0);
      expect(await fs.readFile(logFile, "utf8")).toContain("build output line");
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  }, 30000);

  // AsyncWorkflow starts the build inside its container with this command; the build it
  // starts is a whole orchestrator build, run here on the local provider.
  it("runs remote-cli-async-workflow as the async workflow container does", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "game-ci-async-workflow-"));
    // A container starts without the command this test process set up for itself.
    const { GAME_CI_CLI_COMMAND: _testProcessCommand, ...environment } = process.env;

    try {
      const { code, stdout, stderr } = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
        (resolve, reject) => {
          const child = spawn(process.execPath, ["run", path.join(process.cwd(), "src", "index.ts"), "remote-cli-async-workflow"], {
            cwd: tempDir,
            env: { ...environment, ASYNC_WORKFLOW: "true", PROVIDER_STRATEGY: "local" },
          });
          let stdout = "";
          let stderr = "";
          child.stdout.on("data", (chunk) => (stdout += chunk));
          child.stderr.on("data", (chunk) => (stderr += chunk));
          child.on("error", reject);
          child.on("exit", (code) => resolve({ code, stdout, stderr }));
        },
      );

      expect(stderr + stdout).not.toContain("Unknown argument");
      expect(code).toBe(0);
      expect(stdout).toContain("Orchestrator finished running standard build automation");
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  }, 60000);

  it("tells plugins how to run this CLI again", async () => {
    const previous = process.env.GAME_CI_CLI_COMMAND;
    delete process.env.GAME_CI_CLI_COMMAND;

    try {
      new Cli([], process.cwd());

      expect(process.env.GAME_CI_CLI_COMMAND).toBe(`'${process.execPath}' '${process.argv[1]}'`);
    } finally {
      if (previous === undefined) delete process.env.GAME_CI_CLI_COMMAND;
      else process.env.GAME_CI_CLI_COMMAND = previous;
    }
  });

  it("loads executable plugins from config during setup", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "game-ci-cli-"));
    try {
      await fs.writeFile(
        path.join(tempDir, ".game-ci.yml"),
        `cliOptions:
  plugins:
    - executable:${process.execPath}
`,
        "utf8",
      );

      const cli = new Cli([], tempDir);

      await cli.setup();

      expect(PluginRegistry.getAvailableProviders()).toContain("cli-protocol");
      expect(PluginRegistry.getRegisteredPlugins().some((plugin) => plugin.name.startsWith("executable:"))).toBe(true);
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("does not register built-in plugins more than once", async () => {
    const cli = new Cli([], process.cwd());

    await cli.setup();
    await cli.setup();

    const pluginNames = PluginRegistry.getRegisteredPlugins().map((plugin) => plugin.name);
    expect(pluginNames.filter((name) => name === "unity")).toHaveLength(1);
    expect(pluginNames.filter((name) => name === "godot")).toHaveLength(1);
    expect(pluginNames.filter((name) => name === "unreal")).toHaveLength(1);
    expect(pluginNames.filter((name) => name === "roblox")).toHaveLength(1);
  });

  it("supports orchestrate as the preferred provider-backed command", async () => {
    await PluginRegistry.register(unityPlugin);

    const command = new CommandFactory().selectEngine("unity", "2022.3.20f1").createCommand(["orchestrate"]);

    expect(command).toBeInstanceOf(UnityOrchestrateCommand);
  });

  it("keeps remote run as a backwards-compatible alias", async () => {
    await PluginRegistry.register(unityPlugin);

    const command = new CommandFactory().selectEngine("unity", "2022.3.20f1").createCommand(["remote", "run"]);

    expect(command).toBeInstanceOf(UnityOrchestrateCommand);
  });

  it("keeps remote build as a backwards-compatible alias", async () => {
    await PluginRegistry.register(unityPlugin);

    const command = new CommandFactory().selectEngine("unity", "2022.3.20f1").createCommand(["remote", "build"]);

    expect(command).toBeInstanceOf(UnityOrchestrateCommand);
  });
});

describe("Cli env var option mapping", () => {
  // Mirrors the ProjectSettings setup the profile tests use - `activate`
  // needs a real-looking Unity project dir. It is deliberately not a git
  // repository: vcsDetection must tolerate that (game-ci/cli#341).
  async function makeProjectDir() {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "game-ci-cli-env-"));
    await fs.mkdir(path.join(tempDir, "ProjectSettings"), { recursive: true });
    await fs.writeFile(
      path.join(tempDir, "ProjectSettings", "ProjectVersion.txt"),
      "m_EditorVersion: 2022.3.20f1\n",
      "utf8",
    );
    return tempDir;
  }

  // Sets env vars for the duration of one parse and restores them after,
  // including vars that were previously unset (deleted, not set to "").
  async function withEnv(vars: Record<string, string>, run: () => Promise<any>) {
    const previous = new Map<string, string | undefined>();
    for (const [key, value] of Object.entries(vars)) {
      previous.set(key, process.env[key]);
      process.env[key] = value;
    }
    try {
      return await run();
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }

  async function parseOptions(tempDir: string, extraArgs: string[] = []) {
    const cli = new Cli(["activate", tempDir, ...extraArgs], process.cwd());
    await cli.setup();
    await cli.registerCommands();
    await cli.registerSchemaForChosenCommand();
    const { options } = await cli.validateAndParseArguments();

    return options;
  }

  // Secrets (Unity credentials, license contents) must reach the CLI via
  // environment variables, not argv - argv can leak through process
  // listings and gets echoed by exec loggers. UnityOptions defaults each
  // credential option to its matching UNITY_* env var (see
  // unity-options.ts). These unprefixed names are long-standing public
  // contract and are unaffected by the GAME_CI_* prefix mapping below.
  it("populates unityEmail from the UNITY_EMAIL env var", async () => {
    const tempDir = await makeProjectDir();
    try {
      const options = await withEnv({ UNITY_EMAIL: "bot@game.ci" }, () => parseOptions(tempDir));

      expect(options.unityEmail).toBe("bot@game.ci");
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  // GitHub's runner sets RUNNER_TEMP; Windows containers read the workflow's
  // .upmconfig.toml from its _github_home folder (#367).
  it("populates runnerTempPath from the runner's RUNNER_TEMP env var", async () => {
    const tempDir = await makeProjectDir();
    try {
      const options = await withEnv({ RUNNER_TEMP: "D:/a/_temp" }, () => parseOptions(tempDir));

      expect(options.runnerTempPath).toBe("D:/a/_temp");
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  // The thin wrappers (unity-builder, unity-test-runner, unity-activate)
  // spawn this CLI as a host child process that inherits the workflow
  // environment, so GAME_CI_* is how a workflow reaches an option the
  // wrapper's action.yml has no input for - no wrapper release required.
  it("maps GAME_CI_<SCREAMING_SNAKE_CASE> onto the matching option", async () => {
    const tempDir = await makeProjectDir();
    try {
      const options = await withEnv({ GAME_CI_ENGINE_VERSION: "6000.0.36f1" }, () => parseOptions(tempDir));

      expect(options.engineVersion).toBe("6000.0.36f1");
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  // Precedence has to be arg > env > default, so a wrapper that already
  // passes an explicit flag keeps winning and GAME_CI_* only fills in what
  // the wrapper left unset.
  it("lets an explicit argument win over the GAME_CI_* env var", async () => {
    const tempDir = await makeProjectDir();
    try {
      const options = await withEnv({ GAME_CI_ENGINE_VERSION: "6000.0.36f1" }, () =>
        parseOptions(tempDir, ["--engineVersion", "2022.3.20f1"]),
      );

      expect(options.engineVersion).toBe("2022.3.20f1");
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  // The whole reason a blanket .env() was previously avoided: under
  // strict(true) it maps every process env var to an option name and then
  // rejects the invocation wholesale. The prefix confines the mapping, so
  // unrelated vars - including ones that would camelize into a real option
  // name if the prefix were dropped - must be ignored entirely.
  it("ignores env vars that do not carry the GAME_CI_ prefix", async () => {
    const tempDir = await makeProjectDir();
    try {
      const options = await withEnv(
        { SOME_UNRELATED_VARIABLE: "should be ignored", ENGINE_VERSION: "1234.5.6f7" },
        () => parseOptions(tempDir),
      );

      expect(options.engineVersion).not.toBe("1234.5.6f7");
      expect(options).not.toHaveProperty("someUnrelatedVariable");
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  // Documents the deliberate tradeoff of reserving the namespace: a
  // GAME_CI_* var matching no option is a hard failure rather than being
  // silently dropped, so typos surface immediately instead of leaving the
  // user wondering why their setting had no effect. Asserted out-of-process
  // because strict-mode failures route through Cli.handleFailure, which
  // process.exit(1)s - in-process it would take the test runner down with it.
  it("rejects a GAME_CI_* var that matches no known option", async () => {
    const tempDir = await makeProjectDir();
    try {
      const result = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
        const child = spawn(process.execPath, ["run", path.join(process.cwd(), "src", "index.ts"), "activate", tempDir], {
          env: { ...process.env, GAME_CI_NOT_A_REAL_OPTION: "x" },
        });
        let stderr = "";
        child.stderr.on("data", (chunk) => (stderr += chunk));
        child.on("error", reject);
        child.on("exit", (code) => resolve({ code, stderr }));
      });

      expect(result.code).toBe(1);
      expect(result.stderr).toContain("notARealOption");
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  }, 60_000);
});

// The CLI takes itself for a compiled binary when its runtime is not called
// "bun", so a renamed copy of bun runs the compiled path without a compile.
describe("Cli as a compiled binary, without a writable home", () => {
  let installDir: string;
  let home: string;

  beforeEach(async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "game-ci-compiled-"));
    installDir = path.join(root, "install");
    home = path.join(root, "home");
    await fs.mkdir(installDir);
    await fs.mkdir(home);
    // A file where the folder should go fails for root too, unlike permissions.
    await fs.writeFile(path.join(home, ".game-ci"), "not a directory");
    await fs.copyFile(process.execPath, path.join(installDir, "game-ci"), fs.constants.COPYFILE_FICLONE);
  });

  afterEach(async () => {
    await fs.rm(path.dirname(installDir), { recursive: true, force: true });
  });

  const run = (...args: string[]) =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const { GAME_CI_DIST_PATH: _, ...env } = process.env;
      const child = spawn(
        path.join(installDir, "game-ci"),
        ["run", path.join(process.cwd(), "src", "index.ts"), ...args],
        { env: { ...env, HOME: home, USERPROFILE: home } },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });

  it("falls back to the dist/ beside it, and says so", async () => {
    const siblingDist = path.join(installDir, "dist");
    await fs.mkdir(siblingDist);

    const { stderr } = await run("activate", installDir);

    expect(stderr).toContain(`falling back to ${siblingDist}`);
    // The command itself was reached: an empty folder holds no engine.
    expect(stderr).toContain("Engine not detected");
    expect(stderr).not.toContain("log is not defined");
  }, 60_000);

  it("explains what to do when there is no dist/ beside it", async () => {
    const { code, stderr } = await run("activate", installDir);

    expect(stderr).toContain("Set GAME_CI_DIST_PATH to");
    expect(stderr).not.toContain("log is not defined");
    expect(code).toBe(1);
  }, 60_000);

  it("answers --version without unpacking anything", async () => {
    const { code, stdout, stderr } = await run("--version");

    expect(stdout.trim()).toBe("source checkout");
    expect(stderr).toBe("");
    expect(code).toBe(0);
  }, 60_000);

  it("answers --help without unpacking anything", async () => {
    const { code, stdout, stderr } = await run("--help");

    expect(stdout).toContain("game-ci build [projectPath]");
    expect(stderr).toBe("");
    expect(code).toBe(0);
  }, 60_000);
});

describe("Cli help", () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), "game-ci-help-"));
  });

  afterEach(async () => {
    await fs.rm(workDir, { recursive: true, force: true });
  });

  const createUnityProject = async (folder: string) => {
    await fs.mkdir(path.join(workDir, folder, "ProjectSettings"), { recursive: true });
    await fs.writeFile(
      path.join(workDir, folder, "ProjectSettings", "ProjectVersion.txt"),
      "m_EditorVersion: 6000.0.30f1\n",
    );
  };

  const run = (...args: string[]) => runWith({}, ...args);

  // yargs prints the help and exits, which would take the test runner along.
  const runWith = (env: Record<string, string>, ...args: string[]) =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ["run", path.join(process.cwd(), "src", "index.ts"), ...args], {
        cwd: workDir,
        env: { ...process.env, HOME: workDir, USERPROFILE: workDir, ...env },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });

  it("lists every public command with what it does", async () => {
    const { code, stdout, stderr } = await run("--help");

    for (const [command, description] of [
      ["config", "GameCI CLI configuration"],
      ["test [projectPath]", "Runs the tests of a given project"],
      ["validate [projectPath]", "Validate project source"],
      ["build [projectPath]", "Builds a given project"],
      ["activate [projectPath]", "Activates a license"],
      ["return-license [projectPath]", "Returns a license"],
      ["build-unity-image [baseOs] [modules]", "Build a Unity editor Docker image"],
      ["orchestrate [projectPath]", "Run an engine job"],
      ["deploy <target> [buildPath]", "Deploy a pre-built output"],
      ["test-runtime [buildPath]", "Run tests against"],
      ["pseudo-localize [projectPath]", "Inject pseudo-localized"],
      ["sign [buildPath]", "Sign (and, on macOS, notarize)"],
    ]) {
      expect(stdout).toContain(`game-ci ${command} `);
      expect(stdout).toContain(description);
    }
    expect(stderr).toBe("");
    expect(code).toBe(0);
  }, 60_000);

  it("lists the options that every command takes", async () => {
    const { stdout } = await run("--help");

    for (const option of ["--help", "--version", "--quiet", "--verbose", "--config", "--profile", "--plugin"]) {
      expect(stdout).toContain(option);
    }
  }, 60_000);

  it("leaves out what is internal", async () => {
    const { stdout } = await run("--help");

    for (const internal of ["remote", "logLevel", "homeDir", "cliPath", "hostOS", "cliBuildRelease", workDir]) {
      expect(stdout).not.toContain(internal);
    }
  }, 60_000);

  it.each(["build --help", "--help build", "build help"])(
    "explains one command for `%s`",
    async (args) => {
      const { code, stdout, stderr } = await run(...args.split(" "));

      expect(stdout).toStartWith("game-ci build [projectPath]\n\nBuilds a given project\n");
      expect(stdout).toContain("Path to the project");
      expect(stdout).toContain("--engineVersion");
      expect(stdout).not.toContain("--branch");
      expect(stdout).not.toContain("game-ci activate");
      expect(stderr).toBe("");
      expect(code).toBe(0);
    },
    60_000,
  );

  it("does not ask for a target that the reader came to look up", async () => {
    const { code, stdout } = await run("deploy", "--help");

    expect(stdout).toStartWith("game-ci deploy <target> [buildPath]\n");
    expect(code).toBe(0);
  }, 60_000);

  it.each(["--help", "build --help"])(
    "writes nothing to the home folder for `%s`",
    async (args) => {
      await run(...args.split(" "));

      expect(await fs.readdir(workDir)).not.toContain(".game-ci");
    },
    60_000,
  );

  it("lists the options of the engine found, above the ones every engine takes", async () => {
    await createUnityProject(".");

    const { code, stdout, stderr } = await run("build", "--help");

    expect(stdout).toStartWith(
      "game-ci build [projectPath]\n\nBuilds a given project\n\n" +
        "Found in this folder: --engine unity --engineVersion 6000.0.30f1\n",
    );
    const titles = stdout.split("\n").filter((line) => /^\S.*:$/.test(line));
    expect(titles).toEqual([
      "Positionals:",
      "Unity options:",
      "Versioning options:",
      "Build options:",
      "Android options:",
      "Unity log options:",
      "Options:",
    ]);
    for (const option of ["-t, --targetPlatform", "--buildMethod", "--androidExportType", "--collectUnityLogs"]) {
      expect(stdout).toContain(option);
    }
    expect(stdout).toMatch(/--version +Custom version to use for the build/);
    expect(stderr).toBe("");
    expect(code).toBe(0);
  }, 60_000);

  it("leaves out what a Unity build works out by itself", async () => {
    await createUnityProject(".");

    const { stdout } = await run("build", "--help");

    for (const internal of ["--buildVersion", "--buildPath", "--buildFile", "--androidSdkManagerParameters"]) {
      expect(stdout).not.toContain(internal);
    }
    expect(stdout).not.toContain("missing description");
    expect(stdout).not.toContain("[required]");
  }, 60_000);

  it.each(["build game --help", "--help build game", "build game help", "build --projectPath=game --help"])(
    "looks for the engine in the project that `%s` names",
    async (args) => {
      await createUnityProject("game");

      const { stdout } = await run(...args.split(" "));

      expect(stdout).toContain("Found in game: --engine unity --engineVersion 6000.0.30f1\n");
      expect(stdout).toContain("--targetPlatform");
    },
    60_000,
  );

  it("lists the options of the engine asked for, whatever the folder holds", async () => {
    await createUnityProject(".");

    const { stdout } = await run("build", "--engine", "godot", "--help");

    expect(stdout).toContain("\nGodot options:\n");
    expect(stdout).toContain("--exportPreset");
    expect(stdout).not.toContain("--targetPlatform");
    expect(stdout).not.toContain("Found in");
  }, 60_000);

  it("takes the engine from the environment and the config file, as a build does", async () => {
    await fs.writeFile(path.join(workDir, "ci.yml"), "cliOptions:\n  engine: unreal\n");

    const fromEnvironment = await runWith({ GAME_CI_ENGINE: "godot" }, "build", "--help");
    const fromConfig = await run("build", "--help", "--config", "ci.yml");

    expect(fromEnvironment.stdout).toContain("\nGodot options:\n");
    expect(fromConfig.stdout).toContain("\nUnreal options:\n");
  }, 60_000);

  it("lists the options of an engine that a plugin adds", async () => {
    await fs.writeFile(
      path.join(workDir, "plugin.mjs"),
      `export default {
        name: "pico",
        engineDetectors: [{ name: "pico", detect: () => ({ engine: "pico", engineVersion: "8" }) }],
        commands: [{
          engine: "pico",
          createCommand: () => ({ configureOptions: async (yargs) => yargs.option("cartridge", { describe: "Cartridge" }) }),
        }],
      };`,
    );

    const { stdout } = await run("build", "--help", "--plugin", path.join(workDir, "plugin.mjs"));

    expect(stdout).toContain("Found in this folder: --engine pico --engineVersion 8\n\n");
    expect(stdout).toContain("\nPico options:\n      --cartridge ");
  }, 60_000);

  it("says how to see an engine's options when there is no project", async () => {
    const { code, stdout } = await run("build", "--help");

    expect(stdout).toContain(
      "No project found in this folder. To see the options of an engine, add one of:\n" +
        "  --engine unity\n  --engine godot\n  --engine unreal\n  --engine roblox\n  --engine bevy\n",
    );
    expect(stdout).not.toContain("--targetPlatform");
    expect(code).toBe(0);
  }, 60_000);

  it("names the engines there are when it does not know the one asked for", async () => {
    const { code, stdout } = await run("build", "--help", "--engine", "untiy");

    expect(stdout).toContain('No engine "untiy". To see the options of an engine, add one of:\n  --engine unity\n');
    expect(code).toBe(0);
  }, 60_000);

  it("still helps when the config file cannot be read", async () => {
    await fs.writeFile(path.join(workDir, "ci.yml"), "cliOptions: [\n");

    const { code, stdout } = await run("build", "--help", "--config", "ci.yml");

    expect(stdout).toMatch(/Could not look for a project: Could not parse config file .*ci\.yml\n/);
    expect(stdout).toContain("--containerOs");
    expect(code).toBe(0);
  }, 60_000);

  it("takes the last value of an option given twice, as a build does", async () => {
    await createUnityProject("game");
    await fs.writeFile(path.join(workDir, "ci.yml"), "cliOptions:\n  engine: unreal\n");

    const engine = await run("build", "--engine", "unity", "--engine", "godot", "--help");
    const project = await run("build", "--projectPath", "other", "--projectPath", "game", "--help");
    const config = await run("build", "--config", "other.yml", "--config", "ci.yml", "--help");

    expect(engine.stdout).toContain("\nGodot options:\n");
    expect(project.stdout).toContain("Found in game: --engine unity --engineVersion 6000.0.30f1\n");
    expect(config.stdout).toContain("\nUnreal options:\n");
  }, 60_000);

  const writeEnginePlugin = async (command: string) => {
    const file = path.join(workDir, "plugin.mjs");
    await fs.writeFile(
      file,
      `export default {
        name: "pico",
        engineDetectors: [{ name: "pico", detect: () => null }],
        commands: [{ engine: "pico", createCommand: () => ${command} }],
      };`,
    );

    return file;
  };

  it("loads every plugin that one --plugin names", async () => {
    const other = path.join(workDir, "other.mjs");
    await fs.writeFile(other, 'export default { name: "other" };');
    const pico = await writeEnginePlugin(
      '({ configureOptions: async (yargs) => yargs.option("cartridge", { describe: "Cartridge" }) })',
    );

    const { stdout } = await run("build", "--plugin", other, pico, "--engine", "pico", "--help");

    expect(stdout).toContain("\nPico options:\n      --cartridge ");
  }, 60_000);

  it("lists the other engines when a plugin's engine cannot build", async () => {
    const plugin = await writeEnginePlugin('{ throw new Error("Pico is a draft"); }');

    const { code, stdout } = await run("build", "--help", "--plugin", plugin);

    expect(stdout).toContain("  --engine unity\n");
    expect(stdout).not.toContain("--engine pico");
    expect(stdout).toContain("--containerOs");
    expect(code).toBe(0);
  }, 60_000);

  it.each([
    ["cannot build", '{ throw new Error("Pico is a draft"); }'],
    ["cannot list its options", '({ configureOptions: async () => { throw new Error("Pico is a draft"); } })'],
  ])(
    "still helps when the engine asked for %s",
    async (_, command) => {
      const plugin = await writeEnginePlugin(command);

      const { code, stdout } = await run("build", "--help", "--engine", "pico", "--plugin", plugin);

      expect(stdout).toContain("Could not list the options of pico: Pico is a draft\n");
      expect(stdout).toContain("--containerOs");
      expect(code).toBe(0);
    },
    60_000,
  );

  it("names the variables that hold credentials, never what they hold", async () => {
    await createUnityProject(".");
    const names = [
      "UNITY_EMAIL",
      "UNITY_PASSWORD",
      "UNITY_SERIAL",
      "UNITY_LICENSE",
      "UNITY_LICENSE_FILE",
      "UNITY_LICENSING_SERVER",
    ];
    const env = Object.fromEntries(
      names.flatMap((name) => [
        [name, `held-by-${name}`],
        [`GAME_CI_${name}`, `held-by-${name}`],
      ]),
    );

    const { stdout, stderr } = await runWith(env, "build", "--help");

    for (const name of names) expect(stdout).toContain(`[default: $${name}]`);
    expect(stdout + stderr).not.toContain("held-by-");
  }, 60_000);

  it("keeps the options of an engine out of the general help", async () => {
    await createUnityProject(".");

    const { stdout } = await run("--help");

    expect(stdout).not.toContain("--targetPlatform");
    expect(stdout).not.toContain("Found in");
  }, 60_000);
});

describe("Cli --version", () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), "game-ci-version-"));
  });

  afterEach(async () => {
    await fs.rm(workDir, { recursive: true, force: true });
  });

  const run = (...args: string[]) =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ["run", path.join(process.cwd(), "src", "index.ts"), ...args], {
        cwd: workDir,
        env: { ...process.env, HOME: workDir, USERPROFILE: workDir },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });

  it.each(["--version", "build --version", "--version build"])(
    "reports the version of the CLI for `%s`",
    async (args) => {
      const { code, stdout } = await run(...args.split(" "));

      expect(stdout).toMatch(/^source checkout/);
      expect(code).toBe(0);
    },
    60_000,
  );

  // The empty folder stops the build: reaching that error means it was attempted.
  it.each(["--version 1.2.3", "--version=1.2.3"])(
    "takes `%s` as the version of the build",
    async (args) => {
      const { code, stdout, stderr } = await run("build", "--versioningStrategy", "Custom", ...args.split(" "));

      expect(stdout).not.toContain("source checkout");
      expect(stderr).toContain("Engine not detected from projectPath");
      expect(code).toBe(1);
    },
    60_000,
  );
});

describe("Cli config profiles", () => {
  // Mirrors the ProjectSettings setup used in the env-var mapping tests
  // above - `activate` needs a real-looking Unity project dir, outside git.
  async function makeProjectDir() {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "game-ci-cli-profiles-"));
    await fs.mkdir(path.join(tempDir, "ProjectSettings"), { recursive: true });
    await fs.writeFile(
      path.join(tempDir, "ProjectSettings", "ProjectVersion.txt"),
      "m_EditorVersion: 2022.3.20f1\n",
      "utf8",
    );
    return tempDir;
  }

  async function parseOptions(tempDir: string, configPath: string, extraArgs: string[] = []) {
    const cli = new Cli(["activate", tempDir, "--config", configPath, ...extraArgs], process.cwd());
    await cli.setup();
    await cli.registerCommands();
    await cli.registerSchemaForChosenCommand();
    const { options } = await cli.validateAndParseArguments();

    return options;
  }

  it("applies the selected profile on top of base cliOptions (YAML)", async () => {
    const tempDir = await makeProjectDir();
    try {
      const configPath = path.join(tempDir, ".game-ci.yml");
      await fs.writeFile(
        configPath,
        `cliOptions:
  verbose: false

profiles:
  loud:
    verbose: true
`,
        "utf8",
      );

      const options = await parseOptions(tempDir, configPath, ["--profile", "loud"]);

      expect(options.logLevel).toBe(1); // verbose: true from the profile
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("applies the selected profile on top of base cliOptions (JSON)", async () => {
    const tempDir = await makeProjectDir();
    try {
      const configPath = path.join(tempDir, ".game-ci.json");
      await fs.writeFile(
        configPath,
        JSON.stringify({
          cliOptions: { verbose: false },
          profiles: { loud: { verbose: true } },
        }),
        "utf8",
      );

      const options = await parseOptions(tempDir, configPath, ["--profile", "loud"]);

      expect(options.logLevel).toBe(1); // verbose: true from the profile
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("profile options win over base cliOptions on key conflicts", async () => {
    const tempDir = await makeProjectDir();
    try {
      const configPath = path.join(tempDir, ".game-ci.yml");
      await fs.writeFile(
        configPath,
        `cliOptions:
  verbose: true

profiles:
  quiet-profile:
    verbose: false
`,
        "utf8",
      );

      const withoutProfile = await parseOptions(tempDir, configPath);
      expect(withoutProfile.logLevel).toBe(1); // base cliOptions.verbose: true

      const withProfile = await parseOptions(tempDir, configPath, ["--profile", "quiet-profile"]);
      expect(withProfile.logLevel).toBe(0); // profile's verbose: false wins over base
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("explicit CLI flags still win over the selected profile", async () => {
    const tempDir = await makeProjectDir();
    try {
      const configPath = path.join(tempDir, ".game-ci.yml");
      await fs.writeFile(
        configPath,
        `cliOptions:
  verbose: false

profiles:
  loud:
    verbose: true
`,
        "utf8",
      );

      // --profile loud sets verbose: true, but the explicit --verbose=false
      // flag on the command line must win over both the profile and base cliOptions.
      const options = await parseOptions(tempDir, configPath, ["--profile", "loud", "--verbose=false"]);

      expect(options.logLevel).toBe(0);
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("fails with a clear, actionable error listing available profiles for an unknown --profile name", async () => {
    const tempDir = await makeProjectDir();
    try {
      const configPath = path.join(tempDir, ".game-ci.yml");
      await fs.writeFile(
        configPath,
        `cliOptions:
  verbose: false

profiles:
  webgl-demo:
    verbose: true
  windows-release:
    verbose: true
`,
        "utf8",
      );

      await expect(parseOptions(tempDir, configPath, ["--profile", "does-not-exist"])).rejects.toThrow(
        /Unknown profile "does-not-exist".*webgl-demo.*windows-release/s,
      );
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("is a zero behavior change when no --profile flag is passed (regression check)", async () => {
    const tempDir = await makeProjectDir();
    try {
      const configPath = path.join(tempDir, ".game-ci.yml");
      await fs.writeFile(
        configPath,
        `cliOptions:
  verbose: true

profiles:
  loud:
    verbose: false
`,
        "utf8",
      );

      const options = await parseOptions(tempDir, configPath);

      // Only base cliOptions applies - the profiles: block is ignored entirely.
      expect(options.logLevel).toBe(1);
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("is a zero behavior change for configs that have no profiles: block at all", async () => {
    const tempDir = await makeProjectDir();
    try {
      const configPath = path.join(tempDir, ".game-ci.yml");
      await fs.writeFile(
        configPath,
        `cliOptions:
  verbose: true
`,
        "utf8",
      );

      const options = await parseOptions(tempDir, configPath);

      expect(options.logLevel).toBe(1);
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });
});

// Regression tests for the Discord-reported bug: a Windows host running
// Docker Desktop in Linux-containers mode got the windows-tagged image and a
// `c:`-prefixed workdir, because hostOS was derived purely from
// process.platform instead of asking the Docker daemon what it's actually
// running.
describe("Cli container OS resolution", () => {
  const originalDetectDaemonOs = Docker.detectDaemonOs;

  afterEach(() => {
    Docker.detectDaemonOs = originalDetectDaemonOs;
  });

  it("honors an explicit --container-os override without touching Docker", async () => {
    let called = false;
    Docker.detectDaemonOs = async () => {
      called = true;
      return "windows";
    };

    const cli = new Cli(["--container-os", "linux"], process.cwd());
    const hostOS = await (cli as unknown as { resolveHostOS(): Promise<string> }).resolveHostOS();

    expect(hostOS).toBe("linux");
    expect(called).toBe(false);
  });

  it("also accepts --container-os=value form", async () => {
    Docker.detectDaemonOs = async () => "linux";

    const cli = new Cli(["--container-os=windows"], process.cwd());
    const hostOS = await (cli as unknown as { resolveHostOS(): Promise<string> }).resolveHostOS();

    expect(hostOS).toBe("windows");
  });

  it("on a non-Windows host, trusts the existing hostOS without querying Docker", async () => {
    let called = false;
    Docker.detectDaemonOs = async () => {
      called = true;
      return "windows";
    };

    const cli = new Cli([], process.cwd());
    const hostOS = await (cli as unknown as { resolveHostOS(): Promise<string> }).resolveHostOS();

    // hostPlatform on the test runner determines this; only assert Docker
    // wasn't consulted when the host isn't win32.
    if (process.platform !== "win32") {
      expect(called).toBe(false);
      expect(hostOS).toBe(process.platform);
    }
  });
});
