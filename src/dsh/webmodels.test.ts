import { test } from "node:test";
import assert from "node:assert/strict";
import type { Config } from "../config.js";
import {
  parseDshWebCatalog,
  tokenFromWebUrl,
  cookieFromSetCookie,
  fetchDshWebModels,
  isLocalTarget,
  oneLine,
  parseLaunchLines,
  detectWebEndpoint,
  DEFAULT_WEB_LOG_PATHS,
  type RawResponse,
} from "./webmodels.js";
import { listDshModels, mergeDshModelIds, resetDshModelsCache, filterToAdvertised } from "./models.js";

// ── Parsing fixtures (no network) ─────────────────────────────────────────

/** The shape `session/modelCatalog` advertises (see dsh-api-session-controller
 *  `ModelCatalog`): provider-grouped models + the deployment default. */
const CATALOG = {
  default: { provider: "od", model: "deepseek-v4.1-flash" },
  routableProviders: ["od", "shangtang"],
  groups: [
    {
      id: "od",
      name: "opendesign",
      models: [
        { id: "deepseek-v4.1-flash", name: "deepseek-v4.1-flash" },
        { id: "claude-haiku-5.5", name: "claude-haiku-5.5" },
      ],
    },
    {
      id: "shangtang",
      name: "ddn",
      models: [{ id: "glm-5.3", name: "glm-5.3" }, "deepseek-v4-flash"],
    },
  ],
  failures: [{ id: "cursor", name: "cursor", message: "no credential" }],
};

test("parseDshWebCatalog: groups → provider/model ids, default + failures", () => {
  const parsed = parseDshWebCatalog(CATALOG);
  assert.deepEqual(parsed.models, [
    "od/deepseek-v4.1-flash",
    "od/claude-haiku-5.5",
    "shangtang/glm-5.3",
    "shangtang/deepseek-v4-flash",
  ]);
  assert.equal(parsed.defaultModel, "od/deepseek-v4.1-flash");
  assert.deepEqual(parsed.failures, ["cursor: no credential"]);
});

test("parseDshWebCatalog: tolerates unknown / drifted shapes without throwing", () => {
  assert.deepEqual(parseDshWebCatalog(undefined).models, []);
  assert.deepEqual(parseDshWebCatalog("nope").models, []);
  assert.deepEqual(parseDshWebCatalog({}).models, []);
  // A group without an id, and entries without ids, are skipped — never crash.
  assert.deepEqual(parseDshWebCatalog({ groups: [{ name: "x", models: [{ id: "a" }] }, { id: "p", models: [{}] }] }).models, []);
});

test("tokenFromWebUrl: the printed `?token=` is split off the base URL", () => {
  assert.deepEqual(tokenFromWebUrl("http://100.66.91.89:3080?token=abc123"), {
    url: "http://100.66.91.89:3080/",
    token: "abc123",
  });
  assert.deepEqual(tokenFromWebUrl("http://127.0.0.1:3080"), { url: "http://127.0.0.1:3080/", token: undefined });
  // Not a URL at all → passed through untouched.
  assert.deepEqual(tokenFromWebUrl("not a url"), { url: "not a url", token: undefined });
});

test("cookieFromSetCookie: picks the dsh-auth pair out of the header list", () => {
  assert.equal(
    cookieFromSetCookie({ "set-cookie": ["other=1; Path=/", "dsh-auth-abc=v2.x.y; Max-Age=60; HttpOnly"] }),
    "dsh-auth-abc=v2.x.y",
  );
  assert.equal(cookieFromSetCookie({}), undefined);
});

test("isLocalTarget: loopback / RFC1918 / tailnet CGNAT go direct, the rest via proxy", () => {
  for (const local of ["127.0.0.1", "localhost", "10.1.2.3", "192.168.1.5", "172.16.0.1", "100.66.91.89", "[::1]", "mac.local"]) {
    assert.equal(isLocalTarget(local), true, local);
  }
  for (const remote of ["8.8.8.8", "1.1.1.1", "example.com", "172.32.0.1"]) {
    assert.equal(isLocalTarget(remote), false, remote);
  }
});

