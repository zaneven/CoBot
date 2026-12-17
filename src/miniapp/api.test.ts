import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, existsSync, writeFileSync } from "node:fs";
import zlib from "node:zlib";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AdminServer, isLoopbackAddress, resolveClientIp } from "../admin/server.js";
import { Store } from "../store/db.js";
import { Registry } from "../registry/registry.js";
import { cleanProjectName, startOfDayMs, type MiniAppDeps } from "./api.js";
import type { TranscriptTurn } from "../claude/transcript.js";
import { getVersion } from "../version.js";
import { approvalManager, type ApprovalCtx } from "../bot/approval.js";
import { dialogManager } from "../bot/dialog.js";
import type { PermissionRequest } from "../claude/types.js";
import type { Config } from "../config.js";

const PORT = 18170;const USER = 123;
const TOKEN = "dummy-test-token";

/** The only place a token literal is allowed in tests: obvious fake values. */
function signedInitData(token: string, userId = USER): string {
  const fields: Record<string, string> = {
    query_id: "AAHdF6IQAAAAAN0XohDhrOrc",
    user: JSON.stringify({ id: userId, first_name: "Alice" }),
    auth_date: String(Math.floor(Date.now() / 1000)),
  };
  const dataCheckString = Object.keys(fields)
    .sort()
    .map((k) => `${k}=${fields[k]}`)
    .join("\n");
  const secret = createHmac("sha256", "WebAppData").update(token).digest();
  const hash = createHmac("sha256", secret).update(dataCheckString).digest("hex");
  return new URLSearchParams({ ...fields, hash }).toString();
}

/** Each test gets its own port. Reusing one port while the previous test's
 *  server shuts down makes fetch's keep-alive pool hand out a socket that the
 *  closed server then resets (intermittent ECONNRESET). */
let nextPort = PORT;

function makeConfig(devRoots: string[]): Config {
  const port = nextPort++;
  return {
    telegramToken: TOKEN,
    telegramBots: [{ id: "default", token: TOKEN, allowedUsers: new Set([USER]) }],
    allowedUsers: new Set([USER]),
    concurrency: { maxParallelTasks: 3, projectLock: "serialize" },
    backend: "claude",
    claude: { permissionMode: "acceptEdits", allowDangerousSkip: false, taskTimeoutMs: 600000, models: [], model: "claude-config-default" },
    opencode: { models: [], autoApprove: true, timeoutMs: 600000 },
    agy: { models: [], autoApprove: true, timeoutMs: 600000 },
    dsh: { models: [], autoApprove: true, timeoutMs: 600000, webTimeoutMs: 5000 },
    admin: { enabled: true, host: "127.0.0.1", port, apiKey: "test-secret-key", authEnabled: true },
    miniapp: { enabled: true, baseUrl: "https://cobot.example.com" },
    dbPath: ":memory:",
    projects: [resolve("/tmp")],
    devRoots,
    telegram: { maxEditChars: 3500, pollTimeout: 30, flushMs: 900 },
    hermes: { enabled: false },
    logLevel: "info",
  };
}

type Args = { base: string; store: Store; registry: Registry; roots: string };

/** `extraDeps` overrides individual Mini App deps (the transcript reader in tests). */
async function withServer<T>(fn: (args: Args) => Promise<T>, apis?: Map<string, unknown>, extraDeps: Partial<MiniAppDeps> = {}): Promise<T> {
  const roots = mkdtempSync(join(tmpdir(), "cobot-miniapp-"));
  mkdirSync(join(roots, "Alpha"));
  mkdirSync(join(roots, "beta"));
  const store = new Store(":memory:");
  const registry = new Registry(store);
  // Args 4–7 (cronManager, configPath, registries, cronManagers) keep their defaults.
  const server = new AdminServer(makeConfig([roots]), store, registry, undefined, undefined, undefined, undefined, undefined, apis as never);
  Object.assign((server as unknown as { miniappDeps: MiniAppDeps }).miniappDeps, extraDeps);
  await server.start();
  try {
    return await fn({ base: `http://127.0.0.1:${server.getPort()}`, store, registry, roots });
  } finally {
    server.stop();
    rmSync(roots, { recursive: true, force: true });
  }
}

async function call(base: string, path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const method = init.method ?? (init.body !== undefined ? "POST" : "GET");
  const headers: Record<string, string> = { "x-telegram-init-data": signedInitData(TOKEN), ...(init.headers ?? {}) };
  let payload: string | undefined;
  if (init.body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(init.body);
  }
  const res = await fetch(base + path, { method, headers, body: payload }).catch((err: unknown) => {
    // Surface the socket-level cause instead of a bare "fetch failed".
    const cause = (err as { cause?: { code?: string; message?: string } })?.cause;
    throw new Error(`fetch ${method} ${path} failed: ${cause?.code ?? ""} ${cause?.message ?? String(err)}`);
  });
  const text = await res.text();
  let json: unknown;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json };
}

const post = (base: string, path: string, body: unknown) => call(base, path, { body });

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

/** A pending approval on the process-wide manager, owned by `chatId`. */
function pendingApproval(api: unknown, chatId: number) {
  const req: PermissionRequest = {
    requestId: `miniapp-${Math.random().toString(36).slice(2)}`,
    toolUseID: "tu-1",
    toolName: "Bash",
    input: { command: "rm -rf /tmp/x" },
    cwd: "/proj",
  };
  const ctx: ApprovalCtx = { api: api as never, chatId, indicator: { activity() {} } as never, mode: "interactive", skipTools: new Set(), timeoutMs: 60_000, timeoutAction: "deny" };
  return { promise: approvalManager.request(req, ctx, new AbortController().signal) };
}

test("miniapp api: no header → 401 missing; bad signature → 401; user not allowed → 403", async () => {
  await withServer(async ({ base }) => {
    const none = await call(base, "/miniapp/api/state", { headers: { "x-telegram-init-data": "" } });
    assert.equal(none.status, 401);
    assert.equal((none.json as { code: string }).code, "missing");

    const wrong = await call(base, "/miniapp/api/state", { headers: { "x-telegram-init-data": signedInitData("some-other-dummy-token") } });
    assert.equal(wrong.status, 401);
    assert.equal((wrong.json as { code: string }).code, "bad-signature");

    const stranger = await call(base, "/miniapp/api/state", { headers: { "x-telegram-init-data": signedInitData(TOKEN, 999) } });
    assert.equal(stranger.status, 403);
    assert.equal((stranger.json as { code: string }).code, "unauthorized");

    // The admin API key grants nothing on the Mini App surface.
    const adminKey = await call(base, "/miniapp/api/state", { headers: { "x-telegram-init-data": "", Authorization: "Bearer test-secret-key" } });
    assert.equal(adminKey.status, 401);
  });
});

