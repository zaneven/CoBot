import { test } from "node:test";
import assert from "node:assert/strict";
import { ApprovalManager, type ApprovalCtx } from "./approval.js";
import { Store } from "../store/db.js";
import type { PermissionRequest } from "../claude/types.js";

/** Fresh, unique requestId per request so instances never collide. */
function makeReq(overrides: Partial<PermissionRequest> = {}): PermissionRequest {
  return {
    requestId: `r-${Math.random().toString(36).slice(2)}`,
    toolUseID: "tu-1",
    toolName: "Bash",
    input: { command: "rm -rf /tmp/x" },
    cwd: "/proj",
    ...overrides,
  };
}

function makeApi() {
  const calls: { text: string; keyboard?: unknown }[] = [];
  const api = {
    sendMessage: async (_c: number, text: string, extra?: { reply_markup?: unknown }) => {
      calls.push({ text, keyboard: extra?.reply_markup });
      return { message_id: 1 };
    },
    editMessageText: async () => ({}),
    deleteMessage: async () => ({}),
  };
  return { api, calls };
}

/** Fresh ApprovalManager → first prompt's shortId is always 1, so the callback
 *  data for action X is `appr:1:X`. */
function cbData(action: "allow" | "deny" | "always"): string {
  return `appr:1:${action}`;
}

function fakeCtx(chatId: number, data: string, api: unknown) {
  return {
    callbackQuery: { data },
    chat: { id: chatId },
    api,
    answerCallbackQuery: async () => undefined,
  } as never;
}

function ctxFor(api: unknown, chatId = 1, overrides: Partial<ApprovalCtx> = {}): ApprovalCtx {
  return {
    api,
    chatId,
    indicator: { activity() {} } as never,
    mode: "interactive",
    skipTools: new Set(["Read"]),
    timeoutMs: 1000,
    timeoutAction: "allow",
    ...overrides,
  } as ApprovalCtx;
}

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

// ── policy short-circuits (no prompt) ──〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰

test("auto mode → allow without prompting", async () => {
  const m = new ApprovalManager();
  m.init(new Store(":memory:"));
  const { api, calls } = makeApi();
  const dec = await m.request(makeReq(), ctxFor(api, 1, { mode: "auto" }), new AbortController().signal);
  assert.equal(dec.behavior, "allow");
  assert.equal(calls.length, 0);
});

test("skipTools (read-only) → allow without prompting", async () => {
  const m = new ApprovalManager();
  m.init(new Store(":memory:"));
  const { api, calls } = makeApi();
  const dec = await m.request(makeReq({ toolName: "Read" }), ctxFor(api), new AbortController().signal);
  assert.equal(dec.behavior, "allow");
  assert.equal(calls.length, 0);
});

test("always-allow rule in DB → allow without prompting", async () => {
  const store = new Store(":memory:");
  store.upsertBinding(1, "/p", null);
  store.addAlwaysAllow(1, "Bash");
  const m = new ApprovalManager();
  m.init(store);
  const { api, calls } = makeApi();
  const dec = await m.request(makeReq({ toolName: "Bash" }), ctxFor(api, 1), new AbortController().signal);
  assert.equal(dec.behavior, "allow");
  assert.equal(calls.length, 0);
});

// ── interactive prompt ──〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰

test("interactive mutating tool → prompt, allow on tap", async () => {
  const m = new ApprovalManager();
  m.init(new Store(":memory:"));
  const { api, calls } = makeApi();
  const p = m.request(makeReq(), ctxFor(api, 1), new AbortController().signal);
  await tick();
  assert.equal(calls.length, 1);
  await m.handleCallback(fakeCtx(1, cbData("allow"), api));
  assert.equal((await p).behavior, "allow");
});

test("interactive prompt → deny on tap", async () => {
  const m = new ApprovalManager();
  m.init(new Store(":memory:"));
  const { api, calls } = makeApi();
  const p = m.request(makeReq(), ctxFor(api, 1), new AbortController().signal);
  await tick();
  await m.handleCallback(fakeCtx(1, cbData("deny"), api));
  const dec = await p;
  assert.equal(dec.behavior, "deny");
  assert.equal(dec.message, "用户拒绝");
});

