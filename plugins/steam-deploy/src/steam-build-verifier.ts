import { randomBytes } from "node:crypto";

/**
 * Asks Steam whether a build SteamCMD could not confirm was registered after
 * all. SteamCMD sometimes reports "Failed to commit build" for a build that
 * Steam did register (game-ci/cli#310), and a blind retry then uploads a
 * duplicate.
 *
 * Steam's build history only links a build to this run through its
 * description, so the deploy writes a unique run marker into it and this
 * looks for that marker. A recent build of the same app alone proves nothing.
 *
 * Valve documents the calls (https://partner.steamgames.com/doc/webapi/ISteamApps)
 * but not their answers. The parsers read the shape independent clients read:
 * `response.builds` and `response.betas`, maps keyed by build ID and branch
 * name, with `BuildID` and `Description` fields.
 */

/** The slice of `fetch` the verifier uses, so the plugin needs no DOM types. */
export interface VerifierResponse {
  status: number;
  ok: boolean;
  text(): Promise<string>;
}

export type VerifierFetch = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<VerifierResponse>;

export interface SteamBuildLookup {
  appId: string;
  /** The run marker written into this deploy's build description. */
  marker: string;
  /** The branch SteamCMD was asked to set live. */
  branch: string;
}

export type BranchState =
  /** The default branch, which SetLive cannot activate, so there is nothing to check. */
  | "not-checked"
  | "live"
  | "not-live"
  | "unknown";

export type CommitVerdict =
  | { kind: "registered"; buildId: string; branch: BranchState; liveBuildId?: string; reason?: string }
  | { kind: "not-found" }
  | { kind: "unverifiable"; reason: string };

export interface SteamBuildVerifierOptions {
  fetch?: VerifierFetch;
  sleep?: (ms: number) => Promise<void>;
  attempts?: number;
  intervalMs?: number;
}

const PARTNER_API = "https://partner.steam-api.com/ISteamApps";
const BUILDS_TO_READ = 20;
const REQUEST_TIMEOUT_MS = 15_000;

/** Branch names SetLive cannot activate: Valve sets the default branch live by hand only. */
const DEFAULT_BRANCHES = new Set(["", "default", "public"]);

export function createRunMarker(): string {
  return `[game-ci ${randomBytes(8).toString("hex")}]`;
}

/** `final` marks a problem asking again cannot fix, such as a refused key. */
type Answer<T> = { ok: true; value: T } | { ok: false; reason: string; final?: boolean };

function field(entry: unknown, name: string): unknown {
  if (!entry || typeof entry !== "object") return undefined;
  const wanted = name.toLowerCase();
  const key = Object.keys(entry).find((candidate) => candidate.toLowerCase() === wanted);
  return key === undefined ? undefined : (entry as Record<string, unknown>)[key];
}

function entries(body: unknown, listName: string): Array<[string, unknown]> | undefined {
  const list = field(field(body, "response"), listName);
  if (!list || typeof list !== "object") return undefined;
  return Array.isArray(list) ? list.map((entry, index) => [String(index), entry]) : Object.entries(list);
}

function idOf(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isInteger(value)) return String(value);
  if (typeof value === "string" && /^\d+$/.test(value)) return value;
  return undefined;
}

export class SteamBuildVerifier {
  private readonly fetch: VerifierFetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly attempts: number;
  private readonly intervalMs: number;
  private requestCount = 0;

  constructor(
    private readonly apiKey: string,
    options: SteamBuildVerifierOptions = {},
  ) {
    this.fetch = options.fetch ?? ((url, init) => (globalThis as unknown as { fetch: VerifierFetch }).fetch(url, init));
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.attempts = Math.max(1, options.attempts ?? 6);
    this.intervalMs = options.intervalMs ?? 10_000;
  }