test("miniapp api: GET /state returns the documented shape, bound and unbound", async () => {
  await withServer(async ({ base, store, roots }) => {
    const empty = await call(base, "/miniapp/api/state");
    assert.equal(empty.status, 200);
    const s0 = (empty.json as { state: Record<string, any> }).state;
    assert.equal(s0.project, null);
    assert.equal(s0.sessionId, null);
    assert.equal(s0.running, null);

    store.upsertBinding(USER, join(roots, "Alpha"), "session-abcdef-1234");
    const r = await call(base, "/miniapp/api/state");
    const s = (r.json as { state: Record<string, any> }).state;
    assert.equal(s.botId, "default");
    assert.equal(s.chatId, USER);
    assert.deepEqual(s.project, { bound: true, path: join(roots, "Alpha"), name: "Alpha" });
    assert.deepEqual(s.engine, { selected: null, effective: "claude", default: "claude" });
    // model.effective = selected ?? engine config default
    assert.deepEqual(s.model, { selected: null, effective: "claude-config-default", default: "claude-config-default" });
    assert.equal(s.sessionId, "session-abcdef-1234");
    assert.equal(s.auto, false);
    assert.equal(s.approvalMode, "auto");
    assert.equal(s.contextUsagePct, null);
    assert.equal(s.queuedCount, 0);
    assert.deepEqual(s.today, { tasks: 0, costUsd: 0, tokens: 0, windowStart: startOfDayMs(Date.now()) });
    assert.equal(s.server.version, getVersion());
    assert.ok(s.server.uptimeSeconds >= 0);
  });
});

test("miniapp api: POST /engine changes the binding engine, clears the session; dsh reports availability", async () => {
  await withServer(async ({ base, store, roots }) => {
    store.upsertBinding(USER, join(roots, "Alpha"), "session-keep-me");
    const r = await post(base, "/miniapp/api/engine", { engine: "opencode" });
    assert.equal(r.status, 200);
    assert.equal(store.getBinding(USER)!.engine, "opencode");
    assert.equal(store.getBinding(USER)!.sessionId, null);
    assert.equal((r.json as any).state.engine.effective, "opencode");

    const back = await post(base, "/miniapp/api/engine", { engine: "default" });
    assert.equal(back.status, 200);
    assert.equal(store.getBinding(USER)!.engine, null);

    const dsh = await post(base, "/miniapp/api/engine", { engine: "dsh" });
    assert.equal(dsh.status, 200);
    assert.equal(typeof (dsh.json as any).dshAvailable, "boolean");
    await post(base, "/miniapp/api/engine", { engine: "default" });

    assert.equal((await post(base, "/miniapp/api/engine", { engine: "nope" })).status, 400);
  });
});

test("miniapp api: POST /model persists and can be cleared with null", async () => {
  await withServer(async ({ base, store, roots }) => {
    store.upsertBinding(USER, join(roots, "Alpha"), null);
    const set = await post(base, "/miniapp/api/model", { model: "some-model-id" });
    assert.equal(set.status, 200);
    assert.equal(store.getBinding(USER)!.model, "some-model-id");
    const s = (set.json as any).state;
    assert.deepEqual(s.model, { selected: "some-model-id", effective: "some-model-id", default: "claude-config-default" });

    const cleared = await post(base, "/miniapp/api/model", { model: null });
    assert.equal(cleared.status, 200);
    assert.equal(store.getBinding(USER)!.model, null);
    assert.equal((await post(base, "/miniapp/api/model", { model: 42 })).status, 400);
  });
});

test("miniapp api: POST /project switches (case-insensitive) and resets the session; unknown → 404", async () => {
  await withServer(async ({ base, store, roots }) => {
    store.upsertBinding(USER, join(roots, "Alpha"), "session-1");
    const r = await post(base, "/miniapp/api/project", { name: "ALPHA" });
    assert.equal(r.status, 200);
    assert.equal(store.getBinding(USER)!.projectPath, join(roots, "Alpha"));
    assert.equal(store.getBinding(USER)!.sessionId, null);

    const switched = await post(base, "/miniapp/api/project", { name: "beta" });
    assert.equal(switched.status, 200);
    assert.equal(store.getBinding(USER)!.projectPath, join(roots, "beta"));

    assert.equal((await post(base, "/miniapp/api/project", { name: "gamma" })).status, 404);
    assert.equal((await post(base, "/miniapp/api/project", {})).status, 400);

    const list = await call(base, "/miniapp/api/projects");
    assert.equal(list.status, 200);
    const p = list.json as any;
    assert.deepEqual(p.projects.map((x: any) => x.name), ["Alpha", "beta"]);
    assert.deepEqual(p.projects.filter((x: any) => x.current).map((x: any) => x.name), ["beta"]);
    assert.equal(p.current, join(roots, "beta"));
    assert.deepEqual(p.devRoots, [roots]);
  });
});

test("miniapp api: GET /sessions needs a project unless scope=all; POST /session new clears it", async () => {
  await withServer(async ({ base, store, roots }) => {
    const unbound = await call(base, "/miniapp/api/sessions?scope=project");
    assert.equal(unbound.status, 400);

    store.upsertBinding(USER, join(roots, "Alpha"), "session-existing");
    const scoped = await call(base, "/miniapp/api/sessions");
    assert.equal(scoped.status, 200);
    assert.equal((scoped.json as any).engine, "claude");
    assert.equal((scoped.json as any).scope, "project");
    assert.ok(Array.isArray((scoped.json as any).sessions));

    const all = await call(base, "/miniapp/api/sessions?scope=all");
    assert.equal(all.status, 200);
    assert.equal((all.json as any).scope, "all");

    assert.equal((await post(base, "/miniapp/api/session", { action: "new" })).status, 200);
    assert.equal(store.getBinding(USER)!.sessionId, null);

    assert.equal((await post(base, "/miniapp/api/session", { sessionId: "definitely-not-a-session" })).status, 404);
    assert.equal((await post(base, "/miniapp/api/session", {})).status, 400);
  });
});

test("miniapp api: project/new validates the name, creates + git-inits the directory, 409 when it exists", async () => {
  await withServer(async ({ base, store, roots }) => {
    assert.equal((await post(base, "/miniapp/api/project/new", { name: "a" })).status, 400);
    assert.equal((await post(base, "/miniapp/api/project/new", {})).status, 400);
    assert.equal(cleanProjectName("  My   Cool App!!  "), "My-Cool-App");

    const created = await post(base, "/miniapp/api/project/new", { name: "My New Project" });
    assert.equal(created.status, 200);
    assert.equal(existsSync(join(roots, "My-New-Project", ".git")), true);
    assert.equal(store.getBinding(USER)!.projectPath, join(roots, "My-New-Project"));

    // Re-create with the exact same name: the cleaned directory name must match
    // byte-for-byte so the 409 check does not depend on the filesystem being
    // case-insensitive (macOS is, Linux CI is not).
    assert.equal((await post(base, "/miniapp/api/project/new", { name: "My New Project" })).status, 409);
  });
});