test("always tap → allow + persists rule (next call skips prompt)", async () => {
  const store = new Store(":memory:");
  store.upsertBinding(1, "/p", null);
  const m = new ApprovalManager();
  m.init(store);
  const { api, calls } = makeApi();
  const p = m.request(makeReq({ toolName: "Bash" }), ctxFor(api, 1), new AbortController().signal);
  await tick();
  await m.handleCallback(fakeCtx(1, cbData("always"), api));
  assert.equal((await p).behavior, "allow");
  assert.equal(store.isAlwaysAllowed(1, "Bash"), true);

  const { api: api2, calls: calls2 } = makeApi();
  const dec2 = await m.request(makeReq({ toolName: "Bash" }), ctxFor(api2, 1), new AbortController().signal);
  assert.equal(dec2.behavior, "allow");
  assert.equal(calls2.length, 0, "rule short-circuits the second prompt");
});

// ── timeout & abort ──〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰

test("timeout → allow (default timeoutAction)", async () => {
  const m = new ApprovalManager();
  m.init(new Store(":memory:"));
  const { api } = makeApi();
  const p = m.request(makeReq(), ctxFor(api, 1, { timeoutMs: 30, timeoutAction: "allow" }), new AbortController().signal);
  assert.equal((await p).behavior, "allow");
});

test("timeout → deny when timeoutAction=deny", async () => {
  const m = new ApprovalManager();
  m.init(new Store(":memory:"));
  const { api } = makeApi();
  const p = m.request(makeReq(), ctxFor(api, 1, { timeoutMs: 30, timeoutAction: "deny" }), new AbortController().signal);
  const dec = await p;
  assert.equal(dec.behavior, "deny");
});

test("abort → deny", async () => {
  const m = new ApprovalManager();
  m.init(new Store(":memory:"));
  const { api } = makeApi();
  const ac = new AbortController();
  const p = m.request(makeReq(), ctxFor(api, 1, { timeoutMs: 30 }), ac.signal);
  ac.abort();
  const dec = await p;
  assert.equal(dec.behavior, "deny");
  assert.equal(dec.message, "已中止");
});

// ── idempotency & cross-chat ──〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰

test("idempotent: same requestId returns same promise (no double prompt)", async () => {
  const m = new ApprovalManager();
  m.init(new Store(":memory:"));
  const { api, calls } = makeApi();
  const req = makeReq();
  const ctx = ctxFor(api, 1);
  const p1 = m.request(req, ctx, new AbortController().signal);
  const p2 = m.request(req, ctx, new AbortController().signal);
  assert.equal(p1, p2);
  await tick();
  assert.equal(calls.length, 1, "prompt sent only once");
  await m.handleCallback(fakeCtx(1, cbData("allow"), api));
  assert.equal((await p1).behavior, "allow");
});

test("cross-chat tap is ignored", async () => {
  const m = new ApprovalManager();
  m.init(new Store(":memory:"));
  const { api, calls } = makeApi();
  const ac = new AbortController();
  const p = m.request(makeReq(), ctxFor(api, 1, { timeoutMs: 30 }), ac.signal);
  await tick();
  await m.handleCallback(fakeCtx(2, cbData("allow"), api)); // wrong chat
  // Still pending → abort to settle.
  ac.abort();
  assert.equal((await p).behavior, "deny");
});

// ── Mini App surface: listPending / resolve ──────────────────────────────

