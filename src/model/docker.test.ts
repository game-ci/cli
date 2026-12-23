import { describe, it, expect, mock, afterEach } from "bun:test";
import { Action } from "./action.ts";
import { Docker } from "./docker.ts";
import { ServicesConfig } from "../logic/unity/license/services-config.ts";
import { System } from "./system/system.ts";
import { UnityBuildValidation } from "./unity/build-validation/unity-build-validation.ts";
import { fsSync as fs, path } from "../dependencies.ts";
import os from "node:os";

describe("Docker", () => {
  const originalSystemRun = System.run;
  const originalValidateBuild = UnityBuildValidation.validateBuild;

  afterEach(() => {
    System.run = originalSystemRun;
    UnityBuildValidation.validateBuild = originalValidateBuild;
  });

  it.each([undefined, "3"])("runs a cached official image once (generation pin %s)", async (pin) => {
    const image = "unityci/editor:ubuntu-6000.7.0f1-linux-il2cpp-3";
    const run = mock((_command: string) => Promise.resolve({ output: "", error: "" }));
    System.run = run;
    UnityBuildValidation.validateBuild = mock(() => {});
    await Docker.run(image, {
      hostOS: "linux",
      hostPlatform: "linux",
      currentWorkDir: "/home/runner/work/cli/cli",
      homeDir: "/home/runner",
      cliDistPath: "/home/runner/work/cli/cli/dist",
      dockerWorkspacePath: "/github/workspace",
      engine: "unity",
      containerRegistryImageVersion: pin,
    } as any);

    expect(run.mock.calls.map(([command]) => command).filter((command) => command.startsWith("docker run")))
      .toHaveLength(1);
    expect(run).toHaveBeenCalledTimes(pin ? 1 : 2);
  });

  it.each(["activateOnly", "returnLicenseOnly"])("skips build-output validation for %s runs (game-ci/unity-activate#111)", async (licenseOnly) => {
    // Real bug: validateBuild() requires a "# Build results #" section,
    // which only a real build ever produces - it threw on every successful
    // activation, since there's nothing to build.
    System.run = mock(() => Promise.resolve({ output: "Activation complete.", error: "" }));
    const validateBuildMock = mock(() => {});
    UnityBuildValidation.validateBuild = validateBuildMock;

    await Docker.run("game-ci/unity-editor-stub:latest", {
      hostOS: "linux",
      hostPlatform: "linux",
      currentWorkDir: "/home/runner/work/cli/cli",
      homeDir: "/home/runner",
      cliDistPath: "/home/runner/work/cli/cli/dist",
      sshAgent: "",
      gitPrivateToken: "",
      dockerWorkspacePath: "/github/workspace",
      engine: "unity",
      [licenseOnly]: true,
    } as any);

    expect(validateBuildMock).not.toHaveBeenCalled();
  });

  // Real bug (game-ci/unity-test-runner#310): a test run produces NUnit
  // results, never a "# Build results #" section, so validateBuild turned a
  // fully passing suite into "There was an error building the project".
  it("skips build-output validation for test runs", async () => {
    System.run = mock(() =>
      Promise.resolve({ output: '<test-run id="2" result="Passed" total="5" passed="5"/>', error: "" }),
    );
    const validateBuildMock = mock(() => {});
    UnityBuildValidation.validateBuild = validateBuildMock;

    await Docker.run("game-ci/unity-editor-stub:latest", {
      hostOS: "linux",
      hostPlatform: "linux",
      currentWorkDir: "/home/runner/work/cli/cli",
      homeDir: "/home/runner",
      cliDistPath: "/home/runner/work/cli/cli/dist",
      sshAgent: "",
      gitPrivateToken: "",
      dockerWorkspacePath: "/github/workspace",
      engine: "unity",
      runTests: true,
    } as any);

    expect(validateBuildMock).not.toHaveBeenCalled();
  });

  // unity-builder v6 regression: a custom buildMethod that does not build a
  // player (e.g. generating docs) exits 0 without the built-in script's
  // "# Build results #"/"Build succeeded!" output, and validateBuild rejected
  // it as "There was an error building the project".
  it("skips build-output validation for a custom buildMethod", async () => {
    System.run = mock(() => Promise.resolve({ output: "Custom build method completed.", error: "" }));
    const validateBuildMock = mock(() => {});
    UnityBuildValidation.validateBuild = validateBuildMock;

    await Docker.run("game-ci/unity-editor-stub:latest", {
      hostOS: "linux",
      hostPlatform: "linux",
      currentWorkDir: "/home/runner/work/cli/cli",
      homeDir: "/home/runner",
      cliDistPath: "/home/runner/work/cli/cli/dist",
      sshAgent: "",
      gitPrivateToken: "",
      dockerWorkspacePath: "/github/workspace",
      engine: "unity",
      buildMethod: "MyNamespace.DocsBuilder.Run",
    } as any);

    expect(validateBuildMock).not.toHaveBeenCalled();
  });

  it("still validates build output for real (non-activate-only) builds", async () => {
    System.run = mock(() => Promise.resolve({ output: "# Build results #\nErrors: 0\nSize:", error: "" }));
    const validateBuildMock = mock(() => {});
    UnityBuildValidation.validateBuild = validateBuildMock;

    await Docker.run("game-ci/unity-editor-stub:latest", {
      hostOS: "linux",
      hostPlatform: "linux",
      currentWorkDir: "/home/runner/work/cli/cli",
      homeDir: "/home/runner",
      cliDistPath: "/home/runner/work/cli/cli/dist",
      sshAgent: "",
      gitPrivateToken: "",
      dockerWorkspacePath: "/github/workspace",
      engine: "unity",
    } as any);

    expect(validateBuildMock).toHaveBeenCalled();
  });

  // Real bug, reported live via MirrorNetworking's CI: when Unity aborts
  // batchmode outright (here, real script compiler errors), the container
  // exits non-zero with no results file. System.run's rejection was built
  // from stderr only - docker's own pull-progress noise - so Unity's actual
  // "Aborting batchmode due to failure: Scripts have compiler errors." line
  // (which only ever appears in stdout) never reached the final error at
  // all; the user just saw "Test run failed with exit code 1". This is the
  // regression test for that: it would have caught the bug before release.
  it("surfaces Unity's own abort reason instead of a bare exit code", async () => {
    const dockerError = Object.assign(new Error("Unable to find image 'unityci/editor:...' locally\n..."), {
      stdout: [
        '#   Testing in editmode  #',
        '',
        'Aborting batchmode due to failure:',
        'Scripts have compiler errors.',
        '',
        'cat: /github/workspace/artifacts/editmode-results.xml: No such file or directory',
      ].join('\n'),
    });
    System.run = mock(() => Promise.reject(dockerError));

    let rejection: Error | undefined;
    try {
      await Docker.run("game-ci/unity-editor-stub:latest", {
        hostOS: "linux",
        hostPlatform: "linux",
        currentWorkDir: "/home/runner/work/cli/cli",
        homeDir: "/home/runner",
        cliDistPath: "/home/runner/work/cli/cli/dist",
        sshAgent: "",
        gitPrivateToken: "",
        dockerWorkspacePath: "/github/workspace",
        engine: "unity",
        runTests: true,
      } as any);
    } catch (error: any) {
      rejection = error;
    }

    expect(rejection?.message).toContain('Scripts have compiler errors.');

    // And it must not be quoted back at the reader as the cause: System.run
    // already streamed this stderr live, and leading with "Unable to find
    // image ... locally" under an "Original error:" heading is exactly what
    // made MirrorNetworking/Mirror#4128 read as an editor failing to load
    // 6000.3.23f1 rather than scripts failing to compile.
    expect(rejection?.message).not.toContain('Unable to find image');
  });

  it.each([
    [1, "Docker run exited with code 1."],
    [143, "Docker run exited with code 143 (consistent with SIGTERM)."],
  ])("reports Docker exit %s without repeating pull status", async (exitCode, message) => {
    const pullStatus = "Status: Downloaded newer image for unityci/editor:example";
    System.run = mock(() =>
      Promise.reject(Object.assign(new Error(pullStatus), { exitCode, stderr: pullStatus })),
    );

    const error = await Docker.run("game-ci/unity-editor-stub:latest", {
      hostOS: "linux",
      hostPlatform: "linux",
      currentWorkDir: "/home/runner/work/cli/cli",
      homeDir: "/home/runner",
      cliDistPath: "/home/runner/work/cli/cli/dist",
      dockerWorkspacePath: "/github/workspace",
      engine: "unity",
    } as any).catch((error: Error) => error);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(message);
    expect((error as Error).message).not.toContain(pullStatus);
  });

  it("still throws the original error when there is no Docker exit status", async () => {
    System.run = mock(() => Promise.reject(new Error("Command exited with code 1")));

    await expect(
      Docker.run("game-ci/unity-editor-stub:latest", {
        hostOS: "linux",
        hostPlatform: "linux",
        currentWorkDir: "/home/runner/work/cli/cli",
        homeDir: "/home/runner",
        cliDistPath: "/home/runner/work/cli/cli/dist",
        sshAgent: "",
        gitPrivateToken: "",
        dockerWorkspacePath: "/github/workspace",
        engine: "unity",
        runTests: true,
      } as any),
    ).rejects.toThrow("Command exited with code 1");
  });

  it("builds a continuous Linux docker command", () => {
    const command = (Docker as any).getLinuxCommand("game-ci/unity-editor-stub:latest", {
      hostOS: "linux",
      currentWorkDir: "/home/runner/work/cli/cli",
      homeDir: "/home/runner",
      cliDistPath: "/home/runner/work/cli/cli/dist",
      runnerTempPath: "/home/runner/work/_temp",
      sshAgent: "",
      gitPrivateToken: "",
      dockerWorkspacePath: "/github/workspace",
      engine: "unity",
      unityLicense: "ci-stub-license",
      engineVersion: "2019.4.40f1",
      projectPath: "test-project",
      targetPlatform: "StandaloneLinux64",
      buildName: "StandaloneLinux64",
      buildPath: "build/StandaloneLinux64",
      buildFile: "StandaloneLinux64",
      customParameters: "trailing backslash \\",
    });

    expect(command).toContain('--env UNITY_LICENSE="ci-stub-license"');
    // The line-continuation strip (` \\\n` -> space) must not eat an escaped backslash at the end of a value.
    expect(command).toContain('--env CUSTOM_PARAMETERS="trailing backslash \\\\" --env');
    expect(command).toContain('--volume "/home/runner:/root:z"');
    expect(command).toContain('--volume "/home/runner/work/cli/cli:/github/workspace:z"');
    expect(command).toContain("game-ci/unity-editor-stub:latest");
    expect(command).toContain("/bin/bash /entrypoint.sh");
    expect(command).not.toContain("\n");
  });

  it("uses the engine-supplied commands instead of the Unity entrypoint for non-Unity engines", () => {
    const command = (Docker as any).getLinuxCommand("game-ci/godot:latest", {
      hostOS: "linux",
      currentWorkDir: "/home/runner/work/cli/cli",
      homeDir: "/home/runner",
      cliDistPath: "/home/runner/work/cli/cli/dist",
      runnerTempPath: "/home/runner/work/_temp",
      sshAgent: "",
      gitPrivateToken: "",
      dockerWorkspacePath: "/github/workspace",
      engine: "godot",
      projectPath: "test-project",
      commands: 'godot --headless --export-release "Linux" build/output',
    });

    expect(command).toContain('godot --headless --export-release "Linux" build/output');
    expect(command).not.toContain("/bin/bash /entrypoint.sh");
    expect(command).not.toContain("--env UNITY_SERIAL");
    expect(command).not.toContain("entrypoint.sh:/entrypoint.sh");
  });

  it("still uses the Unity entrypoint when engine is unity even if commands happens to be set", () => {
    const command = (Docker as any).getLinuxCommand("game-ci/unity-editor-stub:latest", {
      hostOS: "linux",
      currentWorkDir: "/home/runner/work/cli/cli",
      homeDir: "/home/runner",
      cliDistPath: "/home/runner/work/cli/cli/dist",
      runnerTempPath: "/home/runner/work/_temp",
      sshAgent: "",
      gitPrivateToken: "",
      dockerWorkspacePath: "/github/workspace",
      engine: "unity",
      commands: "should-not-be-used",
    });

    expect(command).toContain("/bin/bash /entrypoint.sh");
    expect(command).not.toContain("should-not-be-used");
  });

  it("leaves the Godot commands string byte-identical when engineLaunchWrapper is unset", () => {
    const command = (Docker as any).getLinuxCommand("game-ci/godot:latest", {
      hostOS: "linux",
      currentWorkDir: "/home/runner/work/cli/cli",
      homeDir: "/home/runner",
      cliDistPath: "/home/runner/work/cli/cli/dist",
      runnerTempPath: "/home/runner/work/_temp",
      sshAgent: "",
      gitPrivateToken: "",
      dockerWorkspacePath: "/github/workspace",
      engine: "godot",
      projectPath: "test-project",
      commands: 'godot --headless --export-release "Linux" build/output',
    });

    expect(command).toContain('game-ci/godot:latest godot --headless --export-release "Linux" build/output');
  });

  it("prefixes the Godot commands string with engineLaunchWrapper when set (Linux)", () => {
    const command = (Docker as any).getLinuxCommand("game-ci/godot:latest", {
      hostOS: "linux",
      currentWorkDir: "/home/runner/work/cli/cli",
      homeDir: "/home/runner",
      cliDistPath: "/home/runner/work/cli/cli/dist",
      runnerTempPath: "/home/runner/work/_temp",
      sshAgent: "",
      gitPrivateToken: "",
      dockerWorkspacePath: "/github/workspace",
      engine: "godot",
      projectPath: "test-project",
      commands: 'godot --headless --export-release "Linux" build/output',
      engineLaunchWrapper: "flock /tmp/engine.lock --",
    });

    expect(command).toContain(
      'game-ci/godot:latest flock /tmp/engine.lock -- godot --headless --export-release "Linux" build/output',
    );
  });

  it("prefixes the Godot commands string with engineLaunchWrapper when set (Windows)", () => {
    const command = (Docker as any).getWindowsCommand("game-ci/godot:latest", {
      currentWorkDir: "C:/work/cli",
      homeDir: "C:/Users/runner",
      cliDistPath: "C:/work/cli/dist",
      cliStoragePath: "C:/work/.game-ci",
      gitPrivateToken: "",
      dockerWorkspacePath: "/github/workspace",
      engine: "godot",
      commands: 'godot --headless --export-release "Windows" build/output',
      engineLaunchWrapper: "flock /tmp/engine.lock --",
    });

    expect(command).toContain('flock /tmp/engine.lock -- godot --headless --export-release "Windows" build/output');
  });

  it("does not affect the Unity entrypoint flow even when engineLaunchWrapper is set (wrapping happens per-call-site inside the scripts instead)", () => {
    const command = (Docker as any).getLinuxCommand("game-ci/unity-editor-stub:latest", {
      hostOS: "linux",
      currentWorkDir: "/home/runner/work/cli/cli",
      homeDir: "/home/runner",
      cliDistPath: "/home/runner/work/cli/cli/dist",
      sshAgent: "",
      gitPrivateToken: "",
      dockerWorkspacePath: "/github/workspace",
      engine: "unity",
      engineLaunchWrapper: "flock /tmp/engine.lock --",
    });

    expect(command).toContain("/bin/bash /entrypoint.sh");
    expect(command).toContain('--env ENGINE_LAUNCH_WRAPPER="flock /tmp/engine.lock --"');
  });

  it("applies docker resource limits and host networking when set", () => {
    const command = (Docker as any).getLinuxCommand("game-ci/unity-editor-stub:latest", {
      hostOS: "linux",
      currentWorkDir: "/home/runner/work/cli/cli",
      homeDir: "/home/runner",
      cliDistPath: "/home/runner/work/cli/cli/dist",
      sshAgent: "",
      gitPrivateToken: "",
      dockerWorkspacePath: "/github/workspace",
      engine: "unity",
      dockerCpuLimit: "4",
      dockerMemoryLimit: "8192m",
      dockerShmSize: "1024m",
      useHostNetwork: true,
    });

    expect(command).toContain("--cpus=4");
    expect(command).toContain("--memory=8192m");
    expect(command).toContain("--shm-size=1024m");
    expect(command).toContain("--net=host");
  });

  it('omits --shm-size when dockerShmSize is explicitly "0" (opt out of the 1025m default)', () => {
    const command = (Docker as any).getLinuxCommand("game-ci/unity-editor-stub:latest", {
      hostOS: "linux",
      currentWorkDir: "/home/runner/work/cli/cli",
      homeDir: "/home/runner",
      cliDistPath: "/home/runner/work/cli/cli/dist",
      sshAgent: "",
      gitPrivateToken: "",
      dockerWorkspacePath: "/github/workspace",
      engine: "unity",
      dockerShmSize: "0",
    });

    expect(command).not.toContain("--shm-size");
  });

  it('omits --shm-size when dockerShmSize is "none"', () => {
    const command = (Docker as any).getLinuxCommand("game-ci/unity-editor-stub:latest", {
      hostOS: "linux",
      currentWorkDir: "/home/runner/work/cli/cli",
      homeDir: "/home/runner",
      cliDistPath: "/home/runner/work/cli/cli/dist",
      sshAgent: "",
      gitPrivateToken: "",
      dockerWorkspacePath: "/github/workspace",
      engine: "unity",
      dockerShmSize: "none",
    });

    expect(command).not.toContain("--shm-size");
  });

  it("omits --shm-size when dockerShmSize is not set (game-ci/unity-test-runner#307)", () => {
    const command = (Docker as any).getLinuxCommand("game-ci/unity-editor-stub:latest", {
      hostOS: "linux",
      currentWorkDir: "/home/runner/work/cli/cli",
      homeDir: "/home/runner",
      cliDistPath: "/home/runner/work/cli/cli/dist",
      sshAgent: "",
      gitPrivateToken: "",
      dockerWorkspacePath: "/github/workspace",
      engine: "unity",
    });

    expect(command).not.toContain("--shm-size");
  });

  it("mounts a custom SSH public keys directory instead of the known_hosts fallback", () => {
    const command = (Docker as any).getLinuxCommand("game-ci/unity-editor-stub:latest", {
      hostOS: "linux",
      currentWorkDir: "/home/runner/work/cli/cli",
      homeDir: "/home/runner",
      cliDistPath: "/home/runner/work/cli/cli/dist",
      sshAgent: "/ssh-agent",
      sshPublicKeysDirectoryPath: "/home/runner/.ssh/keys",
      gitPrivateToken: "",
      dockerWorkspacePath: "/github/workspace",
      engine: "unity",
    });

    expect(command).toContain('--volume "/home/runner/.ssh/keys:/root/.ssh:ro"');
    expect(command).not.toContain("known_hosts");
  });

  it("mounts sshPublicKeysDirectoryPath even without sshAgent set, matching unity-builder", () => {
    const command = (Docker as any).getLinuxCommand("game-ci/unity-editor-stub:latest", {
      hostOS: "linux",
      currentWorkDir: "/home/runner/work/cli/cli",
      homeDir: "/home/runner",
      cliDistPath: "/home/runner/work/cli/cli/dist",
      sshAgent: "",
      sshPublicKeysDirectoryPath: "/home/runner/.ssh/keys",
      gitPrivateToken: "",
      dockerWorkspacePath: "/github/workspace",
      engine: "unity",
    });

    expect(command).toContain('--volume "/home/runner/.ssh/keys:/root/.ssh:ro"');
  });

  it("quotes Linux volume mounts completely so paths containing spaces remain a single argument on Windows/PowerShell", () => {
    const command = (Docker as any).getLinuxCommand("game-ci/unity-editor-stub:latest", {
      hostOS: "windows",
      currentWorkDir: "C:/Program Files/GitHub/cli",
      homeDir: "C:/Program Files/Users/runner",
      cliDistPath: "C:/Program Files/GitHub/cli/dist",
      sshAgent: "C:/Program Files/ssh/agent.sock",
      sshPublicKeysDirectoryPath: "C:/Program Files/ssh/keys",
      gitPrivateToken: "",
      dockerWorkspacePath: "/github/workspace",
      engine: "unity",
    });

    expect(command).toContain('--volume "C:/Program Files/Users/runner:/root:z"');
    expect(command).toContain('--volume "C:/Program Files/GitHub/cli:/github/workspace:z"');
    expect(command).toContain('--volume "C:/Program Files/ssh/agent.sock:/ssh-agent"');
    expect(command).toContain('--volume "C:/Program Files/ssh/keys:/root/.ssh:ro"');
  });

  it("applies docker resource limits and isolation mode on Windows", () => {
    const command = (Docker as any).getWindowsCommand("game-ci/unity-editor-stub:latest", {
      currentWorkDir: "C:/work/cli",
      homeDir: "C:/Users/runner",
      cliDistPath: "C:/work/cli/dist",
      cliStoragePath: "C:/work/.game-ci",
      unitySerial: "",
      gitPrivateToken: "",
      dockerWorkspacePath: "/github/workspace",
      engine: "unity",
      dockerCpuLimit: "4",
      dockerMemoryLimit: "8192m",
      dockerShmSize: "1024m",
      dockerIsolationMode: "process",
    });

    expect(command).toContain("--cpus=4");
    expect(command).toContain("--memory=8192m");
    expect(command).toContain("--shm-size=1024m");
    expect(command).toContain("--isolation=process");
  });

  // Regression test for a real bug: GitHub-hosted windows-2022/windows-latest
  // runners only have VS2022 (which installs to "Program Files", not
  // "Program Files (x86)" like every earlier VS version), but the Windows
  // Docker command only ever mounted the (x86) path into the container -
  // silently carrying no real compiler toolchain in, and failing IL2CPP
  // builds with "Could not set up a toolchain for Architecture x64" deep
  // inside the build, long after the container started successfully.
  it("mounts the VS2022-generation (non-x86) Visual Studio path when it exists on the host", () => {
    const originalExistsSync = fs.existsSync;
    fs.existsSync = mock((checkedPath: string) => checkedPath === "C:/Program Files/Microsoft Visual Studio") as any;

    const command = (Docker as any).getWindowsCommand("game-ci/unity-editor-stub:latest", {
      currentWorkDir: "C:/work/cli",
      homeDir: "C:/Users/runner",
      cliDistPath: "C:/work/cli/dist",
      cliStoragePath: "C:/work/.game-ci",
      unitySerial: "",
      gitPrivateToken: "",
      dockerWorkspacePath: "/github/workspace",
      engine: "unity",
    });

    fs.existsSync = originalExistsSync;

    expect(command).toContain(
      '--volume="C:/Program Files/Microsoft Visual Studio":"C:/Program Files/Microsoft Visual Studio"',
    );
    // Still mounts the legacy (x86) path too, unconditionally, for hosts with an older VS generation.
    expect(command).toContain(
      '--volume="C:/Program Files (x86)/Microsoft Visual Studio":"C:/Program Files (x86)/Microsoft Visual Studio"',
    );
  });

  it("omits the VS2022 mount (rather than a Docker bind-mount error) when that path does not exist on the host", () => {
    const originalExistsSync = fs.existsSync;
    fs.existsSync = mock(() => false) as any;

    const command = (Docker as any).getWindowsCommand("game-ci/unity-editor-stub:latest", {
      currentWorkDir: "C:/work/cli",
      homeDir: "C:/Users/runner",
      cliDistPath: "C:/work/cli/dist",
      cliStoragePath: "C:/work/.game-ci",
      unitySerial: "",
      gitPrivateToken: "",
      dockerWorkspacePath: "/github/workspace",
      engine: "unity",
    });

    fs.existsSync = originalExistsSync;

    expect(command).not.toContain('"C:/Program Files/Microsoft Visual Studio"');
  });

  // entrypoint.ps1 copies C:/githubhome/.upmconfig.toml into the container's
  // profile, so a workflow that writes it to $RUNNER_TEMP/_github_home can
  // reach private UPM registries (#367).
  describe("floating licence mounts", () => {
    const commandFor = (hostOS: string, options: Record<string, unknown>) =>
      (Docker as any)[hostOS === "windows" ? "getWindowsCommand" : "getLinuxCommand"]("image", {
        hostOS,
        currentWorkDir: "/work",
        homeDir: "/home/runner",
        cliDistPath: "/dist",
        cliStoragePath: "/storage",
        dockerWorkspacePath: "/github/workspace",
        engine: "unity",
        ...options,
      }) as string;

    it.each([
      ["linux", "/usr/share/unity3d/config"],
      ["windows", "c:/ProgramData/Unity/config"],
    ])("mounts the config of this run's own licence server (%s)", (hostOS, target) => {
      const one = { unityLicensingServer: "http://one:8080", cliDistPath: "/dist" } as any;
      const two = { ...one, unityLicensingServer: "http://two:8080" };

      expect(commandFor(hostOS, one)).toContain(ServicesConfig.directory(one));
      expect(commandFor(hostOS, one)).toContain(target);
      expect(commandFor(hostOS, two)).not.toContain(ServicesConfig.directory(one));
    });

    it.each([
      ["linux", "/leases:/floating-leases:z", "FLOATING_LEASES_FILE=/floating-leases/leases"],
      ["windows", '"/leases":"c:/floating-leases"', "FLOATING_LEASES_FILE=c:/floating-leases/leases"],
    ])("lets an activation record its lease (%s)", (hostOS, mount, variable) => {
      const command = commandFor(hostOS, { activateOnly: true, floatingLeasesPath: "/leases" });

      expect(command).toContain(mount);
      expect(command).toContain(variable);
    });

    it.each(["linux", "windows"])("records nothing for a build, which returns its own lease (%s)", (hostOS) => {
      expect(commandFor(hostOS, {})).not.toContain("floating-leases");
    });

    it.each(["linux", "windows"])("hands the lease to return to the container (%s)", (hostOS) => {
      const command = commandFor(hostOS, { returnLicenseOnly: true, floatingLease: "lease-one" });

      expect(command).toMatch(/--env FLOATING_LICENSE=["']lease-one["']/);
    });
  });

  describe("GitHub home mount on Windows", () => {
    const windowsCommand = (options: Record<string, unknown>) =>
      (Docker as any).getWindowsCommand("game-ci/unity-editor-stub:latest", {
        currentWorkDir: "C:/work/cli",
        homeDir: "C:/Users/runner",
        cliDistPath: "C:/work/cli/dist",
        cliStoragePath: "C:/work/.game-ci",
        unitySerial: "",
        gitPrivateToken: "",
        dockerWorkspacePath: "/github/workspace",
        engine: "unity",
        ...options,
      }) as string;

    const withRunnerTemp = (test: (runnerTempPath: string) => void) => {
      const runnerTempPath = fs.mkdtempSync(path.join(os.tmpdir(), "runner-temp-"));
      try {
        test(runnerTempPath);
      } finally {
        fs.rmSync(runnerTempPath, { recursive: true, force: true });
      }
    };

    it("mounts $RUNNER_TEMP/_github_home read-only at C:/githubhome when it exists", () => {
      withRunnerTemp((runnerTempPath) => {
        const githubHome = path.join(runnerTempPath, "_github_home");
        fs.mkdirSync(githubHome);

        expect(windowsCommand({ runnerTempPath })).toContain(`--volume="${githubHome}":"C:/githubhome:ro"`);
      });
    });

    it("mounts nothing at C:/githubhome when $RUNNER_TEMP/_github_home does not exist", () => {
      withRunnerTemp((runnerTempPath) => {
        expect(windowsCommand({ runnerTempPath })).not.toContain("C:/githubhome");
      });
    });

    // Activating and returning a licence resolve no packages.
    it.each(["activateOnly", "returnLicenseOnly"])("mounts nothing at C:/githubhome for %s", (licenseOnly) => {
      withRunnerTemp((runnerTempPath) => {
        fs.mkdirSync(path.join(runnerTempPath, "_github_home"));

        expect(windowsCommand({ runnerTempPath, [licenseOnly]: true })).not.toContain("C:/githubhome");
      });
    });

    it("mounts nothing at C:/githubhome outside a runner", () => {
      expect(windowsCommand({ runnerTempPath: "" })).not.toContain("C:/githubhome");
    });

    it("mounts nothing at C:/githubhome for an engine with its own commands", () => {
      withRunnerTemp((runnerTempPath) => {
        fs.mkdirSync(path.join(runnerTempPath, "_github_home"));

        expect(
          windowsCommand({ runnerTempPath, engine: "godot", commands: "godot --headless --export-release Windows" }),
        ).not.toContain("C:/githubhome");
      });
    });
  });

  // Regression test for a real bug: dist/test-standalone-scripts holds the
  // Editor/Player helper scripts that --testPlatforms=standalone copies into
  // the project, and ubuntu/steps/test.sh reads them from
  // /UnityTestRunnerAction - but nothing ever mounted them there, so a
  // standalone Docker test run died on `cp -R`. The original
  // unity-test-runner action mounted the same directory; only the mount was
  // lost in the port to this CLI.
  it("mounts the standalone test helper scripts for a Linux test run", () => {
    const command = (Docker as any).getLinuxCommand("game-ci/unity-editor-stub:latest", {
      hostOS: "linux",
      currentWorkDir: "/home/runner/work/cli/cli",
      homeDir: "/home/runner",
      cliDistPath: "/home/runner/work/cli/cli/dist",
      sshAgent: "",
      gitPrivateToken: "",
      dockerWorkspacePath: "/github/workspace",
      engine: "unity",
      runTests: true,
    });

    expect(command).toContain(
      '--volume "/home/runner/work/cli/cli/dist/test-standalone-scripts:/UnityTestRunnerAction:z"',
    );
  });

  it("does not mount the standalone test helper scripts for a plain Linux build", () => {
    const command = (Docker as any).getLinuxCommand("game-ci/unity-editor-stub:latest", {
      hostOS: "linux",
      currentWorkDir: "/home/runner/work/cli/cli",
      homeDir: "/home/runner",
      cliDistPath: "/home/runner/work/cli/cli/dist",
      sshAgent: "",
      gitPrivateToken: "",
      dockerWorkspacePath: "/github/workspace",
      engine: "unity",
    });

    expect(command).not.toContain("UnityTestRunnerAction");
  });

  it("mounts the standalone test helper scripts for a Windows test run", () => {
    const command = (Docker as any).getWindowsCommand("game-ci/unity-editor-stub:latest", {
      currentWorkDir: "C:/work/cli",
      homeDir: "C:/Users/runner",
      cliDistPath: "C:/work/cli/dist",
      cliStoragePath: "C:/work/.game-ci",
      unitySerial: "",
      gitPrivateToken: "",
      dockerWorkspacePath: "/github/workspace",
      engine: "unity",
      runTests: true,
    });

    expect(command).toContain('--volume="C:/work/cli/dist/test-standalone-scripts":"c:/UnityTestRunnerAction"');
    // The whole platforms/windows tree is mounted at c:/steps, which is what
    // puts the shared steps/test.ps1 entrypoint.ps1 dot-sources in reach.
    expect(command).toContain('--volume="C:/work/cli/dist/platforms/windows":"c:/steps"');
  });

  it("does not mount the standalone test helper scripts for a plain Windows build", () => {
    const command = (Docker as any).getWindowsCommand("game-ci/unity-editor-stub:latest", {
      currentWorkDir: "C:/work/cli",
      homeDir: "C:/Users/runner",
      cliDistPath: "C:/work/cli/dist",
      cliStoragePath: "C:/work/.game-ci",
      unitySerial: "",
      gitPrivateToken: "",
      dockerWorkspacePath: "/github/workspace",
      engine: "unity",
    });

    expect(command).not.toContain("UnityTestRunnerAction");
  });

  describe("detectDaemonOs", () => {
    it("returns the daemon's reported OS on success", async () => {
      System.run = mock(() => Promise.resolve({ output: "linux\n", error: "" }));

      expect(await Docker.detectDaemonOs()).toBe("linux");
    });

    it("returns undefined for an unrecognized or empty response", async () => {
      System.run = mock(() => Promise.resolve({ output: "", error: "" }));

      expect(await Docker.detectDaemonOs()).toBeUndefined();
    });

    it("returns undefined when Docker isn't reachable", async () => {
      System.run = mock(() => Promise.reject(new Error("docker: command not found")));

      expect(await Docker.detectDaemonOs()).toBeUndefined();
    });
  });

  it("defaults dockerWorkspacePath when omitted (Godot/Unreal don't register the flag)", async () => {
    // Regression: Godot/Unreal builds never register --docker-workspace-path
    // (only Unity's build/test/activate commands do), so it arrived here as
    // undefined and produced a literal `--workdir undefined`, which Docker
    // rejects as an invalid path.
    let capturedCommand = "";
    System.run = mock((command: string) => {
      capturedCommand = command;
      return Promise.resolve({ output: "", error: "" });
    });

    await Docker.run("barichello/godot-ci:4.3", {
      hostOS: "linux",
      hostPlatform: "linux",
      currentWorkDir: "/home/runner/work/cli/cli",
      homeDir: "/home/runner",
      cliDistPath: "/home/runner/work/cli/cli/dist",
      sshAgent: "",
      gitPrivateToken: "",
      engine: "godot",
      commands: "godot --headless --verbose --import",
    } as any);

    expect(capturedCommand).not.toContain("undefined");
    expect(capturedCommand).toContain("--workdir /github/workspace");
  });

  // Real bug: `game-ci build [projectPath]` documents a path argument, but
  // only currentWorkDir is ever mounted into the container. Pointing the CLI
  // at a project outside the cwd silently mounted the wrong directory - our
  // own real-project-examples CI job mounted the game-ci/cli repo instead of
  // the Godot game and reported "no main scene defined in the project".
  describe("projectPath / currentWorkDir mount guard", () => {
    const runWith = (extra: Record<string, unknown>) => {
      System.run = mock(() => Promise.resolve({ output: "", error: "" }));
      UnityBuildValidation.validateBuild = mock(() => {});

      return Docker.run("barichello/godot-ci:4.3", {
        hostOS: "linux",
        hostPlatform: "linux",
        homeDir: "/home/runner",
        cliDistPath: "/home/runner/work/cli/cli/dist",
        sshAgent: "",
        gitPrivateToken: "",
        engine: "godot",
        commands: "godot --headless --verbose --import",
        ...extra,
      } as any);
    };

    it("does not throw when the project path is inside the working directory", async () => {
      await runWith({
        currentWorkDir: path.resolve("/home/runner/work/cli/cli"),
        projectPath: path.resolve("/home/runner/work/cli/cli/test-project"),
      });
    });

    it("does not throw for a relative project path (resolved against the working directory)", async () => {
      await runWith({ currentWorkDir: path.resolve("/home/runner/work/cli/cli"), projectPath: "test-project" });
    });

    it("does not throw when the project path is the working directory itself", async () => {
      const workDir = path.resolve("/home/runner/work/cli/cli");

      await runWith({ currentWorkDir: workDir, projectPath: workDir });
    });

    it("throws an explanatory error when the project path is outside the working directory", async () => {
      const workDir = path.resolve("/home/runner/work/cli/cli");
      const projectDir = path.resolve("/home/runner/games/my-godot-game");

      const promise = runWith({ currentWorkDir: workDir, projectPath: projectDir });

      await expect(promise).rejects.toThrow(/project path is outside the current working directory/i);
      // Both resolved paths are in the message, so the mismatch is diagnosable.
      await expect(runWith({ currentWorkDir: workDir, projectPath: projectDir })).rejects.toThrow(projectDir);
      await expect(runWith({ currentWorkDir: workDir, projectPath: projectDir })).rejects.toThrow(workDir);
    });

    it("throws when the project path escapes the working directory via ..", async () => {
      await expect(
        runWith({ currentWorkDir: path.resolve("/home/runner/work/cli/cli"), projectPath: "../../games/my-game" }),
      ).rejects.toThrow(/outside the current working directory/i);
    });

    it("does not throw for a sibling-looking name that is actually inside the working directory", async () => {
      // path.relative() can return a child name starting with ".." (e.g.
      // "..hidden"), which a naive startsWith("..") check would misread.
      await runWith({ currentWorkDir: path.resolve("/home/runner/work/cli/cli"), projectPath: "..hidden-project" });
    });

    it("skips the check when projectPath is not set", async () => {
      await runWith({ currentWorkDir: path.resolve("/home/runner/work/cli/cli") });
    });

    it("skips the check when currentWorkDir is not set", async () => {
      await runWith({ projectPath: path.resolve("/home/runner/games/my-godot-game") });
    });
  });

  it.skip("runs", async () => {
    const image = "unity-builder:2019.2.11f1-webgl";
    const parameters = {
      workspace: Action.rootFolder,
      projectPath: `${Action.rootFolder}/test-project`,
      buildName: "someBuildName",
      buildsPath: "build",
      method: "",
    };
    await Docker.run(image, parameters);
  });
});
