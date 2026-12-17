import { describe, it, expect } from "vitest";
import { SteamBuildVerifier, createRunMarker, type VerifierFetch } from "./steam-build-verifier";

const KEY = "publisher-key-secret";
const MARKER = "[game-ci 8f3a2c1d]";

type Answer = { status: number; body: unknown } | Error;

function scriptedFetch(answers: { builds?: Answer[]; betas?: Answer[] }) {
  const calls: Array<{ url: URL; headers: Record<string, string> }> = [];
  const queues = { builds: [...(answers.builds ?? [])], betas: [...(answers.betas ?? [])] };
  const fetch: VerifierFetch = async (input, init) => {
    const url = new URL(input);
    calls.push({ url, headers: init.headers });
    const queue = url.pathname.includes("GetAppBuilds") ? queues.builds : queues.betas;
    const answer = queue.length > 1 ? queue.shift()! : queue[0];
    if (!answer) throw new Error(`unexpected call to ${url.pathname}`);
    if (answer instanceof Error) throw answer;
    return new Response(typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body), {
      status: answer.status,
    });
  };
  return { fetch, calls };
}

const builds = (entries: Record<string, { Description: string }>) => ({
  status: 200,
  body: {
    response: {
      builds: Object.fromEntries(
        Object.entries(entries).map(([id, entry]) => [id, { BuildID: Number(id), CreationTime: 1, ...entry }]),
      ),
    },
  },
});

const betas = (entries: Record<string, number>) => ({
  status: 200,
  body: {
    response: { betas: Object.fromEntries(Object.entries(entries).map(([name, id]) => [name, { BuildID: id }])) },
  },
});