test("listPending exposes title + summary for this chat only; empty once settled", async () => {
  const m = new ApprovalManager();
  m.init(new Store(":memory:"));
  const { api } = makeApi();
  const ac = new AbortController();
  const p = m.request(makeReq({ input: { command: "ls -la /tmp" } }), ctxFor(api, 7, { timeoutMs: 10_000 }), ac.signal);
  await tick();

  const listed = m.listPending(7);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]!.shortId, 1);
  assert.equal(listed[0]!.toolName, "Bash");
  assert.equal(listed[0]!.title, "Bash", "title falls back to toolName without a bridge title");
  assert.equal(listed[0]!.summary, "ls -la /tmp");
  assert.equal(listed[0]!.chatId, 7);
  assert.deepEqual(m.listPending(8), [], "another chat sees nothing");

  ac.abort();
  assert.equal((await p).behavior, "deny");
  assert.deepEqual(m.listPending(7), []);
});

test("title prefers the bridge title, then displayName, then toolName", async () => {
  const m = new ApprovalManager();
  m.init(new Store(":memory:"));
  const { api } = makeApi();
  const ac = new AbortController();
  const a = m.request(makeReq({ requestId: "t-title", title: "Run shell command" }), ctxFor(api, 1, { timeoutMs: 10_000 }), ac.signal);
  const b = m.request(makeReq({ requestId: "t-display", displayName: "Write file" }), ctxFor(api, 1, { timeoutMs: 10_000 }), ac.signal);
  await tick();
  const titles = Object.fromEntries(m.listPending(1).map((x) => [x.requestId, x.title]));
  assert.deepEqual(titles, { "t-title": "Run shell command", "t-display": "Write file" });
  ac.abort();
  await Promise.all([a, b]);
});

test("resolve: allow / deny / always settle the pending request (no api)", async () => {
  for (const [action, behavior, message] of [
    ["allow", "allow", undefined],
    ["deny", "deny", "用户拒绝"],
    ["always", "allow", undefined],
  ] as const) {
    const store = new Store(":memory:");
    store.upsertBinding(1, "/p", null);
    const m = new ApprovalManager();
    m.init(store);
    const { api, calls } = makeApi();
    const p = m.request(makeReq({ toolName: "Bash" }), ctxFor(api, 1, { timeoutMs: 10_000 }), new AbortController().signal);
    await tick();

    assert.equal(m.resolve(1, 1, action), true);
    const dec = await p;
    assert.equal(dec.behavior, behavior, action);
    assert.equal(dec.behavior === "deny" ? dec.message : undefined, message, action);
    assert.deepEqual(m.listPending(1), [], "settled request no longer pending");
    assert.equal(calls.length, 1, "the Telegram prompt is not re-sent");
    // Same semantics as the inline "始终允许" button: the rule is persisted.
    assert.equal(store.isAlwaysAllowed(1, "Bash"), action === "always", action);
    // A second decision on the same shortId is rejected.
    assert.equal(m.resolve(1, 1, action), false);
  }
});

test("resolve edits the Telegram prompt when an api is given", async () => {
  const m = new ApprovalManager();
  m.init(new Store(":memory:"));
  const edits: string[] = [];
  const api = {
    sendMessage: async () => ({ message_id: 42 }),
    editMessageText: async (_c: number, _m: number, text: string) => {
      edits.push(text);
      return {};
    },
    deleteMessage: async () => ({}),
  };
  const p = m.request(makeReq(), ctxFor(api, 1, { timeoutMs: 10_000 }), new AbortController().signal);
  await tick();
  assert.equal(m.resolve(1, 1, "deny", api as never), true);
  await p;
  assert.equal(edits.length, 1);
  assert.match(edits[0]!, /❌ 已拒绝/);
});

test("resolve: unknown shortId, other chat's request → false and nothing settles", async () => {
  const m = new ApprovalManager();
  m.init(new Store(":memory:"));
  const { api } = makeApi();
  const ac = new AbortController();
  const p = m.request(makeReq(), ctxFor(api, 1, { timeoutMs: 10_000 }), ac.signal);
  await tick();
  assert.equal(m.resolve(1, 999, "allow"), false, "unknown shortId");
  assert.equal(m.resolve(2, 1, "always"), false, "another chat cannot decide it");
  assert.equal(m.listPending(1).length, 1, "still pending");
  ac.abort();
  assert.equal((await p).behavior, "deny");
});