  async verify(lookup: SteamBuildLookup): Promise<CommitVerdict> {
    const checksBranch = !DEFAULT_BRANCHES.has(lookup.branch.trim().toLowerCase());
    let lastProblem: string | undefined;
    let found: Extract<CommitVerdict, { kind: "registered" }> | undefined;

    for (let attempt = 1; attempt <= this.attempts; attempt++) {
      if (attempt > 1) await this.sleep(this.intervalMs);

      if (!found) {
        const build = await this.findBuild(lookup);
        if (!build.ok) {
          if (build.final) return { kind: "unverifiable", reason: build.reason };
          lastProblem = build.reason;
          continue;
        }
        if (!build.value) continue;
        found = { kind: "registered", buildId: build.value, branch: "not-checked" };
        if (!checksBranch) return found;
      }

      const live = await this.liveBuildOf(lookup.appId, lookup.branch);
      if (!live.ok) {
        found = { kind: "registered", buildId: found.buildId, branch: "unknown", reason: live.reason };
        if (live.final) return found;
        continue;
      }
      found = { kind: "registered", buildId: found.buildId, branch: "not-live" };
      if (live.value === found.buildId) return { ...found, branch: "live" };
      if (live.value) found.liveBuildId = live.value;
    }

    if (found) return found;
    return lastProblem ? { kind: "unverifiable", reason: lastProblem } : { kind: "not-found" };
  }

  private async findBuild(lookup: SteamBuildLookup): Promise<Answer<string | undefined>> {
    const body = await this.get("GetAppBuilds", lookup.appId, {
      count: String(BUILDS_TO_READ),
      depot_details: "false",
    });
    if (!body.ok) return body;

    const builds = entries(body.value, "builds");
    if (!builds) return { ok: false, reason: "GetAppBuilds answered without a build list" };

    const matches = builds
      .filter(([, entry]) => String(field(entry, "Description") ?? "").includes(lookup.marker))
      .map(([key, entry]) => idOf(field(entry, "BuildID")) ?? idOf(key))
      .filter((id): id is string => id !== undefined)
      .sort((one, other) => Number(other) - Number(one));
    return { ok: true, value: matches[0] };
  }

  private async liveBuildOf(appId: string, branch: string): Promise<Answer<string | undefined>> {
    const body = await this.get("GetAppBetas", appId, {});
    if (!body.ok) return body;

    const betas = entries(body.value, "betas");
    if (!betas) return { ok: false, reason: "GetAppBetas answered without a branch list" };

    const wanted = branch.trim().toLowerCase();
    const match = betas.find(([name]) => name.toLowerCase() === wanted);
    return { ok: true, value: match ? idOf(field(match[1], "BuildID")) : undefined };
  }

  private async get(method: string, appId: string, query: Record<string, string>): Promise<Answer<unknown>> {
    const url = new URL(`${PARTNER_API}/${method}/v1/`);
    url.searchParams.set("appid", appId);
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
    // Steam's cache can serve an answer up to an hour old, and a unique
    // query value is the only way past it.
    url.searchParams.set("gameci", `${Date.now()}-${++this.requestCount}`);

    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), REQUEST_TIMEOUT_MS);
    const failed = (error: unknown): Answer<unknown> => ({
      ok: false,
      reason: `${method} failed: ${error instanceof Error ? error.message : String(error)}`,
    });
    let text: string;
    try {
      let response: VerifierResponse;
      try {
        response = await this.fetch(url.toString(), {
          headers: { "x-webapi-key": this.apiKey },
          signal: timeout.signal,
        });
      } catch (error) {
        return failed(error);
      }

      // Judged by the status alone: a refusal stands even when its body cannot be read.
      if (response.status === 401 || response.status === 403) {
        return {
          ok: false,
          final: true,
          reason:
            `Steam refused STEAM_WEB_API_KEY for ${method} (HTTP ${response.status}). ` +
            `Use a publisher key whose group owns app ${appId}; if the key is locked to IP addresses, this runner's address must be on the list.`,
        };
      }
      if (!response.ok) return { ok: false, reason: `${method} answered HTTP ${response.status}` };

      try {
        text = await response.text();
      } catch (error) {
        return failed(error);
      }
    } finally {
      clearTimeout(timer);
    }

    try {
      return { ok: true, value: JSON.parse(text) };
    } catch {
      return { ok: false, reason: `${method} answered with something other than JSON` };
    }
  }
}
