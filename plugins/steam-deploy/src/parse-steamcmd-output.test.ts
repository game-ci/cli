import { describe, it, expect } from "vitest";
import { parseSteamCmdOutput } from "./parse-steamcmd-output";

describe("parseSteamCmdOutput", () => {
  it.each([0, 6])("reports an unconfirmed Steam build commit at exit %i", (exitCode) => {
    const result = parseSteamCmdOutput("ERROR! Failed to commit build for AppID 3570680 : Failure", exitCode);
    expect(result.success).toBe(false);
    expect(result.failureReason).toContain("AppID 3570680");
    expect(result.failureReason).toContain("Check the Steamworks build manager");
    expect(result.commitUnconfirmed).toBe(true);
  });

  it("flags only an unconfirmed commit as one Steam can be asked about", () => {
    const result = parseSteamCmdOutput("ERROR! Build for depot 1001 failed : Invalid Parameter", 6);

    expect(result.success).toBe(false);
    expect(result.commitUnconfirmed).toBe(false);
  });
  it("reports success and captures the BuildID when the output explicitly confirms success", () => {
    const output = "Uploading content...\nSuccessfully finished AppID 123 build (BuildID 45678910).\n";

    const result = parseSteamCmdOutput(output, 0);

    expect(result.success).toBe(true);
    expect(result.buildId).toBe("45678910");
  });

  it("treats exit code 0 with no explicit confirmation and no error markers as success", () => {
    // Real SteamCMD behavior: it doesn't always print the confirmation line even on a genuine success.
    const output = "Uploading content...\ndone.\n";

    const result = parseSteamCmdOutput(output, 0);

    expect(result.success).toBe(true);
    expect(result.buildId).toBe("");
  });

  it("reports failure with a specific reason when the Steam connection dropped", () => {
    const output = "Logging in...\ndisconnected from steam\n";

    const result = parseSteamCmdOutput(output, 1);

    expect(result.success).toBe(false);
    expect(result.failureReason).toContain("connection dropped");
  });

  it("reports failure with a specific reason when the depot build itself failed, even at exit code 0", () => {
    // Real SteamCMD behavior: a depot build failure can still exit 0 - the output text is the
    // only reliable signal, which is exactly why exit code alone isn't trusted here.
    const output = "ERROR! Build for depot 1000 failed.\n";

    const result = parseSteamCmdOutput(output, 0);

    expect(result.success).toBe(false);
    expect(result.failureReason).toContain("depot build reported failure");
  });

  it("reports failure with a specific reason when the missing-chunks list failed", () => {
    const output = "ERROR! Failed to get list of missing chunks.\n";

    const result = parseSteamCmdOutput(output, 1);

    expect(result.success).toBe(false);
    expect(result.failureReason).toContain("missing chunks");
  });

  it("falls back to the exit code plus the tail of the output when no known failure signature is present", () => {
    const output = "Something unexpected happened.\n";

    const result = parseSteamCmdOutput(output, 7);

    expect(result.success).toBe(false);
    expect(result.failureReason).toBe("exit code 7: Something unexpected happened.");
  });

  it("falls back to a bare exit code when the output is empty", () => {
    const result = parseSteamCmdOutput("", 5);

    expect(result.success).toBe(false);
    expect(result.failureReason).toBe("exit code 5");
  });

  it("reports failure with a specific reason when login failed", () => {
    const output = "Logging in user 'someuser' to Steam Public...FAILED (Invalid Password)\n";

    const result = parseSteamCmdOutput(output, 5);

    expect(result.success).toBe(false);
    expect(result.failureReason).toContain("login failed");
  });
});