test("miniapp api: /bind enforces isPathAllowed (403) and /unbind removes the binding", async () => {
  await withServer(async ({ base, store, roots }) => {
    assert.equal((await post(base, "/miniapp/api/bind", { path: "/etc" })).status, 403);
    const ok = await post(base, "/miniapp/api/bind", { path: join(roots, "Alpha") });
    assert.equal(ok.status, 200);
    assert.equal(store.getBinding(USER)!.projectPath, join(roots, "Alpha"));

    const unbound = await post(base, "/miniapp/api/unbind", {});
    assert.equal(unbound.status, 200);
    assert.equal(store.getBinding(USER), undefined);
    assert.equal((unbound.json as any).state.project, null);
  });
});

test("miniapp api: /tasks lists active/queued/recent; abort unknown → 404; queue/drop returns the count", async () => {
  await withServer(async ({ base, store, registry, roots }) => {
    store.upsertBinding(USER, join(roots, "Alpha"), null);
    registry.enqueue(USER, { prompt: { text: "queued prompt" }, displayText: "queued prompt" });

    const tasks = await call(base, "/miniapp/api/tasks");
    assert.equal(tasks.status, 200);
    const t = tasks.json as any;
    assert.deepEqual(t.active, []);
    assert.equal(t.queued.length, 1);
    assert.equal(t.queued[0].displayText, "queued prompt");
    // A freshly enqueued item has not been through the concurrency gate yet, so
    // it carries no wait reason (same as /queue: no "等待原因" suffix), and its
    // project path is resolved from the binding when it drains, not at enqueue.
    assert.equal(t.queued[0].waitReason, null);
    assert.equal(t.queued[0].projectPath, null);
    assert.deepEqual(t.recent, []);

    assert.equal((await call(base, "/miniapp/api/tasks/live-trace?id=nope")).status, 404);
    assert.equal((await call(base, "/miniapp/api/tasks/trace?id=nope")).status, 404);

    const dropped = await post(base, "/miniapp/api/queue/drop", {});
    assert.deepEqual(dropped.json, { dropped: 1 });
    assert.deepEqual((await post(base, "/miniapp/api/queue/drop", {})).json, { dropped: 0 });

    const abort = await post(base, "/miniapp/api/tasks/abort", { taskId: "no-such-task" });
    assert.equal(abort.status, 404);
    assert.equal((await post(base, "/miniapp/api/tasks/abort", {})).status, 404);
  });
});

test("miniapp api: malformed requests → 400 / 415; unknown route → 404", async () => {
  await withServer(async ({ base }) => {
    const badJson = await fetch(`${base}/miniapp/api/queue/drop`, {
      method: "POST",
      headers: { "x-telegram-init-data": signedInitData(TOKEN), "Content-Type": "application/json" },
      body: "{not json",
    });
    assert.equal(badJson.status, 400);

    const wrongType = await fetch(`${base}/miniapp/api/queue/drop`, {
      method: "POST",
      headers: { "x-telegram-init-data": signedInitData(TOKEN), "Content-Type": "text/plain" },
      body: "x",
    });
    assert.equal(wrongType.status, 415);

    assert.equal((await call(base, "/miniapp/api/nothing-here")).status, 404);
    assert.equal((await call(base, "/miniapp/api/state", { method: "DELETE" })).status, 404);
  });
});

test("admin server: /app serves the Mini App page without auth; / and /admin/api keep working from loopback", async () => {
  await withServer(async ({ base }) => {
    const app = await fetch(`${base}/app`);
    assert.equal(app.status, 200);
    assert.match(app.headers.get("content-type") ?? "", /text\/html/);
    const html = await app.text();
    assert.match(html, /telegram-web-app\.js/);
    assert.equal((await fetch(`${base}/app/`)).status, 200);

    // Pre-existing behaviour, unchanged: the dashboard and its API from 127.0.0.1.
    const root = await fetch(`${base}/`);
    assert.equal(root.status, 200);
    const status = await fetch(`${base}/admin/api/status`, { headers: { Authorization: "Bearer test-secret-key" } });
    assert.equal(status.status, 200);
    // The admin API is not opened by the Mini App surface.
    assert.equal((await fetch(`${base}/admin/api/status`)).status, 401);
  });
});

test("miniapp api: state reports the chat's pending approvals and questions", async () => {
  await withServer(async ({ base }) => {
    const s = (await call(base, "/miniapp/api/state")).json as { state: Record<string, any> };
    assert.equal(s.state.pendingApprovals, 0);
    assert.equal(s.state.pendingDialogs, 0);
  });
});

test("miniapp api: POST /prompt — no api → 503; empty, non-string and over-length text → 400", async () => {
  await withServer(async ({ base }) => {
    const path = "/miniapp/api/prompt";
    const noApi = await post(base, path, { text: "hello" });
    assert.equal(noApi.status, 503);
    assert.deepEqual(noApi.json, { error: "bot api unavailable" });

    const blank = await post(base, path, { text: "   " });
    assert.equal(blank.status, 400);
    assert.match(String((blank.json as any).error), /non-empty/);
    assert.equal((await post(base, path, { text: 42 })).status, 400);
    assert.equal((await post(base, path, {})).status, 400);
    assert.equal((await post(base, path, { text: "x".repeat(8001) })).status, 400);
  });
});

test("miniapp api: POST /prompt — unbound → 400, even with a bot api", async () => {
  const sent: string[] = [];
  const api = {
    sendMessage: async (_chat: number, text: string) => {
      sent.push(text);
      return { message_id: 1 };
    },
  };
  await withServer(async ({ base, store, registry }) => {
    const unbound = await post(base, "/miniapp/api/prompt", { text: "hello" });
    assert.equal(unbound.status, 400);
    assert.match(String((unbound.json as any).error), /no project bound/);
    assert.deepEqual(sent, [], "a refused prompt sends nothing to Telegram");
    assert.equal(registry.queueLength(USER), 0, "and queues nothing");
  }, new Map([["default", api]]));
});

test("miniapp api: GET /approvals and /dialogs list this chat's pending items", async () => {
  await withServer(async ({ base }) => {
    const approvals = await call(base, "/miniapp/api/approvals");
    assert.equal(approvals.status, 200);
    assert.deepEqual(approvals.json, { pending: [] });

    const dialogs = await call(base, "/miniapp/api/dialogs");
    assert.equal(dialogs.status, 200);
    assert.deepEqual(dialogs.json, { pending: [] });

    // POST on a GET-only route is not part of the surface.
    assert.equal((await post(base, "/miniapp/api/approvals", {})).status, 404);
    assert.equal((await post(base, "/miniapp/api/dialogs", {})).status, 404);
  });
});

