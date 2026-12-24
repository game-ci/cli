import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { UnityOrchestrateCommand } from "./unity-orchestrate-command.ts";

describe("Unity compile-only checks", () => {
  let root: string;
  const run = (responses: string[], compilerPath = "absent.dll") =>
    new UnityOrchestrateCommand("orchestrate").execute({
      projectPath: root,
      compileOnly: true,
      compilerPath,
      compileResponse: responses,
    } as any);

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "compiler test "));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("fails closed for missing or incomplete inputs before starting a provider", async () => {
    await expect(run([])).rejects.toThrow("--compilerPath");
    const file = path.join(root, "A.rsp");
    writeFileSync(file, "-out:A.dll");
    await expect(run(["A.rsp"])).rejects.toThrow("No source");
    for (const unsafe of ["@more.rsp", "-out:A.dll -out:B.dll"]) {
      writeFileSync(file, "-out:A.dll\nA.cs\n" + unsafe);
      await expect(run(["A.rsp"])).rejects.toThrow("one compiler argument");
    }
  });

  it("rejects ambiguous or out-of-order inputs instead of reading old references", async () => {
    writeFileSync(path.join(root, "A.rsp"), "-out:A.dll\n-refout:A.ref.dll\nA.cs");
    writeFileSync(path.join(root, "B.rsp"), '-out:B.dll\n"-reference:alias=A.ref.dll"\nB.cs');
    await expect(run(["B.rsp", "A.rsp"])).rejects.toThrow("dependency-first");
    await expect(run(["A.rsp", "A.rsp"])).rejects.toThrow("Duplicate compiler output");
  });

  const compiler = process.env.GAME_CI_TEST_CSC;
  const reference = process.env.GAME_CI_TEST_REFERENCE;
  it.skipIf(!compiler || !reference)("uses fresh references and leaves the cached DLL intact", async () => {
    for (const name of ["A", "B"]) {
      const args = [
        "-nologo",
        "-nostdlib",
        "-target:library",
        '-out:"' + name + '.dll"',
        '-refout:"' + name + '.ref.dll"',
        '-r:"' + reference + '"',
        name + ".cs",
      ];
      if (name === "B") args.push('"-r:A.ref.dll"');
      writeFileSync(path.join(root, name + ".rsp"), args.join("\n"));
    }
    writeFileSync(path.join(root, "A.cs"), "public class A {public static int N => 1;}");
    writeFileSync(path.join(root, "B.cs"), "public class B {public int N => A.N;}");
    const cached = path.join(root, "A.ref.dll");
    writeFileSync(cached, "unchanged");
    expect(await run(["A.rsp", "B.rsp"], compiler)).toBe(true);
    writeFileSync(path.join(root, "A.cs"), "public class A {}");
    expect(await run(["A.rsp", "B.rsp"], compiler)).toBe(false);
    expect(readFileSync(cached, "utf8")).toBe("unchanged");
    expect(existsSync(path.join(root, "B.dll"))).toBe(false);
  });
});
