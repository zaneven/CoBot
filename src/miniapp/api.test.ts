import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AdminServer, isLoopbackAddress, resolveClientIp } from "../admin/server.js";
import { Store } from "../store/db.js";
import { Registry } from "../registry/registry.js";
import { cleanProjectName, startOfDayMs } from "./api.js";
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

async function withServer<T>(fn: (args: Args) => Promise<T>, apis?: Map<string, unknown>): Promise<T> {
  const roots = mkdtempSync(join(tmpdir(), "cobot-miniapp-"));
  mkdirSync(join(roots, "Alpha"));
  mkdirSync(join(roots, "beta"));
  const store = new Store(":memory:");
  const registry = new Registry(store);
  // Args 4–7 (cronManager, configPath, registries, cronManagers) keep their defaults.
  const server = new AdminServer(makeConfig([roots]), store, registry, undefined, undefined, undefined, undefined, undefined, apis as never);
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

    assert.equal((await post(base, "/miniapp/api/project/new", { name: "my new project" })).status, 409);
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