test("miniapp api: POST /approvals/resolve — unknown shortId → 404; bad action → 400", async () => {
  await withServer(async ({ base }) => {
    const path = "/miniapp/api/approvals/resolve";
    const missing = await post(base, path, { shortId: 424242, action: "allow" });
    assert.equal(missing.status, 404);
    assert.ok((missing.json as any).error);
    assert.equal((await post(base, path, { shortId: 1, action: "yolo" })).status, 400);
    assert.equal((await post(base, path, { action: "allow" })).status, 400);
  });
});

test("miniapp api: POST /dialogs/answer — unknown shortId → 404; bad action → 400", async () => {
  await withServer(async ({ base }) => {
    const path = "/miniapp/api/dialogs/answer";
    const missing = await post(base, path, { shortId: 424242, action: "cancel" });
    assert.equal(missing.status, 404);
    assert.ok((missing.json as any).error);
    assert.equal((await post(base, path, { shortId: 1, action: "nope" })).status, 400);
    assert.equal((await post(base, path, { action: "cancel" })).status, 400);
  });
});

test("miniapp api: a pending approval can be decided from the app", async () => {
  const edits: string[] = [];
  const tgApi = {
    sendMessage: async () => ({ message_id: 11 }),
    editMessageText: async (_c: number, _m: number, text: string) => {
      edits.push(text);
      return {};
    },
    deleteMessage: async () => ({}),
  };
  const { promise } = pendingApproval(tgApi as never, USER);
  await tick();
  await withServer(async ({ base }) => {
    const list = await call(base, "/miniapp/api/approvals");
    const pending = (list.json as any).pending;
    assert.equal(pending.length, 1);
    assert.equal(pending[0].chatId, USER);
    assert.equal(pending[0].toolName, "Bash");
    assert.equal(pending[0].summary, "rm -rf /tmp/x");

    assert.equal(((await call(base, "/miniapp/api/state")).json as any).state.pendingApprovals, 1);

    const r = await post(base, "/miniapp/api/approvals/resolve", { shortId: pending[0].shortId, action: "deny" });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { ok: true });
    assert.equal((await promise).behavior, "deny");
    assert.deepEqual((await call(base, "/miniapp/api/approvals")).json, { pending: [] });
    // Same shortId twice: the second decision is "not found".
    assert.equal((await post(base, "/miniapp/api/approvals/resolve", { shortId: pending[0].shortId, action: "allow" })).status, 404);
  });
  assert.deepEqual(edits, [], "no bot api is configured here, so the Telegram message is left alone");
});

test("miniapp api: a pending question can be answered from the app", async () => {
  const api = { sendMessage: async () => ({ message_id: 12 }), editMessageText: async () => ({}), deleteMessage: async () => ({}) };
  const promise = dialogManager.ask(
    {
      requestId: "miniapp-dialog-" + Math.random().toString(36).slice(2),
      dialogKind: "ask_user_question",
      payload: {
        questions: [{ header: "Lang", question: "Which?", multiSelect: false, options: [{ label: "A" }, { label: "B" }] }],
      },
    },
    { api: api as never, chatId: USER, indicator: { activity() {} } as never, timeoutMs: 60_000 },
    new AbortController().signal,
  );
  await tick();
  await withServer(async ({ base }) => {
    const pending = (await call(base, "/miniapp/api/dialogs")).json as any;
    assert.equal(pending.pending.length, 1);
    assert.equal(pending.pending[0].questions[0].options[1].label, "B");
    assert.equal(((await call(base, "/miniapp/api/state")).json as any).state.pendingDialogs, 1);

    // submit with nothing selected: refused, the dialog stays open (400, not 404)
    const early = await post(base, "/miniapp/api/dialogs/answer", { shortId: pending.pending[0].shortId, action: "submit" });
    assert.equal(early.status, 400);
    assert.equal((early.json as any).error, "\u8fd8\u6709\u95ee\u9898\u672a\u4f5c\u7b54");
    assert.equal(((await call(base, "/miniapp/api/dialogs")).json as any).pending.length, 1);

    const r = await post(base, "/miniapp/api/dialogs/answer", { shortId: pending.pending[0].shortId, action: "text", text: "something else" });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { ok: true, result: "answered", pending: null });
    const res = (await promise) as { behavior: string; result: { response: string } };
    assert.equal(res.behavior, "completed");
    assert.equal(res.result.response, "something else");
    assert.deepEqual((await call(base, "/miniapp/api/dialogs")).json, { pending: [] });
  });
});

test("admin server: loopback gate is a pure predicate; forwarded IPs are only trusted from loopback", () => {
  for (const addr of ["127.0.0.1", "::1", "::ffff:127.0.0.1", "127.8.8.8"]) {
    assert.equal(isLoopbackAddress(addr), true, addr);
  }
  for (const addr of ["203.0.113.7", "::ffff:203.0.113.7", "10.0.0.2", "", null, undefined]) {
    assert.equal(isLoopbackAddress(addr), false, String(addr));
  }

  const peer = (remoteAddress: string, headers: Record<string, string> = {}) => ({ socket: { remoteAddress }, headers });
  // Public peer: forwarding headers are attacker-controlled, so ignored.
  assert.equal(resolveClientIp(peer("203.0.113.7", { "x-forwarded-for": "1.2.3.4" })), "203.0.113.7");
  assert.equal(resolveClientIp(peer("::ffff:203.0.113.7", { "cf-connecting-ip": "1.2.3.4" })), "::ffff:203.0.113.7");
  // Loopback peer (local proxy): CF header wins over XFF, else XFF, else the peer.
  assert.equal(resolveClientIp(peer("127.0.0.1", { "cf-connecting-ip": "1.1.1.1", "x-forwarded-for": "2.2.2.2" })), "1.1.1.1");
  assert.equal(resolveClientIp(peer("::1", { "x-forwarded-for": "5.5.5.5, 10.0.0.1" })), "5.5.5.5");
  assert.equal(resolveClientIp(peer("127.0.0.1")), "127.0.0.1");
  assert.equal(resolveClientIp({ socket: {}, headers: {} }), "127.0.0.1");
});

// ── P1 batch 2: usage / conversation history / scheduled jobs ─────────

function auditRow(id: string, over: Partial<import("../store/db.js").AuditLog> = {}): import("../store/db.js").AuditLog {
  return {
    id, chatId: USER, sessionId: null, prompt: "prompt " + id, tools: "[]", status: "done", costUsd: 0.5,
    durationMs: 1, inputTokens: 10, outputTokens: 5, contextUsagePct: 1, startedAt: Date.now(), endedAt: Date.now(), ...over,
  };
}

/** A second bot ("other") on the same server; the Mini App caller is on "default". */
async function withTwoBots<T>(fn: (args: Args & { other: Registry }) => Promise<T>): Promise<T> {
  const roots = mkdtempSync(join(tmpdir(), "cobot-miniapp-"));
  const store = new Store(":memory:");
  const registry = new Registry(store);
  const other = new Registry(store.forBot("other") as never);
  const config = makeConfig([roots]);
  config.telegramBots = [
    { id: "default", token: TOKEN, allowedUsers: new Set([USER]) },
    { id: "other", token: "other-dummy-token", allowedUsers: new Set([USER]) },
  ];
  const server = new AdminServer(config, store, registry, undefined, undefined, [registry, other] as never);
  await server.start();
  try {
    return await fn({ base: `http://127.0.0.1:${server.getPort()}`, store, registry, roots, other });
  } finally {
    server.stop();
    rmSync(roots, { recursive: true, force: true });
  }
}