test("oneLine flattens and truncates", () => {
  assert.equal(oneLine("a\nb   c"), "a b c");
  assert.equal(oneLine("x".repeat(200), 10), "xxxxxxxxx…");
});

// ── The two-step HTTP handshake (fixture request, not network) ────────────

function mkRequest(responses: Array<Partial<RawResponse>>) {
  const calls: { url: string; method: string; headers?: Record<string, string>; body?: string }[] = [];
  const request = async (url: string, opts: { method: string; headers?: Record<string, string>; body?: string }): Promise<RawResponse> => {
    calls.push({ url, ...opts });
    const next = responses.shift();
    if (!next) throw new Error("unexpected extra request");
    return { status: next.status ?? 200, headers: next.headers ?? {}, body: next.body ?? "" };
  };
  return { calls, request };
}

test("fetchDshWebModels: /connect mints a cookie, then POSTs the RPC envelope", async () => {
  const { calls, request } = mkRequest([
    { status: 302, headers: { "set-cookie": ["dsh-auth-h=v2.sig; HttpOnly"], location: "./api/remote.mux" } },
    { status: 200, body: JSON.stringify({ type: "server-response", rpcId: "x", result: { ok: true, value: CATALOG } }) },
  ]);
  let clock = 0;
  const catalog = await fetchDshWebModels({
    url: "http://100.66.91.89:3080",
    token: "tok",
    request: request as never,
    now: () => (clock += 250),
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.url, "http://100.66.91.89:3080/connect?token=tok&interactions=none");
  assert.equal(calls[1]!.url, "http://100.66.91.89:3080/api/session/modelCatalog");
  assert.equal(calls[1]!.method, "POST");
  assert.equal(calls[1]!.headers?.cookie, "dsh-auth-h=v2.sig");
  const body = JSON.parse(calls[1]!.body!);
  assert.equal(body.type, "client-request");
  assert.equal(body.method, "session/modelCatalog");
  assert.deepEqual(body.payload, { args: {} });
  assert.ok(typeof body.rpcId === "string" && body.rpcId.length > 0);
  assert.equal(catalog.models.length, 4);
  assert.equal(catalog.defaultModel, "od/deepseek-v4.1-flash");
  assert.equal(catalog.endpoint, "100.66.91.89:3080");
  assert.equal(catalog.elapsedMs, 250);
  // The token must never leak into the reported endpoint.
  assert.ok(!catalog.endpoint.includes("tok"));
});

test("fetchDshWebModels: rejects on 401/403, a missing cookie, an RPC error and an empty catalog", async () => {
  await assert.rejects(
    fetchDshWebModels({ url: "http://h:1", token: "t", request: mkRequest([{ status: 401 }]).request as never }),
    /token 可能已过期/,
  );
  await assert.rejects(
    fetchDshWebModels({
      url: "http://h:1",
      token: "t",
      request: mkRequest([{ status: 302, headers: {} }]).request as never,
    }),
    /未下发会话 cookie/,
  );
  await assert.rejects(
    fetchDshWebModels({
      url: "http://h:1",
      token: "t",
      request: mkRequest([
        { status: 302, headers: { "set-cookie": ["dsh-auth-h=v; HttpOnly"] } },
        { status: 200, body: JSON.stringify({ type: "server-response", result: { ok: false, error: { code: "gateway/x", message: "boom" } } }) },
      ]).request as never,
    }),
    /boom/,
  );
  await assert.rejects(
    fetchDshWebModels({
      url: "http://h:1",
      token: "t",
      request: mkRequest([
        { status: 302, headers: { "set-cookie": ["dsh-auth-h=v"] } },
        { status: 200, body: JSON.stringify({ type: "server-response", result: { ok: true, value: { groups: [] } } }) },
      ]).request as never,
    }),
    /空的模型目录/,
  );
});

test("fetchDshWebModels: no token at all fails before any request", async () => {
  const { calls, request } = mkRequest([]);
  await assert.rejects(fetchDshWebModels({ url: "http://h:1", request: request as never }), /webToken/);
  assert.equal(calls.length, 0);
});

// ── The three-layer chain + cache TTL ─────────────────────────────────────

function mkConfig(over: Partial<Config["dsh"]> = {}): Config {
  return {
    backend: "dsh",
    dsh: {
      models: ["curated/model"],
      autoApprove: true,
      timeoutMs: 600000,
      webTimeoutMs: 100,
      ...over,
    },
    claude: { models: [] },
  } as unknown as Config;
}

test("mergeDshModelIds: curated first, deduped, order preserved, capped at 50", () => {
  assert.deepEqual(mergeDshModelIds(["a", "b"], ["b", "c"]), ["a", "b", "c"]);
  const many = Array.from({ length: 80 }, (_, i) => `m${i}`);
  assert.equal(mergeDshModelIds(many).length, 50);
});

test("listDshModels: web wins when configured and healthy (curated merged first)", async () => {
  resetDshModelsCache();
  const cfg = mkConfig({ webUrl: "http://100.66.91.89:3080", webToken: "tok" });
  const result = await listDshModels(cfg, {
    web: async () => ({
      source: "web",
      models: mergeDshModelIds(["curated/model"], ["od/deepseek-v4.1-flash", "shangtang/glm-5.3"]),
      defaultModel: "od/deepseek-v4.1-flash",
      note: "stub web note",
    }),
  });
  assert.equal(result.source, "web");
  assert.deepEqual(result.models, ["curated/model", "od/deepseek-v4.1-flash", "shangtang/glm-5.3"]);
  assert.equal(result.defaultModel, "od/deepseek-v4.1-flash");
  assert.match(result.note, /stub web note/);
});

test("listDshModels: web failure degrades to the ACP layer with the reason in the note", async () => {
  resetDshModelsCache();
  const result = await listDshModels(mkConfig({ webUrl: "http://100.66.91.89:3080", webToken: "tok" }), {
    web: async () => {
      throw new Error("HTTP 401");
    },
    acp: ["acp/one", "acp/two"],
  });
  assert.equal(result.source, "acp");
  assert.deepEqual(result.models, ["curated/model", "acp/one", "acp/two"]);
  assert.match(result.note, /web 不可用/);
  assert.match(result.note, /HTTP 401/);
});

test("listDshModels: both live layers failing leaves the curated static list", async () => {
  resetDshModelsCache();
  const result = await listDshModels(mkConfig({ webUrl: "http://100.66.91.89:3080", webToken: "tok" }), {
    web: async () => {
      throw new Error("boom");
    },
    acp: async () => {
      throw new Error("acp down");
    },
  });
  assert.equal(result.source, "static");
  assert.deepEqual(result.models, ["curated/model"]);
  assert.match(result.note, /web: boom/);
  assert.match(result.note, /ACP: acp down/);
});

test("listDshModels: an empty web catalog is treated as a miss and falls through", async () => {
  resetDshModelsCache();
  const result = await listDshModels(mkConfig({ webUrl: "http://h:1", webToken: "t" }), {
    web: async () => ({ source: "web", models: [], note: "empty" }),
    acp: ["acp/one"],
  });
  assert.equal(result.source, "acp", "empty web list must not shadow ACP");
  assert.deepEqual(result.models, ["curated/model", "acp/one"]);
});

test("listDshModels: no webUrl and no launch line on disk skips layer 1 entirely", async () => {
  resetDshModelsCache();
  // `detect` = the launch-log scan; returning undefined means "no service found".
  const result = await listDshModels(mkConfig(), { detect: async () => undefined, acp: ["acp/one"] });
  assert.equal(result.source, "acp");
  assert.deepEqual(result.models, ["curated/model", "acp/one"]);
});

test("listDshModels: a configured webUrl wins over launch-log auto-detection", async () => {
  resetDshModelsCache();
  let detected = 0;
  const result = await listDshModels(mkConfig({ webUrl: "http://h:1", webToken: "t" }), {
    detect: async () => {
      detected += 1;
      return undefined;
    },
    web: async () => ({ source: "web", models: ["od/x"], note: "web ok" }),
    acp: [],
  });
  assert.equal(result.source, "web");
  assert.equal(detected, 0, "explicit config must not fall back to the log scan");
});

test("listDshModels: with no webUrl the launch-log scan runs before layer 1 is skipped", async () => {
  resetDshModelsCache();
  let detected = 0;
  const result = await listDshModels(mkConfig(), {
    detect: async () => {
      detected += 1;
      return undefined; // nothing on disk → layer 1 falls through to ACP
    },
    acp: ["acp/one"],
  });
  assert.equal(detected, 1, "the log scan must run when dsh.webUrl is unset");
  assert.equal(result.source, "acp");
});

test("listDshModels: success is cached for 10 minutes, failure for 60 seconds", async () => {
  resetDshModelsCache();
  let clock = 1_000_000;
  const now = () => clock;
  const cfg = mkConfig({ webUrl: "http://100.66.91.89:3080", webToken: "tok" });

  let calls = 0;
  const ok = async () => {
    calls += 1;
    return { source: "web" as const, models: ["web/one"], note: "ok" };
  };
  const first = await listDshModels(cfg, { web: ok, acp: [], now });
  clock += 9 * 60 * 1000;
  await listDshModels(cfg, { web: ok, acp: [], now });
  assert.equal(calls, 1, "within the success window the cache answers");
  assert.equal(first.source, "web");
  clock += 2 * 60 * 1000;
  await listDshModels(cfg, { web: ok, acp: [], now });
  assert.equal(calls, 2, "past 10 minutes it refreshes");

  // Failure window: 60s. A failed run ends on the curated list; the TTL keys off
  // the failure flag, so a non-empty curated list cannot make it look successful.
  resetDshModelsCache();
  clock = 1_000_000;
  let failCalls = 0;
  const fail = async (): Promise<never> => {
    failCalls += 1;
    throw new Error("nope");
  };
  await listDshModels(cfg, { web: fail, acp: async () => { throw new Error("acp down"); }, now });
  clock += 30 * 1000;
  await listDshModels(cfg, { web: fail, acp: async () => { throw new Error("acp down"); }, now });
  assert.equal(failCalls, 1, "failure cached for 60s");
  clock += 40 * 1000;
  await listDshModels(cfg, { web: fail, acp: async () => { throw new Error("acp down"); }, now });
  assert.equal(failCalls, 2, "past 60s it retries");
});

// ── Launch-line recovery (rotating token) ─────────────────────────────────

/** A pm2 log excerpt: two launches of the service, oldest first. */
const PM2_LOG = [
  "[2026-11-20T08:33:01] dsh web: http://100.66.91.89:3080/?token=OLDTOKENaa11",
  "some unrelated line about a session",
  "[2026-12-03T06:10:02] dsh web: http://100.66.91.89:3080/?token=NEWTOKENbb22",
  "listening on 100.66.91.89:3080",
].join("\n");

test("parseLaunchLines: picks up every launch line, in file order", () => {
  const hits = parseLaunchLines(PM2_LOG);
  assert.equal(hits.length, 2);
  assert.deepEqual(hits[0], { url: "http://100.66.91.89:3080", token: "OLDTOKENaa11" });
  assert.deepEqual(hits[1], { url: "http://100.66.91.89:3080", token: "NEWTOKENbb22" });
  // URL-encoded tokens are decoded; junk lines are ignored.
  assert.deepEqual(parseLaunchLines("dsh web: http://h:1?token=a%2Db"), [{ url: "http://h:1", token: "a-b" }]);
  assert.equal(parseLaunchLines("nothing here").length, 0);
});

test("detectWebEndpoint: newest launch line wins, older tokens kept as candidates", async () => {
  const ep = await detectWebEndpoint({ read: (path) => (path === DEFAULT_WEB_LOG_PATHS[0] ? PM2_LOG : "") });
  assert.ok(ep);
  assert.equal(ep.url, "http://100.66.91.89:3080");
  assert.equal(ep.source, DEFAULT_WEB_LOG_PATHS[0]);
  // Most recent first, so the handshake tries the live token before stale ones.
  assert.deepEqual(ep.tokens, ["NEWTOKENbb22", "OLDTOKENaa11"]);
});

test("detectWebEndpoint: unreadable logs and host mismatches are skipped", async () => {
  const missing = await detectWebEndpoint({ read: () => { throw new Error("ENOENT"); } });
  assert.equal(missing, undefined);
  const wrongHost = await detectWebEndpoint({ host: "127.0.0.1:3080", read: () => PM2_LOG });
  assert.equal(wrongHost, undefined);
  const rightHost = await detectWebEndpoint({ host: "100.66.91.89:3080", read: () => PM2_LOG });
  assert.equal(rightHost?.url, "http://100.66.91.89:3080");
});

test("fetchDshWebModels: a stale token is skipped and the rotated one is used", async () => {
  const { calls, request } = mkRequest([
    { status: 401, body: "unauthorized" }, // OLDTOKENaa11 — process restarted since
    { status: 302, headers: { "set-cookie": ["dsh-auth-h=v2.sig; HttpOnly"] } },
    { status: 200, body: JSON.stringify({ type: "server-response", rpcId: "x", result: { ok: true, value: CATALOG } }) },
  ]);
  const result = await fetchDshWebModels({
    url: "http://h:1",
    tokens: ["OLDTOKENaa11", "NEWTOKENbb22"],
    request: request as never,
  });
  assert.equal(calls.length, 3);
  assert.match(calls[0]?.url ?? "", /token=OLDTOKENaa11/);
  assert.match(calls[1]?.url ?? "", /token=NEWTOKENbb22/);
  assert.equal(calls[2]?.method, "POST");
  assert.ok(result.models.length >= 2, `got ${result.models.length}`);
});

test("fetchDshWebModels: all candidates rejected → one actionable error", async () => {
  await assert.rejects(
    fetchDshWebModels({
      url: "http://h:1",
      tokens: ["a", "b"],
      request: mkRequest([{ status: 401 }, { status: 403 }]).request as never,
    }),
    /均被拒/,
  );
});

// ── Web catalog ∩ ACP catalog (only runnable models reach /models) ────────

test("filterToAdvertised: web-only routes are dropped, order kept", () => {
  const web = ["od/deepseek-v4.1-flash", "antigravity/gemini-4-hydrogen", "deepseek-account/deepseek-flash"];
  const acp = ["deepseek-official/deepseek-v4-flash", "deepseek-account/deepseek-flash"];
  const r = filterToAdvertised(web, acp);
  assert.deepEqual(r.models, ["deepseek-account/deepseek-flash"]);
  assert.equal(r.dropped, 2);
  // No advertised ids (runtime unknown) must not empty the list.
  assert.deepEqual(filterToAdvertised(web, []), { models: web, dropped: 0 });
});

test("listDshModels: the pick list is the intersection of web and ACP", async () => {
  resetDshModelsCache();
  const result = await listDshModels(mkConfig({ webUrl: "http://h:1", webToken: "t" }), {
    web: async () => ({
      source: "web",
      models: ["od/deepseek-v4.1-flash", "deepseek-account/deepseek-flash"],
      note: "web ok",
    }),
    acp: ["deepseek-account/deepseek-flash"],
  });
  assert.equal(result.models.includes("od/deepseek-v4.1-flash"), false, "web-only model must not be offered");
});
