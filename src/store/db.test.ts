import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Store, type AuditLog } from "./db.js";
import { existsSync, rmSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpDbPath = join(tmpdir(), `cobot-migrate-test-${randomUUID()}.db`);

/** In-memory SQLite database shared across tests; tables are truncated before each. */
const store = new Store(":memory:");

beforeEach(() => {
  // Clear all tables between tests — same in-memory DB persists across test
  // functions, so leftover rows from one test would pollute the next.
  (store as any).db.exec("DELETE FROM bindings");
  (store as any).db.exec("DELETE FROM running_tasks");
  (store as any).db.exec("DELETE FROM cron_jobs");
  (store as any).db.exec("DELETE FROM audit_logs");
  (store as any).db.exec("DELETE FROM trace_events");
  (store as any).db.exec("DELETE FROM approval_rules");
  (store as any).db.exec("DELETE FROM queued_tasks");
  (store as any).db.exec("DELETE FROM next_actions");
});

// ── bindings ──────〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰

test("getBinding returns undefined for a new chat", () => {
  assert.equal(store.getBinding(42), undefined);
});

test("upsertBinding creates a new binding", () => {
  store.upsertBinding(42, "/path/to/proj", null);
  const b = store.getBinding(42);
  assert.ok(b);
  assert.equal(b!.chatId, 42);
  assert.equal(b!.projectPath, "/path/to/proj");
  assert.equal(b!.sessionId, null);
  assert.ok(b!.createdAt > 0);
  assert.equal(b!.createdAt, b!.updatedAt);
});

test("upsertBinding updates an existing binding", () => {
  store.upsertBinding(42, "/old", null);
  const first = store.getBinding(42)!;
  // Brief pause so updatedAt can differ from createdAt.
  const start = Date.now();
  while (Date.now() === start) { /* spin */ }
  store.upsertBinding(42, "/new", "sess-abc");
  const second = store.getBinding(42)!;
  assert.equal(second.projectPath, "/new");
  assert.equal(second.sessionId, "sess-abc");
  assert.equal(second.createdAt, first.createdAt, "createdAt is preserved across updates");
  assert.ok(second.updatedAt > first.updatedAt, "updatedAt moves forward");
});

test("setSessionId updates the sessionId without touching other fields", () => {
  store.upsertBinding(42, "/proj", null);
  store.setSessionId(42, "sess-xyz");
  const b = store.getBinding(42)!;
  assert.equal(b.sessionId, "sess-xyz");
  assert.equal(b.projectPath, "/proj");
});

test("new bindings have model = null (no override)", () => {
  store.upsertBinding(77, "/proj", null);
  assert.equal(store.getBinding(77)!.model, null);
});

test("setModel persists the per-chat model and null clears it", () => {
  store.upsertBinding(42, "/proj", null);
  store.setModel(42, "deepseek-v4-pro[1m]");
  assert.equal(store.getBinding(42)!.model, "deepseek-v4-pro[1m]");
  store.setModel(42, null);
  assert.equal(store.getBinding(42)!.model, null);
});

test("setModel does not touch other binding fields", () => {
  store.upsertBinding(42, "/proj", "sess-1");
  store.setApprovalMode(42, "interactive");
  store.setModel(42, "m1");
  const b = store.getBinding(42)!;
  assert.equal(b.projectPath, "/proj");
  assert.equal(b.sessionId, "sess-1");
  assert.equal(b.approvalMode, "interactive");
});

test("model survives a project switch (upsertBinding leaves it alone)", () => {
  store.upsertBinding(42, "/old", null);
  store.setModel(42, "m1");
  store.upsertBinding(42, "/new", null);
  const b = store.getBinding(42)!;
  assert.equal(b.projectPath, "/new");
  assert.equal(b.model, "m1");
});

test("clearBinding removes the binding", () => {
  store.upsertBinding(42, "/proj", null);
  assert.ok(store.getBinding(42));
  store.clearBinding(42);
  assert.equal(store.getBinding(42), undefined);
});

test("getBinding on a different chat returns that binding, not a cross-chat mix-up", () => {
  store.upsertBinding(1, "/a", null);
  store.upsertBinding(2, "/b", null);
  assert.equal(store.getBinding(1)!.projectPath, "/a");
  assert.equal(store.getBinding(2)!.projectPath, "/b");
});

// ── running tasks ───〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰

test("insertTask + listTasks round-trip", () => {
  store.insertTask({ id: "t1", chatId: 1, projectPath: "/p", sessionId: null,
    prompt: "hello", status: "running", startedAt: 100, endedAt: null });
  store.insertTask({ id: "t2", chatId: 1, projectPath: "/p", sessionId: "sess-foo",
    prompt: "world", status: "done", startedAt: 200, endedAt: 300 });
  const tasks = store.listTasks(1);
  // Most recent first
  assert.equal(tasks.length, 2);
  assert.equal(tasks[0]!.id, "t2");
  assert.equal(tasks[0]!.status, "done");
  assert.equal(tasks[0]!.endedAt, 300);
  assert.equal(tasks[1]!.id, "t1");
  assert.equal(tasks[1]!.status, "running");
  assert.equal(tasks[1]!.endedAt, null);
});

test("listTask is per-chat (does not leak across chats)", () => {
  store.insertTask({ id: "t-a", chatId: 10, projectPath: "/a", sessionId: null,
    prompt: "a", status: "running", startedAt: 1, endedAt: null });
  store.insertTask({ id: "t-b", chatId: 20, projectPath: "/b", sessionId: null,
    prompt: "b", status: "done", startedAt: 2, endedAt: 3 });
  assert.equal(store.listTasks(10).length, 1);
  assert.equal(store.listTasks(20).length, 1);
});

test("updateTaskStatus changes status and endedAt", () => {
  store.insertTask({ id: "t1", chatId: 1, projectPath: "/project", sessionId: null,
    prompt: "hi", status: "running", startedAt: 1, endedAt: null });
  store.updateTaskStatus("t1", "done", 999);
  const t = store.listTasks(1)[0]!;
  assert.equal(t.status, "done");
  assert.equal(t.endedAt, 999);
});

test("sweepStaleRunning marks running tasks as aborted and returns them for notification", () => {
  store.insertTask({ id: "t1", chatId: 1, projectPath: "/p", sessionId: null,
    prompt: "a", status: "running", startedAt: 7, endedAt: null });
  store.insertTask({ id: "t2", chatId: 1, projectPath: "/p", sessionId: null,
    prompt: "b", status: "done", startedAt: 8, endedAt: 9 });
  store.insertTask({ id: "t3", chatId: 2, projectPath: "/q", sessionId: null,
    prompt: "c", status: "running", startedAt: 10, endedAt: null });

  const swept = store.sweepStaleRunning();

  // Only the two 'running' rows are swept, and each carries the chatId /
  // prompt / projectPath the startup notification needs to address the user.
  assert.equal(swept.length, 2);
  const t1 = swept.find((t) => t.id === "t1")!;
  assert.equal(t1.status, "aborted");
  assert.equal(t1.chatId, 1);
  assert.equal(t1.prompt, "a");
  assert.equal(t1.projectPath, "/p");
  assert.equal(typeof t1.endedAt, "number");
  const t3 = swept.find((t) => t.id === "t3")!;
  assert.equal(t3.status, "aborted");
  assert.equal(t3.chatId, 2);
  assert.equal(t3.prompt, "c");
  assert.equal(t3.projectPath, "/q");

  // DB state: the 'running' rows are now aborted; the 'done' row untouched.
  assert.equal(store.listTasks(1).find((t) => t.id === "t1")!.status, "aborted");
  assert.equal(store.listTasks(1).find((t) => t.id === "t2")!.status, "done");
  assert.equal(store.listTasks(2).find((t) => t.id === "t3")!.status, "aborted");

  // The end timestamp is PERSISTED, not just returned. An aborted row with a
  // NULL ended_at reads as "still running" in the admin UI and pollutes any
  // interval/overlap query with an open-ended interval.
  assert.equal(typeof store.listTasks(1).find((t) => t.id === "t1")!.endedAt, "number");
  assert.equal(typeof store.listTasks(2).find((t) => t.id === "t3")!.endedAt, "number");
});

test("sweepStaleRunning repairs legacy aborted rows that have no ended_at", () => {
  // Older builds / the pre-fix `cobot stop` sqlite3 sweep could leave
  // status='aborted' WITH ended_at NULL. Such a row is invisible to the
  // `status='running'` scan above, so it would otherwise stay a ghost forever.
  (store as any).db
    .prepare("INSERT INTO running_tasks (id, bot_id, chat_id, project_path, prompt, status, started_at, ended_at) VALUES (?, ?, ?, ?, ?, 'aborted', ?, NULL)")
    .run("ghost", "default", 5, "/g", "stale", 4242);

  assert.deepEqual(store.sweepStaleRunning(), [], "nothing is 'running', so nothing is returned for notification");

  const ghost = store.listTasks(5).find((t) => t.id === "ghost")!;
  assert.equal(ghost.status, "aborted");
  // Repaired with started_at: the only recorded fact. A zero-length interval
  // understates the unknown duration but can never fabricate concurrency.
  assert.equal(ghost.endedAt, 4242);
});

test("sweepStaleRunning is idempotent: a second scan changes nothing", () => {
  store.insertTask({ id: "t1", chatId: 1, projectPath: "/p", sessionId: null,
    prompt: "a", status: "running", startedAt: 7, endedAt: null });

  assert.equal(store.sweepStaleRunning().length, 1);
  const first = store.listTasks(1).find((t) => t.id === "t1")!;
  assert.equal(first.status, "aborted");
  assert.equal(typeof first.endedAt, "number");

  // Second scan: no 'running' rows left, and the finished row must keep its
  // original ended_at (not be re-stamped, shifted, or nulled).
  assert.deepEqual(store.sweepStaleRunning(), []);
  const second = store.listTasks(1).find((t) => t.id === "t1")!;
  assert.equal(second.status, "aborted");
  assert.equal(second.endedAt, first.endedAt);
});

test("sweepStaleRunning is idempotent on repaired legacy rows", () => {
  (store as any).db
    .prepare("INSERT INTO running_tasks (id, bot_id, chat_id, project_path, prompt, status, started_at, ended_at) VALUES (?, ?, ?, ?, ?, 'aborted', ?, NULL)")
    .run("ghost", "default", 5, "/g", "stale", 4242);

  store.sweepStaleRunning();
  store.sweepStaleRunning();
  const ghost = store.listTasks(5).find((t) => t.id === "ghost")!;
  assert.equal(ghost.endedAt, 4242, "the repair is a no-op once ended_at is set");
});

test("sweepStaleRunning returns [] when nothing is running", () => {
  assert.deepEqual(store.sweepStaleRunning(), []);
});

// ── cron jobs ─────〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰

test("insertCron + listCron round-trip", () => {
  store.insertCron({ id: "c1", chatId: 1, projectPath: "/p", schedule: "0 9 * * *",
    prompt: "morning", claudeSessionId: null, enabled: 1, createdAt: 100, lastRunAt: null });
  store.insertCron({ id: "c2", chatId: 1, projectPath: "/p", schedule: "30 18 * * *",
    prompt: "evening", claudeSessionId: "s-1", enabled: 0, createdAt: 200, lastRunAt: null });
  const jobs = store.listCron(1);
  assert.equal(jobs.length, 2);
  // Newest first
  assert.equal(jobs[0]!.id, "c2");
  assert.equal(jobs[0]!.enabled, 0);
  assert.equal(jobs[1]!.id, "c1");
  assert.equal(jobs[1]!.enabled, 1);
});

test("getCron picks a single job by id", () => {
  store.insertCron({ id: "c1", chatId: 1, projectPath: "/api", schedule: "0 9 * * *",
    prompt: "hi", claudeSessionId: null, enabled: 1, createdAt: 1, lastRunAt: null });
  const job = store.getCron("c1");
  assert.ok(job);
  assert.equal(job!.chatId, 1);
  assert.equal(job!.schedule, "0 9 * * *");
});

test("getCron returns undefined for missing ID", () => {
  assert.equal(store.getCron("nope"), undefined);
});

test("deleteCron removes and is scoped to chat", () => {
  store.insertCron({ id: "c1", chatId: 1, projectPath: "/api", schedule: "*/5 * * * *",
    prompt: "x", claudeSessionId: null, enabled: 1, createdAt: 1, lastRunAt: null });
  // wrong chat: should NOT delete
  assert.equal(store.deleteCron(2, "c1"), false);
  assert.ok(store.getCron("c1"));
  // right chat: deletes
  assert.equal(store.deleteCron(1, "c1"), true);
  assert.equal(store.getCron("c1"), undefined);
});

test("setCronLastRun updates the timestamp", () => {
  store.insertCron({ id: "c1", chatId: 1, projectPath: "/api", schedule: "0 0 * * *",
    prompt: "x", claudeSessionId: null, enabled: 1, createdAt: 1, lastRunAt: null });
  store.setCronLastRun("c1", 9999);
  assert.equal(store.getCron("c1")!.lastRunAt, 9999);
});

test("setCronSessionId updates the session ID", () => {
  store.insertCron({ id: "c1", chatId: 1, projectPath: "/api", schedule: "0 0 * * *",
    prompt: "x", claudeSessionId: null, enabled: 1, createdAt: 1, lastRunAt: null });
  store.setCronSessionId("c1", "sess-42");
  assert.equal(store.getCron("c1")!.claudeSessionId, "sess-42");
});

test("listAllCron only returns enabled jobs", () => {
  store.insertCron({ id: "c1", chatId: 1, projectPath: "/api", schedule: "0 0 * * *",
    prompt: "enabled one", claudeSessionId: null, enabled: 1, createdAt: 100, lastRunAt: null });
  store.insertCron({ id: "c2", chatId: 1, projectPath: "/api", schedule: "0 12 * * *",
    prompt: "disabled one", claudeSessionId: null, enabled: 0, createdAt: 200, lastRunAt: null });
  store.insertCron({ id: "c3", chatId: 2, projectPath: "/q", schedule: "0 18 * * *",
    prompt: "other chat", claudeSessionId: null, enabled: 1, createdAt: 300, lastRunAt: null });
  const all = store.listAllCron();
  assert.equal(all.length, 2);
  const ids = all.map((j) => j.id).sort();
  assert.deepEqual(ids, ["c1", "c3"]);
});

test("setCronEnabled toggles enabled flag", () => {
  store.insertCron({ id: "c1", chatId: 1, projectPath: "/api", schedule: "0 0 * * *",
    prompt: "x", claudeSessionId: null, enabled: 1, createdAt: 1, lastRunAt: null });
  store.setCronEnabled("c1", 0);
  assert.equal(store.getCron("c1")!.enabled, 0);
  store.setCronEnabled("c1", 1);
  assert.equal(store.getCron("c1")!.enabled, 1);
});

// ── audit log ─────〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰

test("insertAudit + listAudit round-trip and ordering", () => {
  store.insertAudit({ id: "a1", chatId: 7, sessionId: "s1", prompt: "do thing",
    tools: JSON.stringify(["Bash", "Read"]), status: "done", costUsd: 0.12, durationMs: 5000,
    inputTokens: 1000, outputTokens: 2000, contextUsagePct: 12, startedAt: 100, endedAt: 105 });
  store.insertAudit({ id: "a2", chatId: 7, sessionId: null, prompt: "another",
    tools: JSON.stringify([]), status: "error", costUsd: null, durationMs: null,
    inputTokens: null, outputTokens: null, contextUsagePct: null, startedAt: 200, endedAt: 201 });
  const logs = store.listAudit(7);
  assert.equal(logs.length, 2);
  assert.equal(logs[0]!.id, "a2", "newest first");
  assert.equal(logs[0]!.status, "error");
  assert.equal(logs[1]!.id, "a1");
  assert.equal(logs[1]!.costUsd, 0.12);
  assert.deepEqual(JSON.parse(logs[1]!.tools), ["Bash", "Read"]);
});

test("sumCostSince and sumTokensSince respect the time window and chat", () => {
  store.insertAudit({ id: "a1", chatId: 7, sessionId: null, prompt: "p",
    tools: "[]", status: "done", costUsd: 1.5, durationMs: 1, inputTokens: 100, outputTokens: 50,
    contextUsagePct: null, startedAt: 100, endedAt: 101 });
  store.insertAudit({ id: "a2", chatId: 7, sessionId: null, prompt: "p",
    tools: "[]", status: "done", costUsd: 2.5, durationMs: 1, inputTokens: 300, outputTokens: 250,
    contextUsagePct: null, startedAt: 200, endedAt: 201 });
  // A different chat must not be counted.
  store.insertAudit({ id: "a3", chatId: 99, sessionId: null, prompt: "p",
    tools: "[]", status: "done", costUsd: 99, durationMs: 1, inputTokens: 999, outputTokens: 999,
    contextUsagePct: null, startedAt: 150, endedAt: 151 });

  assert.equal(store.sumCostSince(7, 0), 4); // 1.5 + 2.5
  assert.equal(store.sumCostSince(7, 150), 2.5); // only the later one
  assert.equal(store.sumTokensSince(7, 0), 700); // 150 + 550
});

// ── queued tasks (persistent task queue) ──〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰

test("queued tasks: enqueue, FIFO dequeue, per-chat isolation", () => {
  store.enqueueTask({ id: "q1", chatId: 1, projectPath: null, prompt: "a", displayText: "a", media: null, origin: "interactive", cronJobId: null, createdAt: 100 });
  store.enqueueTask({ id: "q2", chatId: 1, projectPath: "/p", prompt: "b", displayText: "b", media: null, origin: "interactive", cronJobId: null, createdAt: 200 });
  store.enqueueTask({ id: "q3", chatId: 2, projectPath: null, prompt: "c", displayText: "c", media: null, origin: "interactive", cronJobId: null, createdAt: 150 });

  assert.equal(store.queueLength(1), 2);
  assert.equal(store.queueLength(2), 1);

  const first = store.dequeueTask(1)!;
  assert.equal(first.prompt, "a");
  assert.equal(first.id, "q1");
  assert.equal(store.queueLength(1), 1);

  const second = store.dequeueTask(1)!;
  assert.equal(second.projectPath, "/p");
  assert.equal(store.queueLength(1), 0);
  assert.equal(store.dequeueTask(1), undefined);

  // Chat 2 untouched.
  assert.equal(store.queueLength(2), 1);
  assert.equal(store.dequeueTask(2)!.prompt, "c");
});

test("queued tasks: snapshot ordering, dropQueue, and listAllQueued", () => {
  store.enqueueTask({ id: "q1", chatId: 1, projectPath: null, prompt: "a", displayText: "a", media: null, origin: "interactive", cronJobId: null, createdAt: 100 });
  store.enqueueTask({ id: "q2", chatId: 1, projectPath: null, prompt: "b", displayText: "b", media: null, origin: "cron", cronJobId: "cj1", createdAt: 200 });

  const snap = store.queuedTasks(1);
  assert.deepEqual(snap.map((t) => t.displayText), ["a", "b"]);
  assert.equal(snap[1]!.origin, "cron");
  assert.equal(snap[1]!.cronJobId, "cj1");

  assert.equal(store.listAllQueued().length, 2);
  assert.equal(store.dropQueue(1), 2);
  assert.equal(store.queueLength(1), 0);
  assert.equal(store.listAllQueued().length, 0);
});

// ── queued wait_reason (M2 concurrency gate) ──〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰

test("wait_reason migration is idempotent (re-opening an existing DB re-runs migrate safely)", () => {
  assert.ok(!existsSync(tmpDbPath));
  const first = new Store(tmpDbPath);
  first.enqueueTask({ id: "m1", chatId: 1, projectPath: "/p", prompt: "a", displayText: "a", media: null, origin: "interactive", cronJobId: null, createdAt: 1 });
  assert.equal(first.getQueuedTask("m1")?.waitReason, null);
  first.close();

  // Second open runs SCHEMA + migrate() against a table that already has the
  // column; the PRAGMA guard must skip the ALTER instead of throwing.
  const second = new Store(tmpDbPath);
  assert.doesNotThrow(() => second.listQueuedAll("default"));
  assert.equal(second.getQueuedTask("m1")?.waitReason, null);
  second.updateQueueWaitReason("m1", "at_capacity");
  assert.equal(second.getQueuedTask("m1")?.waitReason, "at_capacity");
  second.close();
  rmSync(tmpDbPath, { force: true });
  rmSync(tmpDbPath + "-wal", { force: true });
  rmSync(tmpDbPath + "-shm", { force: true });
});

test("enqueueTask persists wait_reason and updateQueueWaitReason reads it back", () => {
  store.enqueueTask({ id: "w1", chatId: 1, projectPath: "/p", prompt: "a", displayText: "a", media: null, origin: "interactive", cronJobId: null, createdAt: 1, waitReason: "project_busy" });
  const row = store.queuedTasks(1)[0]!;
  assert.equal(row.waitReason, "project_busy");
  assert.equal(store.getQueuedTask("w1")?.waitReason, "project_busy");

  store.updateQueueWaitReason("w1", "at_capacity");
  assert.equal(store.getQueuedTask("w1")?.waitReason, "at_capacity");

  // A row enqueued with no reason has a null wait_reason (no phantom "").
  store.enqueueTask({ id: "w2", chatId: 1, projectPath: "/p", prompt: "b", displayText: "b", media: null, origin: "interactive", cronJobId: null, createdAt: 2 });
  assert.equal(store.getQueuedTask("w2")?.waitReason, null);

  // Updating an unknown id is a silent no-op (the row may have been dropped).
  assert.doesNotThrow(() => store.updateQueueWaitReason("nope", "at_capacity"));
});

test("listQueuedAll returns one bot's queue in strict FIFO order", () => {
  store.enqueueTask({ id: "a", chatId: 1, projectPath: "/p1", prompt: "a", displayText: "a", media: null, origin: "interactive", cronJobId: null, createdAt: 300 });
  store.enqueueTask({ id: "b", chatId: 2, projectPath: "/p2", prompt: "b", displayText: "b", media: null, origin: "interactive", cronJobId: null, createdAt: 100 });
  store.enqueueTask({ id: "c", chatId: 1, projectPath: "/p3", prompt: "c", displayText: "c", media: null, origin: "interactive", cronJobId: null, createdAt: 200 });
  store.enqueueTask({ id: "o", chatId: 1, projectPath: "/p4", prompt: "o", displayText: "o", media: null, origin: "interactive", cronJobId: null, createdAt: 50 }, "other");

  // Across chats but per bot, oldest first — not grouped by chat.
  assert.deepEqual(store.listQueuedAll("default").map((t) => t.id), ["b", "c", "a"]);
  assert.deepEqual(store.listQueuedAll("other").map((t) => t.id), ["o"]);
  // The startup input groups by bot while preserving FIFO inside each group.
  const byBot = store.listQueuedByBot();
  assert.deepEqual(byBot.get("default")!.map((t) => t.id), ["b", "c", "a"]);
  assert.deepEqual(byBot.get("other")!.map((t) => t.id), ["o"]);
});

test("deleteQueuedTask removes exactly one row and reports changes", () => {
  store.enqueueTask({ id: "d1", chatId: 1, projectPath: null, prompt: "a", displayText: "a", media: null, origin: "interactive", cronJobId: null, createdAt: 1 });
  store.enqueueTask({ id: "d2", chatId: 1, projectPath: null, prompt: "b", displayText: "b", media: null, origin: "interactive", cronJobId: null, createdAt: 2 });
  assert.equal(store.deleteQueuedTask("d1"), true);
  assert.equal(store.deleteQueuedTask("d1"), false);
  assert.deepEqual(store.queuedTasks(1).map((t) => t.id), ["d2"]);
});

// ── next-action buttons (persistent, reusable) ──〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰

test("saveNextAction + getNextAction round-trips label/prompt", () => {
  const id = store.saveNextAction(42, "运行测试", "请运行 npm test");
  const got = store.getNextAction(42, id);
  assert.deepEqual(got, { label: "运行测试", prompt: "请运行 npm test" });
});

test("getNextAction is non-destructive (reusable) and chat-scoped", () => {
  const id = store.saveNextAction(42, "a", "p");
  // Reusable: a second lookup still returns the action.
  assert.ok(store.getNextAction(42, id));
  assert.ok(store.getNextAction(42, id), "id survives a prior lookup");
  // Wrong chat is rejected (no cross-chat leakage).
  assert.equal(store.getNextAction(99, id), undefined);
  // Unknown id is rejected.
  assert.equal(store.getNextAction(42, "does-not-exist"), undefined);
});

test("saveNextAction prunes buttons older than the prune age for that chat", () => {
  const id = store.saveNextAction(42, "fresh", "p");
  // Backdate it past the 14-day prune window, then save another to trigger pruning.
  const old = Date.now() - (Store.NEXT_ACTION_PRUNE_AGE_MS + 1000);
  (store as any).db.prepare("UPDATE next_actions SET created_at = ? WHERE id = ?").run(old, id);
  const newId = store.saveNextAction(42, "new", "p2");
  // The backdated button is gone; the freshly-saved one remains.
  assert.equal(store.getNextAction(42, id), undefined, "stale button pruned on write");
  assert.deepEqual(store.getNextAction(42, newId), { label: "new", prompt: "p2" }, "fresh button persisted");
});

test("dropNextActions clears a chat's buttons and returns the count", () => {
  store.saveNextAction(1, "a", "p");
  store.saveNextAction(1, "b", "p");
  store.saveNextAction(2, "c", "p");
  const removed = store.dropNextActions(1);
  assert.equal(removed, 2);
  // Other chats are untouched.
  assert.equal(store.dropNextActions(2), 1);
});

// ── approval mode + always-allow rules ──〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰

test("binding approvalMode defaults to null and round-trips", () => {
  store.upsertBinding(1, "/p", null);
  assert.equal(store.getBinding(1)!.approvalMode, null);
  store.setApprovalMode(1, "interactive");
  assert.equal(store.getBinding(1)!.approvalMode, "interactive");
  store.setApprovalMode(1, "auto");
  assert.equal(store.getBinding(1)!.approvalMode, "auto");
});

test("approvalMode survives an upsert (not wiped by binding updates)", () => {
  store.upsertBinding(1, "/p", null);
  store.setApprovalMode(1, "interactive");
  store.upsertBinding(1, "/p2", "sess-1"); // e.g. /bind again
  assert.equal(store.getBinding(1)!.approvalMode, "interactive");
  assert.equal(store.getBinding(1)!.projectPath, "/p2");
});

test("always-allow rules: add / list / isAllowed / clear", () => {
  store.upsertBinding(1, "/p", null);
  assert.equal(store.isAlwaysAllowed(1, "Bash"), false);
  store.addAlwaysAllow(1, "Bash");
  store.addAlwaysAllow(1, "Write");
  store.addAlwaysAllow(1, "Bash"); // idempotent
  assert.equal(store.isAlwaysAllowed(1, "Bash"), true);
  assert.equal(store.isAlwaysAllowed(1, "Read"), false);
  assert.deepEqual(store.listAlwaysAllow(1), ["Bash", "Write"]);

  // Remove one.
  assert.equal(store.clearAlwaysAllow(1, "Bash"), 1);
  assert.equal(store.isAlwaysAllowed(1, "Bash"), false);
  assert.deepEqual(store.listAlwaysAllow(1), ["Write"]);

  // Clear all for the chat.
  assert.equal(store.clearAlwaysAllow(1), 1);
  assert.deepEqual(store.listAlwaysAllow(1), []);
});

test("always-allow rules are scoped per chat", () => {
  store.upsertBinding(1, "/p", null);
  store.upsertBinding(2, "/q", null);
  store.addAlwaysAllow(1, "Bash");
  assert.equal(store.isAlwaysAllowed(2, "Bash"), false);
  assert.equal(store.clearAlwaysAllow(2), 0, "chat 2 has no rules");
});

test("insertTraceEvents preserves each event's own createdAt (not a single batch time)", () => {
  store.insertAudit({
    id: "audit-trace-1", chatId: 1, sessionId: null, prompt: "p",
    tools: "[]", status: "done", costUsd: null, durationMs: null,
    inputTokens: null, outputTokens: null, contextUsagePct: null,
    startedAt: 1000, endedAt: 4000,
  });
  // Three events that happened at distinct wall-clock moments during the run.
  store.insertTraceEvents("audit-trace-1", [
    { eventType: "init", eventData: "{}", createdAt: 1000 },
    { eventType: "tool", eventData: '{"name":"Bash"}', createdAt: 2500 },
    { eventType: "text", eventData: '{"content":"done"}', createdAt: 3900 },
  ]);

  const events = store.getTraceEvents("audit-trace-1");
  assert.equal(events.length, 3);
  // Each event keeps the timestamp it was captured at — the bug was that every
  // event shared the batch-insert time, collapsing the timeline.
  assert.deepEqual(events.map((e) => e.createdAt), [1000, 2500, 3900]);
});

test("insertTraceEvents falls back to batch-insert time when createdAt is absent", () => {
  store.insertAudit({
    id: "audit-trace-2", chatId: 1, sessionId: null, prompt: "p",
    tools: "[]", status: "done", costUsd: null, durationMs: null,
    inputTokens: null, outputTokens: null, contextUsagePct: null,
    startedAt: 1000, endedAt: 2000,
  });
  const before = Date.now();
  store.insertTraceEvents("audit-trace-2", [
    { eventType: "init", eventData: "{}" },
    { eventType: "tool", eventData: "{}" },
  ]);
  const events = store.getTraceEvents("audit-trace-2");
  assert.equal(events.length, 2);
  const [first, second] = events;
  assert.ok(first);
  assert.ok(second);
  // Both fall back to ~now, and stay within the bracket around the insert.
  assert.ok(first.createdAt >= before && first.createdAt <= Date.now() + 1);
  assert.equal(first.createdAt, second.createdAt);
});
// ── audit engine/model + backfill ──〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰〰

function auditSample(overrides: Partial<import("./db.js").AuditLog> = {}): import("./db.js").AuditLog {
  return {
    id: "a-" + Math.random().toString(36).slice(2),
    chatId: 7,
    sessionId: null,
    prompt: "p",
    tools: "[]",
    status: "done",
    costUsd: 0.5,
    durationMs: 1000,
    inputTokens: 100,
    outputTokens: 50,
    contextUsagePct: null,
    engine: "claude",
    model: "claude-sonnet-4-5",
    startedAt: Date.now(),
    endedAt: Date.now(),
    ...overrides,
  };
}

test("audit readers return engine and model, including getAuditLogById", () => {
  store.insertAudit(auditSample({ id: "am-1" }));
  const row = store.listAudit(7)[0]!;
  assert.equal(row.engine, "claude");
  assert.equal(row.model, "claude-sonnet-4-5");
  const byId = store.getAuditLogById("am-1");
  assert.ok(byId);
  assert.equal(byId!.engine, "claude", "getAuditLogById must map engine");
  assert.equal(byId!.model, "claude-sonnet-4-5");
  const all = store.listAllAuditLogs(10, 0).logs[0]!;
  assert.equal(all.engine, "claude");
  assert.equal(all.model, "claude-sonnet-4-5");
});

test("backfillAuditDefaults stamps pre-multi-engine rows and is idempotent", () => {
  store.insertAudit(auditSample({ id: "old-1", engine: null, model: null }));
  store.insertAudit(auditSample({ id: "new-1", engine: "opencode", model: "gpt-5" }));
  store.insertTask({
    id: "task-old", chatId: 7, projectPath: "/p", sessionId: null, prompt: "p",
    status: "aborted", engine: null, model: null, startedAt: Date.now(), endedAt: Date.now(),
  });

  store.backfillAuditDefaults("claude", "sonnet-default");

  const old = store.getAuditLogById("old-1")!;
  assert.equal(old.engine, "claude");
  assert.equal(old.model, "sonnet-default");
  // Rows that already carry an engine are untouched.
  const known = store.getAuditLogById("new-1")!;
  assert.equal(known.engine, "opencode");
  assert.equal(known.model, "gpt-5");
  const task = store.listTasks(7)[0]!;
  assert.equal(task.engine, "claude");
  assert.equal(task.model, "sonnet-default");

  // Running again must not overwrite real per-run values with new defaults.
  store.backfillAuditDefaults("opencode", "gpt-9");
  assert.equal(store.getAuditLogById("old-1")!.engine, "claude");
  assert.equal(store.getAuditLogById("old-1")!.model, "sonnet-default");
});

test("backfillAuditDefaults without a configured model leaves model NULL", () => {
  store.insertAudit(auditSample({ id: "old-2", engine: null, model: null }));
  store.backfillAuditDefaults("claude");
  const row = store.getAuditLogById("old-2")!;
  assert.equal(row.engine, "claude");
  assert.equal(row.model, null);
});

test("getAuditStats breaks usage down by engine and model", () => {
  store.insertAudit(auditSample({ id: "s-1", engine: "claude", model: "sonnet", costUsd: 1, inputTokens: 100, outputTokens: 100 }));
  store.insertAudit(auditSample({ id: "s-2", engine: "claude", model: "opus", costUsd: 2, inputTokens: 10, outputTokens: 10 }));
  store.insertAudit(auditSample({ id: "s-3", engine: "opencode", model: "gpt-5", costUsd: 4, inputTokens: 5, outputTokens: 5 }));
  store.insertAudit(auditSample({ id: "s-4", engine: null, model: null })); // pre-multi-engine row

  const stats = store.getAuditStats(0);
  assert.equal(stats.totalTasks, 4);

  const engines = Object.fromEntries(stats.byEngine.map((e) => [e.key, e]));
  // claude bucket = the two real claude rows + the NULL-engine history row.
  assert.equal(engines["claude"]!.tasks, 3, "NULL-engine history rolls into the default engine bucket");
  assert.equal(engines["claude"]!.costUsd, 3.5);
  assert.equal(engines["opencode"]!.tasks, 1);
  assert.equal(engines["opencode"]!.tokens, 10);

  const models = Object.fromEntries(stats.byModel.map((m) => [m.key, m]));
  assert.equal(models["sonnet"]!.tasks, 1);
  assert.equal(models["gpt-5"]!.tasks, 1);
  assert.equal(models["default"]!.tasks, 1, "NULL-model history rolls into the default bucket");
});

// ── multi-bot identity (bot_id) ─────────────────────────────────────────

import Database from "better-sqlite3";
/** Build a legacy-shaped DB (single-column bindings PK, no bot_id columns),
 *  then hand it to a Store so migrate() has to upgrade it. */
function withLegacyDb(fn: (dbPath: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "cobot-mig-"));
  const dbPath = join(dir, "legacy.db");
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE bindings (
      chat_id INTEGER PRIMARY KEY,
      project_path TEXT NOT NULL,
      session_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE running_tasks (
      id TEXT PRIMARY KEY, chat_id INTEGER NOT NULL, project_path TEXT NOT NULL,
      session_id TEXT, prompt TEXT NOT NULL, status TEXT NOT NULL,
      started_at INTEGER NOT NULL, ended_at INTEGER
    );
    CREATE TABLE cron_jobs (
      id TEXT PRIMARY KEY, chat_id INTEGER NOT NULL, project_path TEXT NOT NULL,
      schedule TEXT NOT NULL, prompt TEXT NOT NULL, claude_session_id TEXT,
      enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, last_run_at INTEGER
    );
    CREATE TABLE queued_tasks (
      id TEXT PRIMARY KEY, chat_id INTEGER NOT NULL, project_path TEXT,
      prompt TEXT NOT NULL, display_text TEXT NOT NULL, media TEXT,
      origin TEXT NOT NULL DEFAULT 'interactive', cron_job_id TEXT, created_at INTEGER NOT NULL
    );
    CREATE TABLE audit_logs (
      id TEXT PRIMARY KEY, chat_id INTEGER NOT NULL, session_id TEXT, prompt TEXT NOT NULL,
      tools TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL, cost_usd REAL, duration_ms REAL,
      input_tokens INTEGER, output_tokens INTEGER, context_usage_pct REAL,
      started_at INTEGER NOT NULL, ended_at INTEGER
    );
    INSERT INTO bindings (chat_id, project_path, session_id, created_at, updated_at)
      VALUES (42, '/legacy/proj', 'sess-old', 1000, 2000);
    INSERT INTO cron_jobs (id, chat_id, project_path, schedule, prompt, claude_session_id, enabled, created_at)
      VALUES ('c-legacy', 42, '/legacy/proj', '0 9 * * *', 'legacy job', NULL, 1, 1000);
  `);
  db.close();
  try {
    fn(dbPath);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("migrate: rebuilds bindings with PRIMARY KEY (bot_id, chat_id)", () => {
  withLegacyDb((dbPath) => {
    new Store(dbPath); // constructor runs migrate()
    const db = new Database(dbPath, { readonly: true });
    try {
      const pkCols = (db.prepare("PRAGMA table_info(bindings)").all() as { name: string; pk: number }[])
        .filter((c) => c.pk > 0)
        .sort((a, b) => a.pk - b.pk)
        .map((c) => c.name);
      assert.deepEqual(pkCols, ["bot_id", "chat_id"]);
    } finally {
      db.close();
    }
  });
});

test("migrate: legacy bindings are copied and stamped bot_id='default'", () => {
  withLegacyDb((dbPath) => {
    const s = new Store(dbPath);
    try {
      const b = s.getBinding(42)!;
      assert.ok(b);
      assert.equal(b.botId, "default");
      assert.equal(b.projectPath, "/legacy/proj");
      assert.equal(b.sessionId, "sess-old");
      assert.deepEqual(s.getBinding(42, "other"), undefined, "no row under another bot");
    } finally {
      s.close();
    }
  });
});

test("migrate: adds bot_id to the other chat-scoped tables (legacy rows = default)", () => {
  withLegacyDb((dbPath) => {
    const s = new Store(dbPath);
    try {
      // The legacy cron row is visible only under 'default'.
      assert.equal(s.listCron(42, "default").length, 1);
      assert.equal(s.listCron(42, "other").length, 0);
      assert.equal(s.listAllCron("default").length, 1);
      assert.equal(s.listAllCron("other").length, 0);
    } finally {
      s.close();
    }

    const db = new Database(dbPath, { readonly: true });
    try {
      for (const table of ["bindings", "running_tasks", "queued_tasks", "cron_jobs", "audit_logs"]) {
        const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
        assert.ok(cols.some((c) => c.name === "bot_id"), `${table} has bot_id`);
      }
    } finally {
      db.close();
    }
  });
});

test("migrate: running twice is idempotent (no data loss, no errors)", () => {
  withLegacyDb((dbPath) => {
    const first = new Store(dbPath);
    first.close();
    // Second open re-runs SCHEMA + migrate() over the already-migrated file.
    const second = new Store(dbPath);
    try {
      assert.equal(second.getBinding(42)!.projectPath, "/legacy/proj");
      assert.equal(second.listAllCron("default").length, 1);
    } finally {
      second.close();
    }
  });
});

test("bindings are isolated per bot for the same chat id", () => {
  store.upsertBinding(7, "/a", null, "alpha");
  store.upsertBinding(7, "/b", "sess-b", "beta");
  assert.equal(store.getBinding(7, "alpha")!.projectPath, "/a");
  assert.equal(store.getBinding(7, "beta")!.projectPath, "/b");
  assert.equal(store.getBinding(7, "beta")!.sessionId, "sess-b");
  // Legacy default is untouched by either.
  assert.deepEqual(store.getBinding(7), undefined);
});

test("forBot scopes every chat-scoped method without changing call shape", () => {
  const alpha = store.forBot("alpha");
  alpha.upsertBinding(9, "/alpha-proj", null);
  alpha.setSessionId(9, "sess-alpha");
  alpha.setModel(9, "model-a");
  assert.equal(store.getBinding(9, "alpha")!.projectPath, "/alpha-proj");
  assert.equal(store.getBinding(9, "alpha")!.sessionId, "sess-alpha");
  assert.equal(store.getBinding(9, "alpha")!.model, "model-a");
  // Nothing leaked into default or another bot.
  assert.deepEqual(store.getBinding(9), undefined);
  assert.deepEqual(store.getBinding(9, "beta"), undefined);

  // Queue + tasks all follow the same scope.
  alpha.enqueueTask({ id: "q-1", chatId: 9, projectPath: "/p", prompt: "hi", displayText: "hi", media: null, origin: "interactive", cronJobId: null, createdAt: 1 });
  assert.equal(alpha.queueLength(9), 1);
  assert.equal(store.queueLength(9), 0, "default bot sees no queue");
  assert.equal(alpha.dequeueTask(9)?.id, "q-1");

  alpha.insertTask({ id: "t-1", chatId: 9, projectPath: "/p", sessionId: null, prompt: "x", status: "done", startedAt: 1, endedAt: 2 });
  assert.equal(alpha.listTasks(9).length, 1);
  assert.equal(store.listTasks(9).length, 0);

  assert.equal(store.forBot("default"), store, "default view is the store itself (zero overhead)");
});

// ── bot-scoped admin analytics ─────────────────────────────────────────

test("admin analytics: botId narrows stats/daily/audit/tools; undefined is unchanged", () => {
  const now = Date.now();
  const mk = (id: string, over: Partial<AuditLog> = {}): AuditLog => ({
    id,
    chatId: 1,
    sessionId: null,
    prompt: "p",
    tools: JSON.stringify(["Read", "Bash"]),
    status: "done",
    costUsd: 1,
    durationMs: 10,
    inputTokens: 10,
    outputTokens: 5,
    contextUsagePct: null,
    startedAt: now,
    endedAt: now,
    ...over,
  });
  store.insertAudit(mk("a-1", { costUsd: 1 }), "A");
  store.insertAudit(mk("a-2", { costUsd: 2, status: "error", tools: JSON.stringify(["Read"]) }), "A");
  store.insertAudit(mk("b-1", { costUsd: 10, inputTokens: 100, outputTokens: 100 }), "B");

  // getAuditStats
  assert.equal(store.getAuditStats(0).totalTasks, 3);
  assert.equal(store.getAuditStats(0).totalCostUsd, 13);
  const aStats = store.getAuditStats(0, "A");
  assert.equal(aStats.totalTasks, 2);
  assert.equal(aStats.doneTasks, 1);
  assert.equal(aStats.errorTasks, 1);
  assert.equal(aStats.totalCostUsd, 3);
  assert.equal(aStats.totalTokens, 30);
  assert.equal(store.getAuditStats(0, "B").totalCostUsd, 10);

  // getDailyAnalytics
  assert.equal(store.getDailyAnalytics(7).reduce((n, d) => n + d.totalTasks, 0), 3);
  const aDaily = store.getDailyAnalytics(7, "A");
  assert.equal(aDaily.reduce((n, d) => n + d.totalTasks, 0), 2);
  assert.equal(aDaily.reduce((n, d) => n + d.totalCostUsd, 0), 3);

  // listAllAuditLogs: total is scoped; every row carries its botId.
  const all = store.listAllAuditLogs(50, 0);
  assert.equal(all.total, 3);
  assert.deepEqual(all.logs.map((l) => l.botId).sort(), ["A", "A", "B"]);
  const aLogs = store.listAllAuditLogs(50, 0, "A");
  assert.equal(aLogs.total, 2);
  assert.ok(aLogs.logs.every((l) => l.botId === "A"));

  // getToolUsageDistribution
  assert.deepEqual(
    Object.fromEntries(store.getToolUsageDistribution().map((t) => [t.tool, t.count])),
    { Read: 3, Bash: 2 },
  );
  assert.deepEqual(
    Object.fromEntries(store.getToolUsageDistribution("A").map((t) => [t.tool, t.count])),
    { Read: 2, Bash: 1 },
  );

  // undefined reproduces the unfiltered result exactly (same data, two calls).
  assert.deepEqual(store.getAuditStats(0, undefined), store.getAuditStats(0));
  assert.deepEqual(store.getDailyAnalytics(7, undefined), store.getDailyAnalytics(7));
  assert.deepEqual(store.listAllAuditLogs(50, 0, undefined), store.listAllAuditLogs(50, 0));
  assert.deepEqual(store.getToolUsageDistribution(undefined), store.getToolUsageDistribution());
});

// ── conversation timeline (Mini App) ──────────────────────────────────

function audit(over: Partial<AuditLog> & Pick<AuditLog, "id" | "sessionId" | "prompt" | "startedAt">): AuditLog {
  return {
    chatId: 7, tools: JSON.stringify(["Bash"]), status: "done", costUsd: 0.1, durationMs: 1000,
    inputTokens: 10, outputTokens: 5, contextUsagePct: 5, endedAt: null, ...over,
  };
}

test("listConversationSessions groups a chat's audit rows by session, most recently active first", () => {
  store.insertAudit(audit({ id: "c1", sessionId: "s-old", prompt: "first turn", startedAt: 100 }));
  store.insertAudit(audit({ id: "c2", sessionId: "s-old", prompt: "latest old turn", startedAt: 300 }));
  store.insertAudit(audit({ id: "c3", sessionId: "s-new", prompt: "newest session", startedAt: 500 }));
  // No session id: not a conversation.
  store.insertAudit(audit({ id: "c4", sessionId: null, prompt: "no session", startedAt: 900 }));
  store.insertAudit(audit({ id: "c5", sessionId: "", prompt: "empty session", startedAt: 901 }));

  const list = store.listConversationSessions(7);
  assert.deepEqual(list.map((c) => [c.sessionId, c.tasks, c.lastPrompt]), [
    ["s-new", 1, "newest session"],
    ["s-old", 2, "latest old turn"],
  ]);
  assert.deepEqual([list[1]!.firstAt, list[1]!.lastAt], [100, 300]);
  assert.equal(store.countAuditWithoutSession(7), 2);

  assert.deepEqual(store.listConversationSessions(7, "default", 1).map((c) => c.sessionId), ["s-new"], "limit applies");
  assert.deepEqual(store.listConversationSessions(8), [], "another chat sees nothing");
});

test("listConversationSessions and listAuditBySession are isolated per chat and per bot", () => {
  const alpha = store.forBot("alpha");
  store.insertAudit(audit({ id: "d1", sessionId: "s1", prompt: "default bot", startedAt: 100 }));
  store.insertAudit(audit({ id: "d2", chatId: 8, sessionId: "s1", prompt: "other chat", startedAt: 200 }));
  alpha.insertAudit(audit({ id: "d3", sessionId: "s1", prompt: "alpha bot", startedAt: 300 }));

  // Both queries take the bot id explicitly (their signatures are not forBot-shaped).
  assert.deepEqual(store.listConversationSessions(7).map((c) => c.lastPrompt), ["default bot"]);
  assert.deepEqual(store.listConversationSessions(7, "alpha").map((c) => c.lastPrompt), ["alpha bot"]);
  assert.deepEqual(store.listConversationSessions(8).map((c) => c.lastPrompt), ["other chat"]);

  assert.deepEqual(store.listAuditBySession(7, "s1").map((a) => a.id), ["d1"]);
  assert.deepEqual(store.listAuditBySession(7, "s1", 50, "alpha").map((a) => a.id), ["d3"]);
  assert.deepEqual(store.listAuditBySession(8, "s1").map((a) => a.id), ["d2"]);
  assert.deepEqual(store.listAuditBySession(7, "nope"), []);
});

test("the conversation queries are not bot-scoped through forBot: omitting the bot id reads the default bot", () => {
  const alpha = store.forBot("alpha");
  store.insertAudit(audit({ id: "e1", sessionId: "s1", prompt: "default bot", startedAt: 100 }), "default");
  alpha.insertAudit(audit({ id: "e2", sessionId: "s1", prompt: "alpha bot", startedAt: 200 }));
  // A caller that forgets the bot id gets the default bot's rows, never another bot's.
  assert.deepEqual(alpha.listConversationSessions(7).map((c) => c.lastPrompt), ["default bot"]);
  assert.deepEqual(alpha.listAuditBySession(7, "s1").map((a) => a.id), ["e1"]);
});

test("listAuditBySession returns a session's turns oldest first, fully mapped, and keeps the newest when over the limit", () => {
  const turns = [500, 100, 300, 200, 400].map((startedAt, i) =>
    audit({ id: "t" + startedAt, sessionId: "s1", prompt: "turn " + i, startedAt, endedAt: startedAt + 5, engine: "opencode", model: "m-1" }),
  );
  for (const t of turns) store.insertAudit(t);
  // A different session and a sessionless row in the same chat are left out.
  store.insertAudit(audit({ id: "other", sessionId: "s2", prompt: "other session", startedAt: 50 }));
  store.insertAudit(audit({ id: "none", sessionId: null, prompt: "no session", startedAt: 50 }));

  const all = store.listAuditBySession(7, "s1");
  assert.deepEqual(all.map((a) => a.startedAt), [100, 200, 300, 400, 500]);
  const first = all[0]!;
  assert.equal(first.id, "t100");
  assert.equal(first.prompt, "turn 1");
  assert.equal(first.engine, "opencode");
  assert.equal(first.model, "m-1");
  assert.equal(first.costUsd, 0.1);
  assert.equal(first.durationMs, 1000);
  assert.equal(first.inputTokens, 10);
  assert.equal(first.outputTokens, 5);
  assert.equal(first.contextUsagePct, 5);
  assert.equal(first.endedAt, 105);
  assert.equal(first.chatId, 7);
  assert.equal(first.botId, "default");
  assert.equal(first.sessionId, "s1");
  assert.deepEqual(JSON.parse(first.tools), ["Bash"]);

  // Over the limit: the newest turns are kept, still oldest first.
  assert.deepEqual(store.listAuditBySession(7, "s1", 2).map((a) => a.startedAt), [400, 500]);
});