test("miniapp api: GET /usage returns whole-bot figures with scope, range, daily and tools", async () => {
  await withServer(async ({ base, store }) => {
    const r = await call(base, "/miniapp/api/usage?days=7");
    assert.equal(r.status, 200);
    const u = r.json as Record<string, any>;
    assert.equal(u.scope, "bot");
    assert.equal(u.botId, "default");
    assert.equal(u.days, 7);
    assert.equal(typeof u.today.totalTasks, "number");
    assert.equal(typeof u.range.totalTasks, "number");
    assert.ok(Array.isArray(u.range.byEngine));
    assert.ok(Array.isArray(u.range.byModel));
    assert.deepEqual(u.byEngine, u.range.byEngine);
    assert.deepEqual(u.byModel, u.range.byModel);
    assert.ok(Array.isArray(u.daily));
    assert.ok(Array.isArray(u.tools));

    // A task in another chat of the same bot counts (the scope is the bot).
    store.insertAudit(auditRow("u1", { chatId: 999, tools: JSON.stringify(["Bash"]) }), "default");
    const after = (await call(base, "/miniapp/api/usage?days=7")).json as any;
    assert.equal(after.range.totalTasks, 1);
    assert.equal(after.range.totalCostUsd, 0.5);
    assert.deepEqual(after.tools, [{ tool: "Bash", count: 1 }]);

    // days falls back to 7 and is clamped to 1..90.
    assert.equal(((await call(base, "/miniapp/api/usage")).json as any).days, 7);
    assert.equal(((await call(base, "/miniapp/api/usage?days=abc")).json as any).days, 7);
    assert.equal(((await call(base, "/miniapp/api/usage?days=0")).json as any).days, 1);
    assert.equal(((await call(base, "/miniapp/api/usage?days=9999")).json as any).days, 90);
  });
});

test("miniapp api: /usage counts the caller's bot only, not other bots", async () => {
  await withTwoBots(async ({ base, store }) => {
    store.insertAudit(auditRow("mine", { chatId: 999, costUsd: 0.25 }), "default");
    store.insertAudit(auditRow("theirs", { chatId: 999, costUsd: 9 }), "other");
    const u = (await call(base, "/miniapp/api/usage")).json as any;
    assert.equal(u.botId, "default");
    assert.equal(u.range.totalTasks, 1, "the other bot's task is not counted");
    assert.equal(u.range.totalCostUsd, 0.25);
  });
});

test("miniapp api: GET /conversations and /conversation list a chat's sessions and turns", async () => {
  await withServer(async ({ base, store, roots }) => {
    // Works with no project bound: it only depends on the chat.
    const empty = await call(base, "/miniapp/api/conversations");
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.json, { conversations: [], noSessionTasks: 0 });

    store.insertAudit(auditRow("cv1", {
      sessionId: "sess-history-1", prompt: "x".repeat(120), tools: JSON.stringify(["Bash", "Read"]), costUsd: 0.02,
      durationMs: 65_000, inputTokens: 100, outputTokens: 50, contextUsagePct: 12, engine: "claude", model: "claude-x",
      startedAt: 1000, endedAt: 67_000,
    }), "default");
    store.insertAudit(auditRow("cv2", { prompt: "no session", tools: "not json", status: "error", costUsd: null, durationMs: null,
      inputTokens: null, outputTokens: null, contextUsagePct: null, startedAt: 2000, endedAt: null }), "default");

    const list = (await call(base, "/miniapp/api/conversations")).json as any;
    assert.equal(list.conversations.length, 1);
    assert.equal(list.conversations[0].sessionId, "sess-history-1");
    assert.equal(list.conversations[0].tasks, 1);
    assert.deepEqual([list.conversations[0].firstAt, list.conversations[0].lastAt], [1000, 1000]);
    assert.equal(list.conversations[0].lastPrompt.length, 81, "80 chars plus the ellipsis");
    assert.equal(list.conversations[0].current, false);
    assert.equal(list.noSessionTasks, 1);

    // The chat's bound session is flagged as current.
    store.upsertBinding(USER, join(roots, "Alpha"), "sess-history-1");
    assert.equal(((await call(base, "/miniapp/api/conversations")).json as any).conversations[0].current, true);

    const d = (await call(base, "/miniapp/api/conversation?sessionId=sess-history-1")).json as any;
    assert.equal(d.sessionId, "sess-history-1");
    assert.equal(d.turns.length, 1);
    assert.deepEqual(Object.keys(d.turns[0]).sort(), [
      "contextUsagePct", "costUsd", "durationMs", "endedAt", "engine", "id", "inputTokens", "model", "outputTokens", "prompt", "startedAt", "status", "tools",
    ]);
    assert.deepEqual(d.turns[0].tools, ["Bash", "Read"]);
    assert.equal(d.turns[0].durationMs, 65_000);
    assert.equal(d.turns[0].costUsd, 0.02);

    const missing = await call(base, "/miniapp/api/conversation");
    assert.equal(missing.status, 400);
    assert.equal((missing.json as any).error, "missing sessionId");
    assert.equal((await call(base, "/miniapp/api/conversation?sessionId=%20")).status, 400);
    // An unknown or foreign session is simply an empty timeline, never an error.
    assert.deepEqual((await call(base, "/miniapp/api/conversation?sessionId=unknown")).json, { sessionId: "unknown", turns: [] });
    // The limit is clamped, not rejected.
    assert.equal(((await call(base, "/miniapp/api/conversation?sessionId=sess-history-1&limit=99999")).json as any).turns.length, 1);
    assert.equal(((await call(base, "/miniapp/api/conversation?sessionId=sess-history-1&limit=0")).json as any).turns.length, 1);
    assert.equal((await post(base, "/miniapp/api/conversation", {})).status, 404);
  });
});

