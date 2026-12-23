import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { UnityOrchestrateCommand } from "./unity-orchestrate-command.ts";
import {
  captureUnityCompilerSnapshot,
  checkUnityAssemblies,
  runUnityCompileCheck,
} from "@game-ci/orchestrator/cli-plugin";

describe("compiler snapshot lifecycle", () => {
  let temp: string, root: string, snapshot: string;
  const capture = () => captureUnityCompilerSnapshot(root, snapshot, ["input.rsp"]);
  const current = () => readFileSync(path.join(snapshot, "current"), "utf8").split(":")[0];
  const compiler = process.env.GAME_CI_TEST_CSC;
  const reference = process.env.GAME_CI_TEST_REFERENCE;
  const check = () => checkUnityAssemblies({ projectPath: root, compilerPath: compiler || "missing", snapshot });
  beforeEach(() => {
    temp = mkdtempSync(path.join(tmpdir(), "compiler store "));
    root = path.join(temp, "project");
    snapshot = path.join(temp, "store");
    mkdirSync(path.join(root, "Assets"), { recursive: true });
    mkdirSync(path.join(root, "Library"));
    writeFileSync(path.join(root, "Assets", "Game.cs"), "public class Game { public int X => Generated.X; }");
    writeFileSync(path.join(root, "Library", "Generated.cs"), "public class Generated {public static int X => 1;}");
    writeFileSync(path.join(root, "Game.dll"), "trusted output");
    writeFileSync(
      path.join(root, "input.rsp"),
      "-nologo\n-nostdlib\n-target:library\n-out:Game.dll\nAssets/Game.cs\nLibrary/Generated.cs\n",
    );
  });
  afterEach(() => rmSync(temp, { recursive: true, force: true }));
  it("retains the last published generation on incomplete capture and ignores staging folders", () => {
    const id = capture();
    mkdirSync(path.join(snapshot, ".stage-dead"));
    writeFileSync(path.join(root, "input.rsp"), "-out:Game.dll\nAssets/Game.cs\n-r:missing.dll");
    expect(capture).toThrow();
    expect(current()).toBe(id);
    writeFileSync(path.join(root, "input.rsp"), "-out:Game.dll\nAssets/Game.cs\n@more.rsp");
    expect(capture).toThrow(/Unsafe/);
    expect(current()).toBe(id);
    expect(() => captureUnityCompilerSnapshot(root, path.join(root, "Library"), ["input.rsp"])).toThrow(/outside/);
  });
  it("rejects graph drift and damaged generated inputs before launching a compiler", async () => {
    const folder = path.join(snapshot, capture());
    const extra = path.join(root, "Assets", "New.cs");
    writeFileSync(extra, "class New {}");
    await expect(check()).rejects.toThrow(/graph changed/);
    rmSync(extra);
    writeFileSync(path.join(folder, readdirSync(folder).find((file) => file.endsWith(".cs"))!), "damaged");
    await expect(check()).rejects.toThrow(/Damaged/);
    writeFileSync(path.join(folder, "snapshot.json"), "{}");
    await expect(check()).rejects.toThrow(/Damaged compiler manifest/);
  });
  it("accepts analyzer dotfiles and rejects changes to config contents or membership", async () => {
    const rsp = path.join(root, "input.rsp");
    const config = path.join(root, "Assets", ".editorconfig");
    writeFileSync(config, "[*.cs]\n");
    writeFileSync(path.join(root, ".globalconfig"), "is_global = true\n");
    writeFileSync(
      rsp,
      readFileSync(rsp, "utf8") + '-analyzerconfig:"Assets/.editorconfig"\n/analyzerconfig:.globalconfig\n',
    );
    capture();
    writeFileSync(config, "root = true\n");
    await expect(check()).rejects.toThrow(/graph changed/);
    writeFileSync(config, "[*.cs]\n");
    rmSync(path.join(root, ".globalconfig"));
    await expect(check()).rejects.toThrow(/graph changed/);
  });

  it("checks additional project inputs before declaring a snapshot unchanged", async () => {
    const input = path.join(root, "Assets", "generator.txt");
    writeFileSync(input, "old");
    const rsp = path.join(root, "input.rsp");
    writeFileSync(rsp, readFileSync(rsp, "utf8") + "-additionalfile:Assets/generator.txt\n");
    capture();
    writeFileSync(input, "new");
    expect(
      await runUnityCompileCheck({ projectPath: root, compilerPath: "missing", snapshot, changedOnly: true }),
    ).toMatchObject({ status: "SKIP", reason: expect.stringContaining("project input changed") });
  });

  function graphFixture() {
    const responseDirectory = "Library/Example.dag";
    mkdirSync(path.join(root, responseDirectory));
    for (const [name, src] of [
      ["Base", "public class Base {public static int X => 2;}"],
      ["App", "public class App {public int V => Base.X;}"],
      ["Unused", "public class Unused {}"],
    ]) {
      writeFileSync(path.join(root, "Assets", name + ".cs"), src);
      writeFileSync(path.join(root, name + ".dll"), "old");
      writeFileSync(
        path.join(root, responseDirectory, name + ".rsp"),
        [
          "-nologo",
          "-nostdlib",
          "-target:library",
          "-out:" + name + ".dll",
          "Assets/" + name + ".cs",
          ...(name === "App" ? ["-r:Base.dll"] : []),
          ...(reference ? ['-r:"' + reference + '"'] : []),
        ].join("\n"),
      );
    }
    const generation = captureUnityCompilerSnapshot(root, snapshot, [], { responseDirectory, scope: "client" });
    rmSync(path.join(root, "Library"), { recursive: true });
    return {
      generation,
      check: { projectPath: root, snapshot, compilerPath: compiler || "missing", scope: "client", changedOnly: true },
    };
  }

  it("fails closed for mismatches, unknown sources, budgets and uncaptured assembly names", async () => {
    const { check, generation } = graphFixture();
    expect(await runUnityCompileCheck(check)).toMatchObject({ status: "UNCHANGED", generation, assemblies: [] });
    expect(await runUnityCompileCheck({ ...check, scope: "server" })).toMatchObject({
      status: "SKIP",
      reason: expect.stringContaining("scope"),
    });
    expect(await runUnityCompileCheck({ ...check, assemblies: ["Missing"] })).toMatchObject({
      status: "SKIP",
      reason: expect.stringContaining("Unknown"),
    });
    expect(await runUnityCompileCheck({ ...check, assemblies: ["App"], maxAssemblies: 1 })).toMatchObject({
      status: "SKIP",
      reason: expect.stringContaining("Assembly budget"),
    });
    writeFileSync(path.join(root, "Assets", "Game.cs"), "class Game{}");
    expect(await runUnityCompileCheck(check)).toMatchObject({
      status: "SKIP",
      reason: expect.stringContaining("outside captured"),
    });
    writeFileSync(path.join(root, "Assets", "App.cs"), "class App{}");
    expect(await runUnityCompileCheck({ ...check, maxSources: 1 })).toMatchObject({
      status: "SKIP",
      reason: expect.stringContaining("source budget"),
    });
    const compileReport = path.join(temp, "report.json");
    const cmd = new UnityOrchestrateCommand("orchestrate");
    expect(
      await cmd.execute({
        projectPath: root,
        compileOnly: true,
        compilerPath: "missing",
        compilerSnapshot: snapshot,
        compileChanged: true,
        compileScope: "client",
        compileReport,
      } as any),
    ).toBe(false);
    expect(JSON.parse(readFileSync(compileReport, "utf8")).status).toBe("SKIP");
  });

  it.skipIf(!compiler || !reference)("compiles fresh dependency closures and reports downstream failures", async () => {
    const { check } = graphFixture();
    const seen: string[] = [],
      diagnostics: string[] = [];
    const hooks = {
      onAssembly: (name: string) => seen.push(name),
      onDiagnostic: (line: string) => diagnostics.push(line),
    };
    expect(await runUnityCompileCheck({ ...check, assemblies: ["App"] }, hooks)).toMatchObject({
      status: "PASS",
      completed: ["Base", "App"],
    });
    expect(seen).toEqual(["Base", "App"]);
    writeFileSync(path.join(root, "Assets", "Base.cs"), "public class Base{}");
    expect(await runUnityCompileCheck(check, hooks)).toMatchObject({
      status: "FAIL",
      changedSources: ["Assets/Base.cs"],
      assemblies: ["Base", "App"],
      completed: ["Base"],
    });
    expect(diagnostics.join("\n")).toContain("CS0117");
  });

  it.skipIf(!compiler || !reference)("rebases absolute global analyzer paths", async () => {
    const rsp = path.join(root, "input.rsp");
    const src = path.join(root, "Assets", "Game.cs");
    writeFileSync(
      path.join(root, ".globalconfig"),
      "is_global = true\n[" + src.replaceAll("\\", "/") + "]\ndotnet_diagnostic.CS0168.severity = error\n",
    );
    writeFileSync(rsp, readFileSync(rsp, "utf8") + '-analyzerconfig:.globalconfig\n-r:"' + reference + '"\n');
    capture();
    writeFileSync(src, "public class Game { public void M() { int unused; } }");
    expect(
      (await runUnityCompileCheck({ projectPath: root, snapshot, compilerPath: compiler! })).diagnostics.join("\n"),
    ).toContain("error CS0168");
  });

  it.skipIf(!compiler || !reference)("applies scoped analyzer rules to current sources after replay", async () => {
    const rsp = path.join(root, "input.rsp");
    writeFileSync(
      path.join(root, "Assets", "rules.editorconfig"),
      "[*.cs]\ndotnet_diagnostic.CS0168.severity = error\n",
    );
    writeFileSync(
      rsp,
      readFileSync(rsp, "utf8") + '-analyzerconfig:Assets/rules.editorconfig\n-r:"' + reference + '"\n',
    );
    capture();
    rmSync(path.join(root, "Library"), { recursive: true });
    expect(await check()).toBe(true);
    writeFileSync(path.join(root, "Assets", "Game.cs"), "public class Game { public void M() { int unused; } }");
    expect(await check()).toBe(false);
  });

  it.skipIf(!compiler || !reference)(
    "uses archived generated inputs and references but compiles current project source",
    async () => {
      const rsp = path.join(root, "input.rsp");
      writeFileSync(rsp, readFileSync(rsp, "utf8") + '-r:"' + reference + '"\n');
      capture();
      rmSync(rsp);
      rmSync(path.join(root, "Library"), { recursive: true });
      rmSync(path.join(root, "Game.dll"));
      expect(await check()).toBe(true);
      writeFileSync(path.join(root, "Assets", "Game.cs"), "public class Game { public int X => Generated.Unknown; }");
      expect(await check()).toBe(false);
    },
  );
});