function verifier(fetch: VerifierFetch, attempts = 3) {
  const sleeps: number[] = [];
  const instance = new SteamBuildVerifier(KEY, {
    fetch,
    attempts,
    intervalMs: 10_000,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  return { instance, sleeps };
}

describe("createRunMarker", () => {
  it("makes a distinct game-ci marker for each run", () => {
    const first = createRunMarker();
    const second = createRunMarker();

    expect(first).toMatch(/^\[game-ci [0-9a-f]{16}\]$/);
    expect(second).not.toBe(first);
  });
});

describe("SteamBuildVerifier", () => {
  it("finds the build whose description carries this run's marker", async () => {
    const { fetch } = scriptedFetch({
      builds: [builds({ "100": { Description: "older build" }, "101": { Description: `default build ${MARKER}` } })],
    });

    const verdict = await verifier(fetch).instance.verify({ appId: "3570680", marker: MARKER, branch: "default" });

    expect(verdict).toEqual({ kind: "registered", buildId: "101", branch: "not-checked" });
  });

  it("sends the key in the x-webapi-key header, never in the URL", async () => {
    const { fetch, calls } = scriptedFetch({ builds: [builds({ "101": { Description: MARKER } })] });

    await verifier(fetch).instance.verify({ appId: "3570680", marker: MARKER, branch: "default" });

    expect(calls[0].headers["x-webapi-key"]).toBe(KEY);
    expect(calls[0].url.toString()).not.toContain(KEY);
    expect(calls[0].url.origin).toBe("https://partner.steam-api.com");
    expect(calls[0].url.searchParams.get("appid")).toBe("3570680");
  });

  it("asks past Steam's cache with a unique query value on every call", async () => {
    const { fetch, calls } = scriptedFetch({ builds: [builds({}), builds({ "101": { Description: MARKER } })] });

    await verifier(fetch).instance.verify({ appId: "1", marker: MARKER, branch: "default" });

    const unique = calls.map((call) => call.url.searchParams.get("gameci"));
    expect(unique[0]).toBeTruthy();
    expect(new Set(unique).size).toBe(calls.length);
  });

  it("asks again until the build shows up", async () => {
    const { fetch, calls } = scriptedFetch({
      builds: [builds({ "100": { Description: "older" } }), builds({ "101": { Description: MARKER } })],
    });
    const { instance, sleeps } = verifier(fetch);

    const verdict = await instance.verify({ appId: "1", marker: MARKER, branch: "default" });

    expect(verdict).toMatchObject({ kind: "registered", buildId: "101" });
    expect(calls).toHaveLength(2);
    expect(sleeps).toEqual([10_000]);
  });

  it("reports not-found once every attempt is spent", async () => {
    const { fetch, calls } = scriptedFetch({ builds: [builds({ "100": { Description: "another run [game-ci 0000]" } })] });
    const { instance, sleeps } = verifier(fetch, 3);

    const verdict = await instance.verify({ appId: "1", marker: MARKER, branch: "default" });

    expect(verdict).toEqual({ kind: "not-found" });
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([10_000, 10_000]);
  });

  it("confirms a beta branch points at the found build", async () => {
    const { fetch } = scriptedFetch({
      builds: [builds({ "101": { Description: MARKER } })],
      betas: [betas({ public: 90, beta: 101 })],
    });

    const verdict = await verifier(fetch).instance.verify({ appId: "1", marker: MARKER, branch: "beta" });

    expect(verdict).toEqual({ kind: "registered", buildId: "101", branch: "live" });
  });

  it("asks again while the beta branch still points at an older build", async () => {
    const { fetch } = scriptedFetch({
      builds: [builds({ "101": { Description: MARKER } })],
      betas: [betas({ beta: 90 }), betas({ beta: 101 })],
    });

    const verdict = await verifier(fetch).instance.verify({ appId: "1", marker: MARKER, branch: "beta" });

    expect(verdict).toEqual({ kind: "registered", buildId: "101", branch: "live" });
  });

  it("reports the build the beta branch points at when it never moves", async () => {
    const { fetch } = scriptedFetch({
      builds: [builds({ "101": { Description: MARKER } })],
      betas: [betas({ beta: 90 })],
    });

    const verdict = await verifier(fetch).instance.verify({ appId: "1", marker: MARKER, branch: "beta" });

    expect(verdict).toEqual({ kind: "registered", buildId: "101", branch: "not-live", liveBuildId: "90" });
  });

  it("reports a beta branch Steam does not list as not live", async () => {
    const { fetch } = scriptedFetch({
      builds: [builds({ "101": { Description: MARKER } })],
      betas: [betas({ public: 90 })],
    });

    const verdict = await verifier(fetch).instance.verify({ appId: "1", marker: MARKER, branch: "beta" });

    expect(verdict).toEqual({ kind: "registered", buildId: "101", branch: "not-live" });
  });

  it("reports the branch as unknown when Steam never lists the branches", async () => {
    const { fetch } = scriptedFetch({
      builds: [builds({ "101": { Description: MARKER } })],
      betas: [{ status: 500, body: "" }],
    });

    const verdict = await verifier(fetch, 2).instance.verify({ appId: "1", marker: MARKER, branch: "beta" });

    expect(verdict).toEqual({
      kind: "registered",
      buildId: "101",
      branch: "unknown",
      reason: "GetAppBetas answered HTTP 500",
    });
  });

  it.each(["default", "public", ""])("does not check branch %j, which SetLive cannot activate", async (branch) => {
    const { fetch, calls } = scriptedFetch({ builds: [builds({ "101": { Description: MARKER } })] });

    const verdict = await verifier(fetch).instance.verify({ appId: "1", marker: MARKER, branch });

    expect(verdict).toMatchObject({ branch: "not-checked" });
    expect(calls.every((call) => call.url.pathname.includes("GetAppBuilds"))).toBe(true);
  });

  it.each([401, 403])("explains a refused key (HTTP %i) without naming it, and stops asking", async (status) => {
    const { fetch, calls } = scriptedFetch({ builds: [{ status, body: "<html>Forbidden</html>" }] });

    const verdict = await verifier(fetch).instance.verify({ appId: "3570680", marker: MARKER, branch: "default" });

    expect(calls).toHaveLength(1);

    expect(verdict.kind).toBe("unverifiable");
    const reason = (verdict as { reason: string }).reason;
    expect(reason).toContain(`HTTP ${status}`);
    expect(reason).toContain("publisher key");
    expect(reason).toContain("3570680");
    expect(reason).not.toContain(KEY);
  });

  it("reports a refused key even when its body cannot be read", async () => {
    let calls = 0;
    const fetch: VerifierFetch = async () => {
      calls++;
      return { status: 403, ok: false, text: () => Promise.reject(new Error("body reset")) };
    };

    const verdict = await verifier(fetch).instance.verify({ appId: "3570680", marker: MARKER, branch: "default" });

    expect(calls).toBe(1);
    expect(verdict.kind).toBe("unverifiable");
    expect((verdict as { reason: string }).reason).toContain("HTTP 403");
  });

  it("keeps asking through a failing call and reports the last problem", async () => {
    const { fetch, calls } = scriptedFetch({ builds: [new Error("socket hang up")] });

    const verdict = await verifier(fetch, 2).instance.verify({ appId: "1", marker: MARKER, branch: "default" });

    expect(calls).toHaveLength(2);
    expect(verdict).toEqual({ kind: "unverifiable", reason: "GetAppBuilds failed: socket hang up" });
  });

  it("reports an answer without a build list as unverifiable", async () => {
    const { fetch } = scriptedFetch({ builds: [{ status: 200, body: { response: {} } }] });

    const verdict = await verifier(fetch, 1).instance.verify({ appId: "1", marker: MARKER, branch: "default" });

    expect(verdict).toEqual({ kind: "unverifiable", reason: "GetAppBuilds answered without a build list" });
  });

  it("reports an answer that is not JSON as unverifiable", async () => {
    const { fetch } = scriptedFetch({ builds: [{ status: 200, body: "<html></html>" }] });

    const verdict = await verifier(fetch, 1).instance.verify({ appId: "1", marker: MARKER, branch: "default" });

    expect(verdict).toEqual({ kind: "unverifiable", reason: "GetAppBuilds answered with something other than JSON" });
  });

  it("finds the build when Steam leaves the BuildID out of the entry", async () => {
    const { fetch } = scriptedFetch({
      builds: [{ status: 200, body: { response: { builds: { "101": { Description: MARKER } } } } }],
    });

    const verdict = await verifier(fetch).instance.verify({ appId: "1", marker: MARKER, branch: "default" });

    expect(verdict).toMatchObject({ kind: "registered", buildId: "101" });
  });
});