test("miniapp api: GET /summary keeps only the text replies of a session's latest turns", async () => {
  await withServer(async ({ base, store }) => {
    // No header → the guard's 401, before any parameter is looked at.
    const anon = await fetch(base + "/miniapp/api/summary?sessionId=s-sum");
    assert.equal(anon.status, 401);
    assert.equal((await call(base, "/miniapp/api/summary")).status, 400);
    assert.equal((await call(base, "/miniapp/api/summary?sessionId=%20")).status, 400);

    const sid = "s-sum";
    const ev = (eventType: string, data: unknown) => ({ eventType, eventData: JSON.stringify(data) });
    store.insertAudit(auditRow("sum1", { sessionId: sid, prompt: "turn one", startedAt: 1000, endedAt: 2000, engine: "claude", model: "claude-x" }), "default");
    store.insertTraceEvents("sum1", [
      ev("init", { sessionId: "raw-session", model: "claude-x" }),
      ev("thinking", { content: "SECRET_THINKING" }),
      ev("text", { content: "  first part  " }),
      ev("tool", { name: "Bash", input: { command: "SECRET_COMMAND" } }),
      ev("toolResult", { toolName: "Bash", output: "SECRET_OUTPUT" }),
      ev("text", { content: "second part" }),
      { eventType: "text", eventData: "{not json" },   // damaged: skipped
      ev("text", { content: "   " }),                   // blank: skipped
      ev("status", { subtype: "init" }),
    ]);
    // A turn with tool activity but no text at all → an empty reply.
    store.insertAudit(auditRow("sum2", { sessionId: sid, prompt: "turn two", startedAt: 3000, endedAt: 4000 }), "default");
    store.insertTraceEvents("sum2", [ev("tool", { name: "Read" }), ev("text", { nope: 1 })]);
    // A long reply is cut at the limit (50 000 chars) plus the ellipsis; one exactly at the limit is kept.
    store.insertAudit(auditRow("sum3", { sessionId: sid, prompt: "turn three", startedAt: 5000, endedAt: 6000 }), "default");
    store.insertTraceEvents("sum3", [ev("text", { content: "x".repeat(50_001) })]);
    store.insertAudit(auditRow("sum4", { sessionId: sid, prompt: "turn four", startedAt: 7000, endedAt: 8000 }), "default");
    store.insertTraceEvents("sum4", [ev("text", { content: "y".repeat(50_000) })]);
    // Other sessions and sessionless rows never leak into the summary.
    store.insertAudit(auditRow("sum-other", { sessionId: "s-other", prompt: "other", startedAt: 9000 }), "default");
    store.insertTraceEvents("sum-other", [ev("text", { content: "OTHER_SESSION_TEXT" })]);
    store.insertAudit(auditRow("sum-none", { sessionId: null, prompt: "none", startedAt: 9500 }), "default");
    store.insertTraceEvents("sum-none", [ev("text", { content: "SESSIONLESS_TEXT" })]);

    const d = (await call(base, "/miniapp/api/summary?sessionId=" + sid)).json as any;
    assert.equal(d.sessionId, sid);
    assert.equal(d.limit, 8, "default limit");
    // listAuditBySession returns oldest first (and keeps the newest turns when over the limit).
    assert.deepEqual(d.turns.map((t: any) => t.prompt), ["turn one", "turn two", "turn three", "turn four"]);
    const [t1, t2, t3, t4] = d.turns;
    assert.deepEqual(Object.keys(t1).sort(), ["endedAt", "engine", "id", "model", "prompt", "reply", "startedAt", "status", "truncated"]);
    assert.equal(t1.reply, "first part\n\nsecond part", "text parts are trimmed and joined by a blank line");
    assert.equal(t1.truncated, false);
    assert.deepEqual([t1.id, t1.status, t1.engine, t1.model, t1.startedAt, t1.endedAt], ["sum1", "done", "claude", "claude-x", 1000, 2000]);
    const everything = JSON.stringify(d);
    for (const secret of ["SECRET_", "toolName", "raw-session", "OTHER_SESSION_TEXT", "SESSIONLESS_TEXT"]) {
      assert.ok(!everything.includes(secret), secret + " must not appear in the summary");
    }
    assert.equal(t2.reply, "");
    assert.equal(t2.truncated, false);
    assert.equal(t3.reply.length, 50_001);
    assert.ok(t3.reply.endsWith("…"));
    assert.equal(t3.truncated, true);
    assert.equal(t4.reply.length, 50_000);
    assert.equal(t4.truncated, false);

    // The limit keeps the newest turns, still oldest first; it is clamped, not rejected.
    const two = (await call(base, "/miniapp/api/summary?sessionId=" + sid + "&limit=2")).json as any;
    assert.equal(two.limit, 2);
    assert.deepEqual(two.turns.map((t: any) => t.prompt), ["turn three", "turn four"]);
    assert.equal(((await call(base, "/miniapp/api/summary?sessionId=" + sid + "&limit=99999")).json as any).turns.length, 4);
    assert.equal(((await call(base, "/miniapp/api/summary?sessionId=" + sid + "&limit=0")).json as any).turns.length, 1);

    // An unknown session is an empty summary, never an error.
    assert.deepEqual((await call(base, "/miniapp/api/summary?sessionId=unknown")).json, { sessionId: "unknown", limit: 8, source: "audit", turns: [] });
    assert.equal((await post(base, "/miniapp/api/summary", {})).status, 404);
    // /conversation is untouched: it still lists every turn's tools and no reply.
    const conv = (await call(base, "/miniapp/api/conversation?sessionId=" + sid)).json as any;
    assert.equal(conv.turns.length, 4);
    assert.ok(!JSON.stringify(conv).includes("reply"));
  });
});

