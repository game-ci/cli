/**
 * SteamCMD's exit code alone is not a reliable success/failure signal - a
 * dropped Steam connection or a depot build failure can still exit 0, and a
 * genuinely successful upload can occasionally exit non-zero after the
 * upload itself completed. This heuristic (ported from a real, production
 * PowerShell deploy script) reads the actual output text instead, in this
 * priority order:
 *
 *  1. "Successfully finished" in the output - definitive success.
 *  2. Exit code 0 with no explicit error markers - treated as success
 *     (SteamCMD doesn't always print the confirmation line even on a real
 *     success).
 *  3. Otherwise: failure, with a specific reason extracted from known
 *     SteamCMD failure signatures where possible (a dropped connection and
 *     a missing-chunks list both mean the upload can usually just be
 *     retried, whereas a depot build failure means the content itself was
 *     rejected).
 */

export interface SteamCmdParseResult {
  success: boolean;
  /** The Steam BuildID, if one appears in the output. Empty string if not found, even on success. */
  buildId: string;
  /** Populated on failure with a specific, actionable reason where the output allows identifying one. */
  failureReason?: string;
  /**
   * SteamCMD reported "Failed to commit build": the upload finished but
   * SteamCMD could not confirm that Steam registered the build, which it
   * sometimes did (game-ci/cli#310). Steam's build history can settle it.
   */
  commitUnconfirmed?: boolean;
}

export function parseSteamCmdOutput(output: string, exitCode: number): SteamCmdParseResult {
  const buildIdMatch = /BuildID\s+(\d+)/.exec(output);
  const buildId = buildIdMatch ? buildIdMatch[1] : "";

  const successConfirmed = /Successfully finished/.test(output);
  const disconnected = /disconnected from steam/i.test(output);
  const errorBuildMatch = /ERROR!.*Build for depot\s+(\d+).*failed/i.exec(output);
  const errorBuild = /ERROR!.*Build for depot.*failed/i.test(output);
  const errorChunks = /ERROR!.*Failed to get list of missing chunks/i.test(output);
  const commitFailed = /ERROR!.*Failed to commit build for AppID\s+(\d+)\b/i.exec(output);
  const loginFailed = /Logging in.*FAILED|Login Failure/i.exec(output);

  if (successConfirmed) {
    return { success: true, buildId };
  }

  if (exitCode === 0 && !errorBuild && !errorChunks && !commitFailed) {
    return { success: true, buildId };
  }

  const reasons: string[] = [];
  if (disconnected) reasons.push("Steam connection dropped (request revoked)");
  if (errorChunks) reasons.push("failed to get list of missing chunks (lost connection)");
  if (errorBuild) {
    reasons.push(
      errorBuildMatch
        ? `depot build reported failure for depot ${errorBuildMatch[1]}`
        : "depot build reported failure",
    );
  }
  if (loginFailed) reasons.push("login failed");
  if (commitFailed) {
    reasons.push(
      `SteamCMD could not confirm the build commit for AppID ${commitFailed[1]}. ` +
        "Check the Steamworks build manager and target branch before retrying to avoid creating a duplicate build.",
    );
  }
  if (reasons.length === 0) {
    // No known failure signature matched - surface the tail of the actual
    // output instead of a bare exit code, which on its own gives a human
    // debugging a real failure nothing to go on (see game-ci/steam-deploy#92,
    // where "exit code 5" alone gave no clue whether it was an auth,
    // network, or Steam-side issue).
    const tail = output
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(-5)
      .join(" | ");
    reasons.push(tail ? `exit code ${exitCode}: ${tail}` : `exit code ${exitCode}`);
  }

  return { success: false, buildId: "", failureReason: reasons.join("; "), commitUnconfirmed: Boolean(commitFailed) };
}