test("miniapp api: GET /summary reads the engine transcript when there is one and falls back to the audit log", async () => {
  // The stub stands in for ~/.claude/projects/<slug>/<sessionId>.jsonl.
  const SID = "0f0e0d0c-0b0a-4908-8706-050403020100";
  let transcripts = new Map<string, TranscriptTurn[] | null>();
  const readTranscript: NonNullable<MiniAppDeps["readTranscript"]> = (sessionId, opts) => {
    assert.ok(["s-audit", SID].includes(sessionId), "only sessions that are asked for are read");
    assert.equal(opts.maxReplyChars, 50_000);
    const turns = transcripts.get(sessionId);
    return turns ? turns.slice(-opts.maxTurns) : null;
  };
  await withServer(async ({ base, store }) => {
    const ev = (eventType: string, data: unknown) => ({ eventType, eventData: JSON.stringify(data) });
    // Two Bot tasks in the transcript session: their audit prompts are the transcript prompts
    // without the Bot's appended instructions.
    store.insertAudit(auditRow("tx1", { sessionId: SID, prompt: "fix the login bug", startedAt: 1000, endedAt: 2000, engine: "claude", model: "claude-x" }), "default");
    store.insertTraceEvents("tx1", [ev("text", { content: "FROM_TRACE" })]);
    store.insertAudit(auditRow("tx2", { sessionId: SID, prompt: "now add a test", startedAt: 3000, endedAt: 4000, status: "error" }), "default");
    // A Bot session with no transcript file: the audit log still answers.
    store.insertAudit(auditRow("tx-audit", { sessionId: "s-audit", prompt: "audit only", startedAt: 5000, endedAt: 6000 }), "default");
    store.insertTraceEvents("tx-audit", [ev("text", { content: "AUDIT_REPLY" })]);

    transcripts.set(SID, [
      { prompt: "fix the login bug", reply: "local reply one", startedAt: 1000, truncated: false },
      { prompt: "what does this project do?", reply: "a local Claude Code turn", startedAt: 2500, truncated: false },
      { prompt: "now add a   test", reply: "x".repeat(1501), startedAt: 3000, truncated: true },
    ]);
    const d = (await call(base, "/miniapp/api/summary?sessionId=" + SID)).json as any;
    assert.equal(d.source, "transcript");
    assert.equal(d.limit, 8);
    assert.equal(d.turns.length, 3, "turns the Bot did not start are listed too");
    const [t1, t2, t3] = d.turns;
    assert.deepEqual(Object.keys(t1).sort(), ["engine", "id", "model", "prompt", "reply", "startedAt", "status", "truncated"]);
    // Prompt matched (the audit prompt is the transcript prompt with other whitespace).
    assert.deepEqual([t1.prompt, t1.reply, t1.status, t1.engine, t1.model, t1.id], ["fix the login bug", "local reply one", "done", "claude", "claude-x", "tx1"]);
    // A local turn: nothing to match, so no status / engine / model / id.
    assert.deepEqual([t2.status, t2.engine, t2.model, t2.id], [null, null, null, null]);
    assert.equal(t2.startedAt, 2500);
    assert.deepEqual([t3.status, t3.engine, t3.model, t3.id], ["error", null, null, "tx2"]);
    assert.equal(t3.truncated, true);
    assert.ok(!JSON.stringify(d).includes("FROM_TRACE"), "the audit reply is not shown when the transcript has the turn");

    // The limit is passed on to the transcript reader, which keeps the newest turns.
    const two = (await call(base, "/miniapp/api/summary?sessionId=" + SID + "&limit=2")).json as any;
    assert.equal(two.turns.length, 2);
    assert.deepEqual(two.turns.map((t: any) => [t.prompt, t.id]), [["what does this project do?", null], ["now add a   test", "tx2"]]);

    // No transcript file → the audit log, as before.
    const a = (await call(base, "/miniapp/api/summary?sessionId=s-audit")).json as any;
    assert.equal(a.source, "audit");
    assert.equal(a.turns[0].reply, "AUDIT_REPLY");
    assert.deepEqual(Object.keys(a.turns[0]).sort(), ["endedAt", "engine", "id", "model", "prompt", "reply", "startedAt", "status", "truncated"]);

    // A transcript file without any text is the same as no file.
    transcripts.set(SID, []);
    assert.equal(((await call(base, "/miniapp/api/summary?sessionId=" + SID)).json as any).source, "audit");

    // A reader that throws is not an error for the client.
    transcripts.set(SID, null);
    const broken = (await call(base, "/miniapp/api/summary?sessionId=" + SID)).json as any;
    assert.equal(broken.source, "audit");
    assert.equal(broken.turns[0].reply, "FROM_TRACE");
  }, undefined, { readTranscript });
});

test("miniapp api: GET /summary reads the dsh log of a chat bound to dsh, without a reader override", async () => {
  const DSH_SID = "2a9d4e6f-1b3c-4d5e-8f70-123456789abc";
  const dshHome = mkdtempSync(join(tmpdir(), "cobot-miniapp-dsh-"));
  const sessionDir = join(dshHome, "sessions", "--tmp-proj--", DSH_SID);
  mkdirSync(sessionDir, { recursive: true });
  const records = [
    { type: "user/message", time: 1700000000000, seq: 1, data: { content: [{ type: "text", text: "DSH_PROMPT_ONE" }], source: { kind: "user" } } },
    { type: "assistant/message", time: 1700000001000, seq: 2, data: { message: { content: [{ type: "text", text: "DSH_REPLY_ONE" }] } } },
    { type: "user/message", time: 1700000002000, seq: 3, data: { content: [{ type: "text", text: "SYNTHETIC_CONTEXT" }], source: { kind: "runtime-context" } } },
    { type: "assistant/message", time: 1700000003000, seq: 4, data: { message: { content: [{ type: "reasoning", text: "DSH_REASONING" }, { type: "text", text: "DSH_REPLY_ONE_B" }] } } },
    { type: "user/message", time: 1700000004000, seq: 5, data: { content: [{ type: "text", text: "DSH_PROMPT_TWO" }], source: { kind: "user" } } },
    { type: "assistant/message", time: 1700000005000, seq: 6, data: { message: { content: [{ type: "text", text: "DSH_REPLY_TWO" }] } } },
  ];
  // Compressed like a real dsh log when Node can compress, else plain JSONL.
  const text = records.map((r) => JSON.stringify(r) + "\n").join("");
  const zstd = (zlib as unknown as { zstdCompressSync?: (b: Buffer) => Buffer }).zstdCompressSync;
  writeFileSync(join(sessionDir, "session.v4.jsonl.zstd"), zstd ? zstd(Buffer.from(text)) : Buffer.from(text));

  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = dshHome;
  try {
    await withServer(async ({ base, store, roots }) => {
      store.upsertBinding(USER, join(roots, "Alpha"), null);
      store.setEngine(USER, "dsh");

      const d = (await call(base, "/miniapp/api/summary?sessionId=" + DSH_SID)).json as any;
      assert.equal(d.source, "transcript");
      assert.equal(d.limit, 8);
      assert.deepEqual(d.turns.map((t: any) => [t.prompt, t.reply, t.startedAt, t.truncated]), [
        // A user message dsh wrote itself starts no turn: its answer joins the previous one.
        ["DSH_PROMPT_ONE", "DSH_REPLY_ONE\n\nDSH_REPLY_ONE_B", 1700000000000, false],
        ["DSH_PROMPT_TWO", "DSH_REPLY_TWO", 1700000004000, false],
      ]);
      assert.ok(!JSON.stringify(d).includes("SYNTHETIC_") && !JSON.stringify(d).includes("DSH_REASONING"));

      // The same id under another engine is not looked up in the dsh logs: no Claude Code
      // transcript either, so the audit log answers.
      store.setEngine(USER, "claude");
      const claude = (await call(base, "/miniapp/api/summary?sessionId=" + DSH_SID)).json as any;
      assert.equal(claude.source, "audit");
      // Back to the default engine (the config's), same result.
      store.setEngine(USER, null);
      assert.equal(((await call(base, "/miniapp/api/summary?sessionId=" + DSH_SID)).json as any).source, "audit");
    });
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmSync(dshHome, { recursive: true, force: true });
  }
});

test("miniapp api: an unparsable tools column yields an empty tool list", async () => {
  await withServer(async ({ base, store }) => {
    store.insertAudit(auditRow("bad", { sessionId: "s-bad", tools: "not json" }), "default");
    const d = (await call(base, "/miniapp/api/conversation?sessionId=s-bad")).json as any;
    assert.deepEqual(d.turns[0].tools, []);
  });
});

test("miniapp api: /conversations and /conversation are isolated per bot for the same chat id", async () => {
  await withTwoBots(async ({ base, store }) => {
    store.insertAudit(auditRow("iso-theirs", { sessionId: "s-iso" }), "other");
    assert.deepEqual((await call(base, "/miniapp/api/conversations")).json, { conversations: [], noSessionTasks: 0 });
    assert.deepEqual((await call(base, "/miniapp/api/conversation?sessionId=s-iso")).json, { sessionId: "s-iso", turns: [] });
  });
});

test("miniapp api: POST /cron validates the schedule and needs a bound project; with no manager it is 503", async () => {
  await withServer(async ({ base, store, roots }) => {
    assert.deepEqual((await call(base, "/miniapp/api/cron")).json, { jobs: [] });

    store.upsertBinding(USER, join(roots, "Alpha"), null);
    // Validation runs first, so a bad schedule is reported as such.
    const bad = await post(base, "/miniapp/api/cron", { schedule: "not a cron", prompt: "hello" });
    assert.equal(bad.status, 400);
    assert.deepEqual(bad.json, { error: "invalid cron schedule" });
    assert.equal((await post(base, "/miniapp/api/cron", { schedule: "99 * * * *", prompt: "x" })).status, 400);
    assert.equal((await post(base, "/miniapp/api/cron", { schedule: "*/5 * * * *", prompt: "   " })).status, 400);
    assert.equal((await post(base, "/miniapp/api/cron", { prompt: "no schedule" })).status, 400);

    // This server has no cron manager for the bot.
    const noManager = await post(base, "/miniapp/api/cron", { schedule: "*/5 * * * *", prompt: "hello" });
    assert.equal(noManager.status, 503);
    assert.deepEqual(noManager.json, { error: "cron manager unavailable" });
    assert.equal(store.listCron(USER).length, 0, "nothing was written");

    store.clearBinding(USER);
    const unbound = await post(base, "/miniapp/api/cron", { schedule: "*/5 * * * *", prompt: "hello" });
    assert.equal(unbound.status, 400);
    assert.match(String((unbound.json as any).error), /no project bound/);
    assert.equal((await call(base, "/miniapp/api/cron", { method: "DELETE" })).status, 404);
  });
});

test("miniapp api: /cron/toggle and /cron/delete — unknown id → 404; another chat's job counts as unknown", async () => {
  await withServer(async ({ base, store }) => {
    const own = { id: "job-mine", chatId: USER, projectPath: "/p", schedule: "0 9 * * *", prompt: "mine", claudeSessionId: null, enabled: 1, createdAt: 2, lastRunAt: null };
    store.insertCron(own, "default");
    // A real job that belongs to another chat.
    store.insertCron({ ...own, id: "job-other-chat", chatId: 777, prompt: "theirs" }, "default");

    const listed = (await call(base, "/miniapp/api/cron")).json as any;
    assert.equal(listed.jobs.length, 1, "only this chat's jobs are listed");
    assert.equal(listed.jobs[0].id, "job-mine");
    assert.equal(listed.jobs[0].prompt, "mine");

    const missing = await post(base, "/miniapp/api/cron/toggle", { id: "no-such-job", enabled: false });
    assert.equal(missing.status, 404);
    assert.match(String((missing.json as any).error), /not found/);
    assert.equal((await post(base, "/miniapp/api/cron/toggle", { id: "job-other-chat", enabled: false })).status, 404);
    assert.equal((await post(base, "/miniapp/api/cron/delete", { id: "no-such-job" })).status, 404);
    assert.equal((await post(base, "/miniapp/api/cron/delete", { id: "job-other-chat" })).status, 404);
    assert.equal(store.getCron("job-other-chat")!.enabled, 1, "the other chat's job was left alone");
    assert.ok(store.getCron("job-other-chat"), "...and was not deleted");

    assert.equal((await post(base, "/miniapp/api/cron/toggle", { id: "job-mine", enabled: "yes" })).status, 400);
    assert.equal((await post(base, "/miniapp/api/cron/toggle", { enabled: true })).status, 400);
    assert.equal((await post(base, "/miniapp/api/cron/delete", {})).status, 400);

    // Without a manager, toggle and delete fall back to the store.
    assert.deepEqual((await post(base, "/miniapp/api/cron/toggle", { id: "job-mine", enabled: false })).json, { ok: true });
    assert.equal(store.getCron("job-mine")!.enabled, 0);
    assert.deepEqual((await post(base, "/miniapp/api/cron/toggle", { id: "job-mine", enabled: true })).json, { ok: true });
    assert.equal(store.getCron("job-mine")!.enabled, 1);

    assert.deepEqual((await post(base, "/miniapp/api/cron/delete", { id: "job-mine" })).json, { removed: true });
    assert.equal(store.getCron("job-mine"), undefined);
    // The same id again is no longer this chat's job.
    assert.equal((await post(base, "/miniapp/api/cron/delete", { id: "job-mine" })).status, 404);
  });
});

test("miniapp api: with a cron manager, POST /cron schedules the job and delete stops it", async () => {
  const roots = mkdtempSync(join(tmpdir(), "cobot-miniapp-"));
  const store = new Store(":memory:");
  const registry = new Registry(store);
  const config = makeConfig([roots]);
  const { CronManager } = await import("../scheduler/cron.js");
  const manager = new CronManager(store, config, registry, { sendMessage: async () => ({ message_id: 1 }) } as never);
  const server = new AdminServer(config, store, registry, manager);
  await server.start();
  try {
    const base = `http://127.0.0.1:${server.getPort()}`;
    store.upsertBinding(USER, join(roots, "Alpha"), null);
    const added = await post(base, "/miniapp/api/cron", { schedule: "*/5 * * * *", prompt: "run tests" });
    assert.equal(added.status, 200);
    const job = (added.json as any).job;
    assert.equal(job.prompt, "run tests");
    assert.equal(job.projectPath, join(roots, "Alpha"));
    assert.equal(job.enabled, 1);
    assert.equal(manager.list(USER).length, 1, "the job is scheduled");

    assert.equal((await post(base, "/miniapp/api/cron", { schedule: "99 * * * *", prompt: "x" })).status, 400);
    assert.deepEqual((await post(base, "/miniapp/api/cron/toggle", { id: job.id, enabled: false })).json, { ok: true });
    assert.equal(store.getCron(job.id)!.enabled, 0);
    assert.equal(manager.list(USER).length, 1, "a disabled job stays in the list");
    assert.deepEqual((await post(base, "/miniapp/api/cron/toggle", { id: job.id, enabled: true })).json, { ok: true });
    assert.equal(store.getCron(job.id)!.enabled, 1);

    assert.deepEqual((await post(base, "/miniapp/api/cron/delete", { id: job.id })).json, { removed: true });
    assert.equal(store.getCron(job.id), undefined);
    assert.equal(manager.list(USER).length, 0);
  } finally {
    manager.stopAll();
    server.stop();
    rmSync(roots, { recursive: true, force: true });
  }
});
