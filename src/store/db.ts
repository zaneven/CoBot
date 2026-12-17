import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import type { Database as DB } from "better-sqlite3";
import { logger } from "../util/logger.js";

export type EngineBackend = "claude" | "opencode" | "agy" | "dsh";

export interface Binding {
  /** Owning bot identity (multi-bot mode); "default" for legacy rows. */
  botId?: string;
  chatId: number;
  projectPath: string;
  /** Active session UUID for this chat (null = fresh next run). */
  sessionId: string | null;
  /** Per-chat tool-approval mode (null = use config default). */
  approvalMode: ApprovalMode | null;
  /** Per-chat model override chosen via /models (null = follow config default). */
  model: string | null;
  /** Per-chat engine backend override (null = follow config default). */
  engine: EngineBackend | null;
  createdAt: number;
  updatedAt: number;
}

/** Tool-approval mode for a chat. Phase 1 supports auto + interactive. */
export type ApprovalMode = "auto" | "interactive";

export interface RunningTask {
  id: string;
  /** Owning bot identity (multi-bot mode); "default" for legacy rows. */
  botId?: string;
  chatId: number;
  projectPath: string;
  sessionId: string | null;
  prompt: string;
  status: "running" | "done" | "aborted" | "error";
  /** Engine backend the task was dispatched to (null = pre-multi-engine row). */
  engine?: string | null;
  /** Model id the task ran with (null = engine CLI's own default). */
  model?: string | null;
  startedAt: number;
  endedAt: number | null;
}

export interface CronJob {
  id: string;
  /** Owning bot identity (multi-bot mode); "default" for legacy rows. */
  botId?: string;
  chatId: number;
  projectPath: string;
  schedule: string;
  prompt: string;
  claudeSessionId: string | null;
  enabled: number;
  createdAt: number;
  lastRunAt: number | null;
}

/**
 * A prompt waiting in a chat's queue (persisted so it survives restarts).
 * `media` is a JSON array of `{ kind, mediaType, fileName, path }` pointing at
 * temp files on disk — Buffers are never serialized into the DB. Origin and
 * cronJobId let the drainer resume the right cron session when it runs.
 */
export interface QueuedTask {
  id: string;
  /** Owning bot identity (multi-bot mode); "default" for legacy rows. */
  botId?: string;
  chatId: number;
  /** Project path captured at enqueue (intent); null = resolve binding on drain. */
  projectPath: string | null;
  prompt: string;
  displayText: string;
  media: string | null;
  origin: "interactive" | "cron";
  cronJobId: string | null;
  createdAt: number;
  /** Why this item is still waiting (set by the drainer when it can't start).
   *  "project_busy" | "at_capacity"; null/undefined = no recorded reason. */
  waitReason?: string | null;
}

/**
 * A persisted "next-step" suggestion button. Inline `next:<id>` buttons under a
 * finished result resolve to one of these. Persisted (not in-memory) so a button
 * stays tappable across bot restarts and never expires on a timer — it is only
 * pruned after a long age to bound growth. Lookup is non-destructive, so the same
 * button can be tapped more than once.
 */
export interface NextAction {
  id: string;
  chatId: number;
  label: string;
  prompt: string;
  createdAt: number;
}

/** Immutable record of one Claude Code / OpenCode task, for audit and cost accounting. */
export interface AuditLog {
  id: string;
  /** Owning bot identity (multi-bot mode); "default" for legacy rows. */
  botId?: string;
  chatId: number;
  sessionId: string | null;
  prompt: string;
  /** JSON-encoded array of distinct tool names used during the task. */
  tools: string;
  status: "done" | "aborted" | "error";
  costUsd: number | null;
  durationMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  contextUsagePct: number | null;
  engine?: string | null;
  /** Model id the task actually ran with (null = engine CLI's own default). */
  model?: string | null;
  startedAt: number;
  endedAt: number | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS bindings (
  bot_id     TEXT NOT NULL DEFAULT 'default',
  chat_id    INTEGER NOT NULL,
  project_path TEXT NOT NULL,
  session_id TEXT,
  approval_mode TEXT,
  model TEXT,
  engine TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (bot_id, chat_id)
);
CREATE TABLE IF NOT EXISTS running_tasks (
  id           TEXT PRIMARY KEY,
  bot_id       TEXT NOT NULL DEFAULT 'default',
  chat_id      INTEGER NOT NULL,
  project_path TEXT NOT NULL,
  session_id   TEXT,
  prompt       TEXT NOT NULL,
  status       TEXT NOT NULL,
  engine       TEXT,
  model        TEXT,
  started_at   INTEGER NOT NULL,
  ended_at     INTEGER
);
CREATE TABLE IF NOT EXISTS cron_jobs (
  id                TEXT PRIMARY KEY,
  bot_id            TEXT NOT NULL DEFAULT 'default',
  chat_id           INTEGER NOT NULL,
  project_path      TEXT NOT NULL,
  schedule          TEXT NOT NULL,
  prompt            TEXT NOT NULL,
  claude_session_id TEXT,
  enabled           INTEGER NOT NULL DEFAULT 1,
  created_at        INTEGER NOT NULL,
  last_run_at       INTEGER
);
CREATE INDEX IF NOT EXISTS idx_running_project ON running_tasks(project_path);
CREATE TABLE IF NOT EXISTS queued_tasks (
  id           TEXT PRIMARY KEY,
  bot_id       TEXT NOT NULL DEFAULT 'default',
  chat_id      INTEGER NOT NULL,
  project_path TEXT,
  prompt       TEXT NOT NULL,
  display_text TEXT NOT NULL,
  media        TEXT,
  origin       TEXT NOT NULL DEFAULT 'interactive',
  cron_job_id  TEXT,
  created_at   INTEGER NOT NULL,
  wait_reason  TEXT
);
CREATE INDEX IF NOT EXISTS idx_queued_project ON queued_tasks(project_path);
CREATE TABLE IF NOT EXISTS audit_logs (
  id           TEXT PRIMARY KEY,
  bot_id       TEXT NOT NULL DEFAULT 'default',
  chat_id      INTEGER NOT NULL,
  session_id   TEXT,
  prompt       TEXT NOT NULL,
  tools        TEXT NOT NULL DEFAULT '[]',
  status       TEXT NOT NULL,
  cost_usd     REAL,
  duration_ms  REAL,
  input_tokens INTEGER,
  output_tokens INTEGER,
  context_usage_pct REAL,
  engine       TEXT,
  model        TEXT,
  started_at   INTEGER NOT NULL,
  ended_at     INTEGER
);
CREATE INDEX IF NOT EXISTS idx_audit_chat ON audit_logs(chat_id, started_at);
CREATE TABLE IF NOT EXISTS approval_rules (
  chat_id    INTEGER NOT NULL,
  tool_name  TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (chat_id, tool_name)
);
CREATE INDEX IF NOT EXISTS idx_approval_chat ON approval_rules(chat_id);
CREATE TABLE IF NOT EXISTS next_actions (
  id         TEXT PRIMARY KEY,
  chat_id    INTEGER NOT NULL,
  label      TEXT NOT NULL,
  prompt     TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_next_actions_chat ON next_actions(chat_id);
CREATE TABLE IF NOT EXISTS trace_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  audit_id   TEXT NOT NULL,
  event_type TEXT NOT NULL,
  event_data TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_trace_audit ON trace_events(audit_id, created_at);
`;

/** Add columns introduced after the initial schema, idempotently. Older DB
 *  files won't have `bindings.approval_mode` since CREATE TABLE IF NOT EXISTS
 *  doesn't extend existing tables. */
function migrate(db: DB): void {
  // ---- multi-bot identity (bot_id) ----
  // Older DBs may predate the approval_mode/model/engine columns too. Add them
  // first so the bindings rebuild below can copy a complete column set.
  let bindingsCols = db.prepare("PRAGMA table_info(bindings)").all() as { name: string }[];
  if (!bindingsCols.some((c) => c.name === "approval_mode")) {
    db.exec("ALTER TABLE bindings ADD COLUMN approval_mode TEXT");
  }
  if (!bindingsCols.some((c) => c.name === "model")) {
    db.exec("ALTER TABLE bindings ADD COLUMN model TEXT");
  }
  if (!bindingsCols.some((c) => c.name === "engine")) {
    db.exec("ALTER TABLE bindings ADD COLUMN engine TEXT");
  }
  bindingsCols = db.prepare("PRAGMA table_info(bindings)").all() as { name: string }[];

  // bindings: SQLite can't alter a primary key, so the whole table is rebuilt
  // with PRIMARY KEY (bot_id, chat_id). Existing rows become bot 'default'.
  // Guard: the presence of bot_id means a prior run already rebuilt it.
  if (!bindingsCols.some((c) => c.name === "bot_id")) {
    db.exec(`
      CREATE TABLE bindings_new (
        bot_id       TEXT NOT NULL DEFAULT 'default',
        chat_id      INTEGER NOT NULL,
        project_path TEXT NOT NULL,
        session_id   TEXT,
        approval_mode TEXT,
        model TEXT,
        engine TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (bot_id, chat_id)
      );
      INSERT INTO bindings_new (bot_id, chat_id, project_path, session_id, approval_mode, model, engine, created_at, updated_at)
        SELECT 'default', chat_id, project_path, session_id, approval_mode, model, engine, created_at, updated_at FROM bindings;
      DROP TABLE bindings;
      ALTER TABLE bindings_new RENAME TO bindings;
    `);
  }

  // The other four chat-scoped tables only need a plain column. `audit_logs`
  // is included because per-bot stats read it. Each ADD COLUMN is guarded with
  // PRAGMA table_info (not try/catch) so a real failure still surfaces.
  const botIdTables = ["running_tasks", "queued_tasks", "cron_jobs", "audit_logs"];
  for (const table of botIdTables) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (!cols.some((c) => c.name === "bot_id")) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN bot_id TEXT NOT NULL DEFAULT 'default'`);
    }
  }
  // Indexes are (re)created unconditionally — CREATE INDEX IF NOT EXISTS is
  // already idempotent, and an old DB's single-column indexes would otherwise
  // linger next to the new composite ones.
  db.exec(`
    DROP INDEX IF EXISTS idx_running_chat;
    DROP INDEX IF EXISTS idx_queued_chat;
    DROP INDEX IF EXISTS idx_cron_chat;
    DROP INDEX IF EXISTS idx_audit_chat;
    CREATE INDEX IF NOT EXISTS idx_running_chat ON running_tasks(bot_id, chat_id);
    CREATE INDEX IF NOT EXISTS idx_running_project ON running_tasks(project_path);
    CREATE INDEX IF NOT EXISTS idx_queued_chat ON queued_tasks(bot_id, chat_id);
    CREATE INDEX IF NOT EXISTS idx_queued_project ON queued_tasks(project_path);
    CREATE INDEX IF NOT EXISTS idx_cron_chat ON cron_jobs(bot_id, chat_id);
    CREATE INDEX IF NOT EXISTS idx_audit_chat ON audit_logs(bot_id, chat_id, started_at);
  `);

  const auditCols = db.prepare("PRAGMA table_info(audit_logs)").all() as { name: string }[];
  if (!auditCols.some((c) => c.name === "engine")) {
    db.exec("ALTER TABLE audit_logs ADD COLUMN engine TEXT");
  }
  if (!auditCols.some((c) => c.name === "model")) {
    db.exec("ALTER TABLE audit_logs ADD COLUMN model TEXT");
  }
  const taskCols = db.prepare("PRAGMA table_info(running_tasks)").all() as { name: string }[];
  if (!taskCols.some((c) => c.name === "engine")) {
    db.exec("ALTER TABLE running_tasks ADD COLUMN engine TEXT");
  }
  if (!taskCols.some((c) => c.name === "model")) {
    db.exec("ALTER TABLE running_tasks ADD COLUMN model TEXT");
  }
  // queued_tasks.wait_reason: M2 drainer stores why an item is still waiting
  // (project_busy / at_capacity). Guarded with PRAGMA table_info like the rest.
  const queueCols = db.prepare("PRAGMA table_info(queued_tasks)").all() as { name: string }[];
  if (!queueCols.some((c) => c.name === "wait_reason")) {
    db.exec("ALTER TABLE queued_tasks ADD COLUMN wait_reason TEXT");
  }
  const tableNames = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[];
  if (!tableNames.some((t) => t.name === "trace_events")) {
    db.exec(
      `CREATE TABLE IF NOT EXISTS trace_events (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        audit_id   TEXT NOT NULL,
        event_type TEXT NOT NULL,
        event_data TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_trace_audit ON trace_events(audit_id, created_at);`
    );
  }
}

export class Store {
  private db: DB;

  constructor(dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.exec(SCHEMA);
    migrate(this.db);
    logger.debug({ dbPath }, "store initialized");
  }

  /** Chat-scoped methods: each accepts `botId` as its trailing argument. */
  private static readonly BOT_SCOPED_METHODS = [
    "getBinding",
    "upsertBinding",
    "setSessionId",
    "setApprovalMode",
    "setModel",
    "setEngine",
    "clearBinding",
    "insertTask",
    "listTasks",
    "listTasksByProject",
    "insertCron",
    "listCron",
    "deleteCron",
    "insertAudit",
    "listAudit",
    // listConversationSessions / listAuditBySession have another parameter
    // after the optional botId, which does not fit the append-botId shape of
    // forBot(); their callers pass the bot id explicitly.
    "countAuditWithoutSession",
    "sumCostSince",
    "sumTokensSince",
    "enqueueTask",
    "dequeueTask",
    "queueLength",
    "queuedTasks",
    "dropQueue",
  ] as const;

  /**
   * Return a view of this Store whose chat-scoped calls are automatically
   * scoped to `botId` — every listed method gets `botId` appended as its last
   * argument. Handlers can keep their existing `store.getBinding(chatId)`
   * call shape; the facade makes it read `WHERE bot_id = ?`.
   *
   * The returned object shares the same SQLite handle (methods resolve `db`
   * through the prototype chain). "default" is returned as-is: the single-bot
   * path stays exactly the code it was before multi-bot support.
   */
  forBot(botId: string): Store {
    if (botId === "default") return this;
    const scoped = Object.create(this) as Store;
    for (const name of Store.BOT_SCOPED_METHODS) {
      const fn = (this as unknown as Record<string, (...a: unknown[]) => unknown>)[name]!;
      (scoped as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => fn.apply(this, [...args, botId]);
    }
    return scoped;
  }

  // ---- bindings ----
  getBinding(chatId: number, botId: string = "default"): Binding | undefined {
    const r = this.db
      .prepare("SELECT bot_id, chat_id, project_path, session_id, approval_mode, model, engine, created_at, updated_at FROM bindings WHERE bot_id = ? AND chat_id = ?")
      .get(botId, chatId) as
      | { bot_id: string; chat_id: number; project_path: string; session_id: string | null; approval_mode: string | null; model: string | null; engine: string | null; created_at: number; updated_at: number }
      | undefined;
    if (!r) return undefined;
    return {
      botId: r.bot_id,
      chatId: r.chat_id,
      projectPath: r.project_path,
      sessionId: r.session_id,
      approvalMode: (r.approval_mode as ApprovalMode | null) ?? null,
      model: r.model ?? null,
      engine: (r.engine as EngineBackend | null) ?? null,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  upsertBinding(chatId: number, projectPath: string, sessionId: string | null = null, botId: string = "default"): void {
    const now = Date.now();
    const existing = this.getBinding(chatId, botId);
    this.db
      .prepare(
        `INSERT INTO bindings (bot_id, chat_id, project_path, session_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(bot_id, chat_id) DO UPDATE SET project_path = excluded.project_path, session_id = excluded.session_id, updated_at = excluded.updated_at`,
      )
      .run(botId, chatId, projectPath, sessionId, existing?.createdAt ?? now, now);
  }

  setSessionId(chatId: number, sessionId: string | null, botId: string = "default"): void {
    this.db.prepare("UPDATE bindings SET session_id = ?, updated_at = ? WHERE bot_id = ? AND chat_id = ?").run(sessionId, Date.now(), botId, chatId);
  }

  /** Set the per-chat tool-approval mode. The binding must already exist. */
  setApprovalMode(chatId: number, mode: ApprovalMode, botId: string = "default"): void {
    this.db.prepare("UPDATE bindings SET approval_mode = ?, updated_at = ? WHERE bot_id = ? AND chat_id = ?").run(mode, Date.now(), botId, chatId);
  }

  /** Set the per-chat model override (null = clear it, follow config default).
   *  Takes effect on the next dispatched task; the binding must already exist. */
  setModel(chatId: number, model: string | null, botId: string = "default"): void {
    this.db.prepare("UPDATE bindings SET model = ?, updated_at = ? WHERE bot_id = ? AND chat_id = ?").run(model, Date.now(), botId, chatId);
  }

  /** Set the per-chat engine backend override (null = clear it, follow config default).
   *  Takes effect on the next dispatched task; the binding must already exist. */
  setEngine(chatId: number, engine: EngineBackend | null, botId: string = "default"): void {
    this.db.prepare("UPDATE bindings SET engine = ?, updated_at = ? WHERE bot_id = ? AND chat_id = ?").run(engine, Date.now(), botId, chatId);
  }

  clearBinding(chatId: number, botId: string = "default"): void {
    this.db.prepare("DELETE FROM bindings WHERE bot_id = ? AND chat_id = ?").run(botId, chatId);
  }

  // ---- running tasks ----
  insertTask(t: RunningTask, botId: string = "default"): void {
    this.db
      .prepare(
        `INSERT INTO running_tasks (id, bot_id, chat_id, project_path, session_id, prompt, status, engine, model, started_at, ended_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(t.id, botId, t.chatId, t.projectPath, t.sessionId, t.prompt, t.status, t.engine ?? null, t.model ?? null, t.startedAt, t.endedAt);
  }

  updateTaskStatus(id: string, status: RunningTask["status"], endedAt: number | null): void {
    this.db.prepare("UPDATE running_tasks SET status = ?, ended_at = ? WHERE id = ?").run(status, endedAt, id);
  }

  listTasks(chatId: number, botId: string = "default"): RunningTask[] { return this.listTasksByProject(chatId, undefined, botId); }

  listTasksByProject(chatId: number, projectPath?: string, botId: string = "default"): RunningTask[] {
    const [where, params] = projectPath
      ? ["WHERE bot_id = ? AND chat_id = ? AND project_path = ?", [botId, chatId, projectPath]]
      : ["WHERE bot_id = ? AND chat_id = ?", [botId, chatId]];
    const rows = this.db
      .prepare(`SELECT * FROM running_tasks ${where} ORDER BY started_at DESC LIMIT 20`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRunningTask(r));
  }

  /** Map a raw running_tasks row to a {@link RunningTask}. Shared by
   *  listTasksByProject and sweepStaleRunning. */
  private mapRunningTask(r: Record<string, unknown>): RunningTask {
    return {
      id: r.id as string,
      botId: (r.bot_id as string | null) ?? "default",
      chatId: r.chat_id as number,
      projectPath: r.project_path as string,
      sessionId: (r.session_id as string | null) ?? null,
      prompt: r.prompt as string,
      status: r.status as RunningTask["status"],
      engine: (r.engine as string | null) ?? null,
      model: (r.model as string | null) ?? null,
      startedAt: r.started_at as number,
      endedAt: (r.ended_at as number | null) ?? null,
    };
  }

  // ---- cron jobs ----
  insertCron(c: CronJob, botId: string = "default"): void {
    this.db
      .prepare(
        `INSERT INTO cron_jobs (id, bot_id, chat_id, project_path, schedule, prompt, claude_session_id, enabled, created_at, last_run_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(c.id, botId, c.chatId, c.projectPath, c.schedule, c.prompt, c.claudeSessionId, c.enabled, c.createdAt, c.lastRunAt);
  }

  /** Map a raw cron_jobs row to a {@link CronJob}. */
  private mapCron(r: Record<string, unknown>): CronJob {
    return {
      id: r.id as string,
      botId: (r.bot_id as string | null) ?? "default",
      chatId: r.chat_id as number,
      projectPath: r.project_path as string,
      schedule: r.schedule as string,
      prompt: r.prompt as string,
      claudeSessionId: (r.claude_session_id as string | null) ?? null,
      enabled: r.enabled as number,
      createdAt: r.created_at as number,
      lastRunAt: (r.last_run_at as number | null) ?? null,
    };
  }

  listCron(chatId: number, botId: string = "default"): CronJob[] {
    const rows = this.db.prepare("SELECT * FROM cron_jobs WHERE bot_id = ? AND chat_id = ? ORDER BY created_at DESC").all(botId, chatId) as Record<string, unknown>[];
    return rows.map((r) => this.mapCron(r));
  }

  /** Look up a single cron job by id (regardless of enabled state). */
  getCron(id: string): CronJob | undefined {
    const r = this.db.prepare("SELECT * FROM cron_jobs WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    if (!r) return undefined;
    return this.mapCron(r);
  }

  deleteCron(chatId: number, id: string, botId: string = "default"): boolean {
    const res = this.db.prepare("DELETE FROM cron_jobs WHERE id = ? AND bot_id = ? AND chat_id = ?").run(id, botId, chatId);
    return res.changes > 0;
  }

  setCronLastRun(id: string, ts: number): void {
    this.db.prepare("UPDATE cron_jobs SET last_run_at = ? WHERE id = ?").run(ts, id);
  }

  setCronSessionId(id: string, sessionId: string): void {
    this.db.prepare("UPDATE cron_jobs SET claude_session_id = ? WHERE id = ?").run(sessionId, id);
  }

  setCronEnabled(id: string, enabled: 1 | 0): void {
    this.db.prepare("UPDATE cron_jobs SET enabled = ? WHERE id = ?").run(enabled, id);
  }

  listAllCron(botId?: string): CronJob[] {
    const rows = (botId
      ? this.db.prepare("SELECT * FROM cron_jobs WHERE enabled = 1 AND bot_id = ?").all(botId)
      : this.db.prepare("SELECT * FROM cron_jobs WHERE enabled = 1").all()) as Record<string, unknown>[];
    return rows.map((r) => this.mapCron(r));
  }

  close(): void {
    this.db.close();
  }

  /** At startup, mark any tasks still recorded as 'running' as aborted and
   *  return them so the caller can notify each affected chat. A 'running' row
   *  can only exist if the previous process died mid-task (watchdog / OOM /
   *  crash) — the dead process never ran its dashboard finalize, so without a
   *  startup notification the user is left staring at a frozen "任务进行中"
   *  card with no message and assumes the task hung. Returns the swept rows in
   *  their post-sweep (aborted) state, carrying chatId/prompt/projectPath for
   *  the notification. SELECT-then-UPDATE is safe at startup: nothing runs
   *  concurrently. (An intentional /restart is unaffected — cobot.sh's cmd_stop
   *  pre-sweeps via sqlite3, so this finds zero rows then.)
   *
   *  Every row this call aborts gets `ended_at = now` (the scan instant). A
   *  crashed task's true end is unknowable; the scan instant is the moment the
   *  task is actually closed, mirrors the live abort path (registry.finish
   *  stamps Date.now()), and guarantees `ended_at >= started_at`. Rows are
   *  never left as `aborted` with a NULL end — a NULL duration shows as
   *  "running forever" in the admin UI and pollutes any interval/overlap query
   *  with an open-ended interval.
   *
   *  Self-healing: older builds (and the pre-fix `cobot stop` sqlite3 sweep)
   *  left `aborted` rows with a NULL `ended_at`. Those are repaired here too,
   *  using `started_at` — the only fact on record. That makes the interval
   *  zero-length, which understates an unknown duration but can never fabricate
   *  concurrency or inflate a task's runtime. Idempotent: rows that already
   *  have an end timestamp (or are still running) are untouched. */
  sweepStaleRunning(): RunningTask[] {
    const rows = this.db
      .prepare("SELECT * FROM running_tasks WHERE status = 'running'")
      .all() as Array<Record<string, unknown>>;
    const now = Date.now();
    this.db
      .prepare("UPDATE running_tasks SET ended_at = started_at WHERE status = 'aborted' AND ended_at IS NULL")
      .run();
    if (rows.length === 0) return [];
    this.db
      .prepare("UPDATE running_tasks SET status = 'aborted', ended_at = ? WHERE status = 'running'")
      .run(now);
    return rows.map((r) => {
      const t = this.mapRunningTask(r);
      t.status = "aborted";
      t.endedAt = now;
      return t;
    });
  }

  // ---- queued tasks (persistent task queue) ----

  private mapQueued(r: Record<string, unknown>): QueuedTask {
    return {
      id: r.id as string,
      botId: (r.bot_id as string | null) ?? "default",
      chatId: r.chat_id as number,
      projectPath: (r.project_path as string | null) ?? null,
      prompt: r.prompt as string,
      displayText: r.display_text as string,
      media: (r.media as string | null) ?? null,
      origin: (r.origin as QueuedTask["origin"]) ?? "interactive",
      cronJobId: (r.cron_job_id as string | null) ?? null,
      createdAt: r.created_at as number,
      waitReason: (r.wait_reason as string | null) ?? null,
    };
  }

  enqueueTask(t: QueuedTask, botId: string = "default"): void {
    this.db
      .prepare(
        `INSERT INTO queued_tasks (id, bot_id, chat_id, project_path, prompt, display_text, media, origin, cron_job_id, created_at, wait_reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(t.id, botId, t.chatId, t.projectPath, t.prompt, t.displayText, t.media, t.origin, t.cronJobId, t.createdAt, t.waitReason ?? null);
  }

  /** FIFO pop the oldest queued task for a chat, or undefined if none. */
  dequeueTask(chatId: number, botId: string = "default"): QueuedTask | undefined {
    const row = this.db
      .prepare("SELECT * FROM queued_tasks WHERE bot_id = ? AND chat_id = ? ORDER BY created_at, rowid LIMIT 1")
      .get(botId, chatId) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    this.db.prepare("DELETE FROM queued_tasks WHERE id = ?").run(row.id);
    return this.mapQueued(row);
  }

  queueLength(chatId: number, botId: string = "default"): number {
    const r = this.db.prepare("SELECT COUNT(*) AS n FROM queued_tasks WHERE bot_id = ? AND chat_id = ?").get(botId, chatId) as { n: number };
    return r.n;
  }

  /** Snapshot of queued tasks for a chat, oldest first (for /queue display). */
  queuedTasks(chatId: number, botId: string = "default"): QueuedTask[] {
    const rows = this.db
      .prepare("SELECT * FROM queued_tasks WHERE bot_id = ? AND chat_id = ? ORDER BY created_at, rowid")
      .all(botId, chatId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapQueued(r));
  }

  /** Drop all queued tasks for a chat; returns how many were removed. */
  dropQueue(chatId: number, botId: string = "default"): number {
    const res = this.db.prepare("DELETE FROM queued_tasks WHERE bot_id = ? AND chat_id = ?").run(botId, chatId);
    return res.changes;
  }

  /** Read one queued row by id (regardless of bot), or undefined. */
  getQueuedTask(id: string): QueuedTask | undefined {
    const row = this.db.prepare("SELECT * FROM queued_tasks WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? this.mapQueued(row) : undefined;
  }

  /** Delete one queued row by id; returns whether a row was removed. Used by the
   *  cross-chat drainer (which may skip blocked rows and start later ones). */
  deleteQueuedTask(id: string): boolean {
    const res = this.db.prepare("DELETE FROM queued_tasks WHERE id = ?").run(id);
    return res.changes > 0;
  }

  /** Record why a queued item is still waiting. Best-effort: a missing row is a
   *  no-op (the item may have been dropped between scan and update). */
  updateQueueWaitReason(id: string, reason: string): void {
    this.db.prepare("UPDATE queued_tasks SET wait_reason = ? WHERE id = ?").run(reason, id);
  }

  /** Clear a stored wait reason (called when an item is about to start). */
  clearQueueWaitReason(id: string): void {
    this.db.prepare("UPDATE queued_tasks SET wait_reason = NULL WHERE id = ?").run(id);
  }

  /** All queued tasks across every chat (for startup recovery reporting).
   *  Pass a botId to narrow to one bot's queue. */
  listAllQueued(botId?: string): QueuedTask[] {
    const rows = (botId
      ? this.db.prepare("SELECT * FROM queued_tasks WHERE bot_id = ? ORDER BY chat_id, created_at, rowid").all(botId)
      : this.db.prepare("SELECT * FROM queued_tasks ORDER BY bot_id, chat_id, created_at, rowid").all()) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapQueued(r));
  }

  /**
   * One bot's whole queue, strict FIFO across all of its chats
   * (ORDER BY created_at, rowid). This is the drainer's scan order: it starts
   * from the oldest item and walks forward, so a runnable item behind a blocked
   * one can start without ever reordering what is scanned.
   */
  listQueuedAll(botId: string): QueuedTask[] {
    const rows = this.db
      .prepare("SELECT * FROM queued_tasks WHERE bot_id = ? ORDER BY created_at, rowid")
      .all(botId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapQueued(r));
  }

  /** Startup drain input: every bot's queue, each ordered strict FIFO
   *  (created_at, rowid) across that bot's chats. */
  listQueuedByBot(): Map<string, QueuedTask[]> {
    const out = new Map<string, QueuedTask[]>();
    const rows = this.db
      .prepare("SELECT * FROM queued_tasks ORDER BY created_at, rowid")
      .all() as Array<Record<string, unknown>>;
    for (const r of rows) {
      const t = this.mapQueued(r);
      const key = t.botId ?? "default";
      const list = out.get(key) ?? [];
      list.push(t);
      out.set(key, list);
    }
    return out;
  }

  // ---- next-action buttons ----

  /** Next-step buttons older than this are pruned on write (bounds table
   *  growth; the buttons themselves never expire on a timer). 14 days. */
  static readonly NEXT_ACTION_PRUNE_AGE_MS = 14 * 24 * 60 * 60 * 1000;

  /** Persist a next-step suggestion button and return its id (for the `next:<id>`
   *  callback_data). uuid ids stay unique across restarts. Stale buttons for this
   *  chat are pruned on write so the table can't grow without bound. */
  saveNextAction(chatId: number, label: string, prompt: string): string {
    const id = randomUUID();
    const now = Date.now();
    this.db
      .prepare(
        "INSERT INTO next_actions (id, chat_id, label, prompt, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(id, chatId, label, prompt, now);
    this.db
      .prepare("DELETE FROM next_actions WHERE chat_id = ? AND created_at < ?")
      .run(chatId, now - Store.NEXT_ACTION_PRUNE_AGE_MS);
    return id;
  }

  /** Look up a next-step button (non-destructive — it stays tappable after).
   *  Returns undefined when the id is unknown or belongs to a different chat, so
   *  a tapped button from a stale or other-chat run reports gracefully instead of
   *  firing a wrong prompt. */
  getNextAction(chatId: number, id: string): { label: string; prompt: string } | undefined {
    const r = this.db
      .prepare("SELECT chat_id, label, prompt FROM next_actions WHERE id = ?")
      .get(id) as { chat_id: number; label: string; prompt: string } | undefined;
    if (!r || r.chat_id !== chatId) return undefined;
    return { label: r.label, prompt: r.prompt };
  }

  /** Drop all next-step buttons for a chat; returns how many were removed. */
  dropNextActions(chatId: number): number {
    const res = this.db.prepare("DELETE FROM next_actions WHERE chat_id = ?").run(chatId);
    return res.changes;
  }

  // ---- trace events (detailed execution trace for audit) ----

  /** Maximum number of trace events to store per audit log. */
  static readonly MAX_TRACE_EVENTS = 500;

  /** Insert a batch of trace events for an audit log. Each event carries its
   *  own createdAt (captured when the event actually happened during the run);
   *  events without one fall back to the batch-insert time. */
  insertTraceEvents(auditId: string, events: Array<{ eventType: string; eventData: string; createdAt?: number }>): void {
    if (!events.length) return;
    const now = Date.now();
    const insert = this.db.prepare(
      "INSERT INTO trace_events (audit_id, event_type, event_data, created_at) VALUES (?, ?, ?, ?)"
    );
    const tx = this.db.transaction(() => {
      for (const ev of events) {
        insert.run(auditId, ev.eventType, ev.eventData, ev.createdAt ?? now);
      }
    });
    tx();
  }

  /** Retrieve all trace events for an audit log, ordered chronologically. */
  getTraceEvents(auditId: string): Array<{ id: number; eventType: string; eventData: string; createdAt: number }> {
    const rows = this.db
      .prepare("SELECT id, event_type, event_data, created_at FROM trace_events WHERE audit_id = ? ORDER BY created_at, id")
      .all(auditId) as Array<{ id: number; event_type: string; event_data: string; created_at: number }>;
    return rows.map((r) => ({
      id: r.id,
      eventType: r.event_type,
      eventData: r.event_data,
      createdAt: r.created_at,
    }));
  }

  // ---- audit log ----

  insertAudit(log: AuditLog, botId: string = "default"): void {
    this.db
      .prepare(
        `INSERT INTO audit_logs
           (id, bot_id, chat_id, session_id, prompt, tools, status, cost_usd, duration_ms, input_tokens, output_tokens, context_usage_pct, engine, model, started_at, ended_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        log.id,
        botId,
        log.chatId,
        log.sessionId,
        log.prompt,
        log.tools,
        log.status,
        log.costUsd,
        log.durationMs,
        log.inputTokens,
        log.outputTokens,
        log.contextUsagePct,
        log.engine ?? null,
        log.model ?? null,
        log.startedAt,
        log.endedAt,
      );
  }

  /** Total spend (USD) for a chat since `sinceTs` (e.g. start of day). */
  sumCostSince(chatId: number, sinceTs: number, botId: string = "default"): number {
    const r = this.db
      .prepare(
        "SELECT COALESCE(SUM(cost_usd), 0) AS s FROM audit_logs WHERE bot_id = ? AND chat_id = ? AND started_at >= ? AND cost_usd IS NOT NULL",
      )
      .get(botId, chatId, sinceTs) as { s: number };
    return r.s;
  }

  /** Total tokens (input + output) for a chat since `sinceTs`. */
  sumTokensSince(chatId: number, sinceTs: number, botId: string = "default"): number {
    const r = this.db
      .prepare(
        "SELECT COALESCE(SUM(input_tokens + output_tokens), 0) AS s FROM audit_logs WHERE bot_id = ? AND chat_id = ? AND started_at >= ? AND input_tokens IS NOT NULL",
      )
      .get(botId, chatId, sinceTs) as { s: number };
    return r.s;
  }

  /** Map a raw audit_logs row to an {@link AuditLog}. Shared by all audit readers. */
  private mapAudit(r: Record<string, unknown>): AuditLog {
    return {
      id: r.id as string,
      botId: (r.bot_id as string | null) ?? "default",
      chatId: r.chat_id as number,
      sessionId: (r.session_id as string | null) ?? null,
      prompt: r.prompt as string,
      tools: (r.tools as string) ?? "[]",
      status: r.status as AuditLog["status"],
      costUsd: (r.cost_usd as number | null) ?? null,
      durationMs: (r.duration_ms as number | null) ?? null,
      inputTokens: (r.input_tokens as number | null) ?? null,
      outputTokens: (r.output_tokens as number | null) ?? null,
      contextUsagePct: (r.context_usage_pct as number | null) ?? null,
      engine: (r.engine as string | null) ?? null,
      model: (r.model as string | null) ?? null,
      startedAt: r.started_at as number,
      endedAt: (r.ended_at as number | null) ?? null,
    };
  }

  listAudit(chatId: number, limit = 20, botId: string = "default"): AuditLog[] {
    const rows = this.db
      .prepare("SELECT * FROM audit_logs WHERE bot_id = ? AND chat_id = ? ORDER BY started_at DESC LIMIT ?")
      .all(botId, chatId, limit) as Record<string, unknown>[];
    return rows.map((r) => this.mapAudit(r));
  }

  /** This chat's conversations, one row per session id, most recently active
   *  first (Mini App conversation timeline). Sessions with a NULL/empty id are
   *  not conversations — count them with {@link countAuditWithoutSession}. */
  listConversationSessions(chatId: number, botId: string = "default", limit = 20): Array<{
    sessionId: string; tasks: number; firstAt: number; lastAt: number; lastPrompt: string;
  }> {
    const rows = this.db
      .prepare(
        `SELECT
           a.session_id AS sessionId,
           COUNT(*) AS tasks,
           MIN(a.started_at) AS firstAt,
           MAX(a.started_at) AS lastAt,
           (SELECT t2.prompt FROM audit_logs t2
             WHERE t2.bot_id = a.bot_id AND t2.chat_id = a.chat_id AND t2.session_id = a.session_id
             ORDER BY t2.started_at DESC, t2.id DESC LIMIT 1) AS lastPrompt
         FROM audit_logs a
         WHERE a.bot_id = ? AND a.chat_id = ? AND a.session_id IS NOT NULL AND a.session_id <> ''
         GROUP BY a.session_id
         ORDER BY lastAt DESC
         LIMIT ?`,
      )
      .all(botId, chatId, limit) as Array<{ sessionId: string; tasks: number; firstAt: number; lastAt: number; lastPrompt: string | null }>;
    return rows.map((r) => ({
      sessionId: r.sessionId,
      tasks: Number(r.tasks || 0),
      firstAt: Number(r.firstAt || 0),
      lastAt: Number(r.lastAt || 0),
      lastPrompt: r.lastPrompt ?? "",
    }));
  }

  /** Number of this chat's audit rows that carry no session id. */
  countAuditWithoutSession(chatId: number, botId: string = "default"): number {
    const r = this.db
      .prepare("SELECT COUNT(*) AS c FROM audit_logs WHERE bot_id = ? AND chat_id = ? AND (session_id IS NULL OR session_id = '')")
      .get(botId, chatId) as { c: number };
    return r.c || 0;
  }

  /** The turns of one of this chat's sessions, oldest first. With more than
   *  `limit` turns the newest ones are returned (still oldest first). */
  listAuditBySession(chatId: number, sessionId: string, limit = 50, botId: string = "default"): AuditLog[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT a.* FROM audit_logs a
           WHERE a.bot_id = ? AND a.chat_id = ? AND a.session_id = ?
           ORDER BY a.started_at DESC, a.id DESC
           LIMIT ?
         ) ORDER BY started_at ASC, id ASC`,
      )
      .all(botId, chatId, sessionId, limit) as Record<string, unknown>[];
    return rows.map((r) => this.mapAudit(r));
  }

  // ---- approval rules (long-term "always allow") ----

  isAlwaysAllowed(chatId: number, toolName: string): boolean {
    return !!this.db
      .prepare("SELECT 1 FROM approval_rules WHERE chat_id = ? AND tool_name = ?")
      .get(chatId, toolName);
  }

  addAlwaysAllow(chatId: number, toolName: string): void {
    this.db
      .prepare("INSERT OR IGNORE INTO approval_rules (chat_id, tool_name, created_at) VALUES (?, ?, ?)")
      .run(chatId, toolName, Date.now());
  }

  listAlwaysAllow(chatId: number): string[] {
    const rows = this.db
      .prepare("SELECT tool_name FROM approval_rules WHERE chat_id = ? ORDER BY created_at")
      .all(chatId) as { tool_name: string }[];
    return rows.map((r) => r.tool_name);
  }

  /** Remove one rule (toolName set) or all rules for the chat (toolName omitted).
   *  Returns the number of rows deleted. */
  clearAlwaysAllow(chatId: number, toolName?: string): number {
    const res = toolName
      ? this.db.prepare("DELETE FROM approval_rules WHERE chat_id = ? AND tool_name = ?").run(chatId, toolName)
      : this.db.prepare("DELETE FROM approval_rules WHERE chat_id = ?").run(chatId);
    return res.changes;
  }

  // ---- Admin Queries ----

  listAllBindings(botId?: string): Binding[] {
    const rows = (botId
      ? this.db
          .prepare("SELECT bot_id, chat_id, project_path, session_id, approval_mode, model, engine, created_at, updated_at FROM bindings WHERE bot_id = ? ORDER BY updated_at DESC")
          .all(botId)
      : this.db
          .prepare("SELECT bot_id, chat_id, project_path, session_id, approval_mode, model, engine, created_at, updated_at FROM bindings ORDER BY updated_at DESC")
          .all()) as Array<{ bot_id: string; chat_id: number; project_path: string; session_id: string | null; approval_mode: string | null; model: string | null; engine: string | null; created_at: number; updated_at: number }>;
    return rows.map((r) => ({
      botId: r.bot_id,
      chatId: r.chat_id,
      projectPath: r.project_path,
      sessionId: r.session_id,
      approvalMode: (r.approval_mode as ApprovalMode | null) ?? null,
      model: r.model ?? null,
      engine: (r.engine as EngineBackend | null) ?? null,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  listAllAuditLogs(limit = 50, offset = 0, botId?: string): { logs: AuditLog[]; total: number } {
    // Optional bot filter: undefined = every bot (the pre-multi-bot behaviour).
    const where = botId ? " WHERE bot_id = ?" : "";
    const countParams = botId ? [botId] : [];
    const pageParams = botId ? [botId, limit, offset] : [limit, offset];
    const countRow = this.db.prepare(`SELECT COUNT(*) AS c FROM audit_logs${where}`).get(...countParams) as { c: number };
    const rows = this.db
      .prepare(`SELECT * FROM audit_logs${where} ORDER BY started_at DESC LIMIT ? OFFSET ?`)
      .all(...pageParams) as Record<string, unknown>[];
    const logs = rows.map((r) => this.mapAudit(r));
    return { logs, total: countRow.c };
  }

  listAllApprovalRules(): Array<{ chatId: number; toolName: string; createdAt: number }> {
    const rows = this.db
      .prepare("SELECT chat_id, tool_name, created_at FROM approval_rules ORDER BY created_at DESC")
      .all() as Array<{ chat_id: number; tool_name: string; created_at: number }>;
    return rows.map((r) => ({
      chatId: r.chat_id,
      toolName: r.tool_name,
      createdAt: r.created_at,
    }));
  }

  /** Usage broken down by one audit dimension (engine or model). Rows with a
   *  NULL dimension (pre-multi-engine history) roll into `fallbackLabel`. */
  private getAuditBreakdown(column: "engine" | "model", fallbackLabel: string, sinceTs: number, limit = 8, botId?: string): Array<{ key: string; tasks: number; costUsd: number; tokens: number }> {
    const botFilter = botId ? " AND bot_id = ?" : "";
    const params = botId ? [sinceTs, botId, limit] : [sinceTs, limit];
    const rows = this.db
      .prepare(
        `SELECT
           ${column} AS rawKey,
           COUNT(*) AS tasks,
           COALESCE(SUM(cost_usd), 0) AS costUsd,
           COALESCE(SUM(input_tokens + output_tokens), 0) AS tokens
         FROM audit_logs
         WHERE started_at >= ?${botFilter}
         GROUP BY ${column}
         ORDER BY tasks DESC
         LIMIT ?`,
      )
      .all(...params) as Array<Record<string, unknown>>;
    // Map NULL (pre-multi-engine history) to the fallback label AFTER grouping
    // and merge it with any real rows that share the fallback value.
    const merged = new Map<string, { key: string; tasks: number; costUsd: number; tokens: number }>();
    for (const r of rows) {
      const key = (r.rawKey as string | null) ?? fallbackLabel;
      const cur = merged.get(key);
      if (cur) {
        cur.tasks += Number(r.tasks || 0);
        cur.costUsd += Number(r.costUsd || 0);
        cur.tokens += Number(r.tokens || 0);
      } else {
        merged.set(key, { key, tasks: Number(r.tasks || 0), costUsd: Number(r.costUsd || 0), tokens: Number(r.tokens || 0) });
      }
    }
    return [...merged.values()].sort((a, b) => b.tasks - a.tasks);
    return rows.map((r) => ({
      key: String(r.key),
      tasks: Number(r.tasks || 0),
      costUsd: Number(r.costUsd || 0),
      tokens: Number(r.tokens || 0),
    }));
  }

  getAuditStats(sinceTs = 0, botId?: string): {
    totalTasks: number;
    doneTasks: number;
    errorTasks: number;
    abortedTasks: number;
    totalCostUsd: number;
    totalTokens: number;
    byEngine: Array<{ key: string; tasks: number; costUsd: number; tokens: number }>;
    byModel: Array<{ key: string; tasks: number; costUsd: number; tokens: number }>;
  } {
    const botFilter = botId ? " AND bot_id = ?" : "";
    const params = botId ? [sinceTs, botId] : [sinceTs];
    const row = this.db
      .prepare(
        `SELECT
           COUNT(*) AS totalTasks,
           SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS doneTasks,
           SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS errorTasks,
           SUM(CASE WHEN status = 'aborted' THEN 1 ELSE 0 END) AS abortedTasks,
           COALESCE(SUM(cost_usd), 0) AS totalCostUsd,
           COALESCE(SUM(input_tokens + output_tokens), 0) AS totalTokens
         FROM audit_logs
         WHERE started_at >= ?${botFilter}`,
      )
      .get(...params) as Record<string, number>;
    return {
      totalTasks: row.totalTasks || 0,
      doneTasks: row.doneTasks || 0,
      errorTasks: row.errorTasks || 0,
      abortedTasks: row.abortedTasks || 0,
      totalCostUsd: row.totalCostUsd || 0,
      totalTokens: row.totalTokens || 0,
      byEngine: this.getAuditBreakdown("engine", "claude", sinceTs, 8, botId),
      byModel: this.getAuditBreakdown("model", "default", sinceTs, 8, botId),
    };
  }

  getAuditLogById(id: string): AuditLog | undefined {
    const r = this.db.prepare("SELECT * FROM audit_logs WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    if (!r) return undefined;
    return this.mapAudit(r);
  }

  getDailyAnalytics(days = 7, botId?: string): Array<{
    date: string;
    totalTasks: number;
    doneTasks: number;
    errorTasks: number;
    abortedTasks: number;
    totalCostUsd: number;
    totalTokens: number;
  }> {
    const sinceTs = Date.now() - days * 24 * 60 * 60 * 1000;
    const botFilter = botId ? " AND bot_id = ?" : "";
    const params = botId ? [sinceTs, botId] : [sinceTs];
    const rows = this.db
      .prepare(
        `SELECT
           strftime('%Y-%m-%d', started_at / 1000, 'unixepoch', 'localtime') AS date,
           COUNT(*) AS totalTasks,
           SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS doneTasks,
           SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS errorTasks,
           SUM(CASE WHEN status = 'aborted' THEN 1 ELSE 0 END) AS abortedTasks,
           COALESCE(SUM(cost_usd), 0) AS totalCostUsd,
           COALESCE(SUM(input_tokens + output_tokens), 0) AS totalTokens
         FROM audit_logs
         WHERE started_at >= ?${botFilter}
         GROUP BY date
         ORDER BY date ASC`,
      )
      .all(...params) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      date: (r.date as string) || "Unknown",
      totalTasks: Number(r.totalTasks || 0),
      doneTasks: Number(r.doneTasks || 0),
      errorTasks: Number(r.errorTasks || 0),
      abortedTasks: Number(r.abortedTasks || 0),
      totalCostUsd: Number(r.totalCostUsd || 0),
      totalTokens: Number(r.totalTokens || 0),
    }));
  }

  getToolUsageDistribution(botId?: string): Array<{ tool: string; count: number }> {
    const where = "tools IS NOT NULL AND tools != '' AND tools != '[]'" + (botId ? " AND bot_id = ?" : "");
    const params = botId ? [botId] : [];
    const rows = this.db
      .prepare(`SELECT tools FROM audit_logs WHERE ${where}`)
      .all(...params) as Array<{ tools: string }>;

    const counts = new Map<string, number>();
    for (const r of rows) {
      try {
        const parsed = JSON.parse(r.tools);
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            const toolName = typeof item === "string" ? item : ((item as any).name || (item as any).tool || String(item));
            counts.set(toolName, (counts.get(toolName) || 0) + 1);
          }
        }
      } catch {}
    }

    return [...counts.entries()]
      .map(([tool, count]) => ({ tool, count }))
      .sort((a, b) => b.count - a.count);
  }

  /**
   * Backfill engine/model on audit rows written before multi-engine support
   * (engine IS NULL): they all ran on the then-only engine, so stamp them with
   * the configured default engine and (when set) its configured default model.
   * Idempotent — rows already carrying an engine are left untouched, so this
   * runs safely on every startup and never overwrites real per-run values.
   */
  backfillAuditDefaults(engine: EngineBackend, model?: string): void {
    const pending = this.db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE engine IS NULL").get() as { n: number };
    const pendingTasks = this.db.prepare("SELECT COUNT(*) AS n FROM running_tasks WHERE engine IS NULL").get() as { n: number };
    if (!pending.n && !pendingTasks.n) return;
    const tx = this.db.transaction(() => {
      if (model) {
        this.db.prepare("UPDATE audit_logs SET engine = ?, model = ? WHERE engine IS NULL").run(engine, model);
        this.db.prepare("UPDATE running_tasks SET engine = ?, model = ? WHERE engine IS NULL").run(engine, model);
      } else {
        this.db.prepare("UPDATE audit_logs SET engine = ? WHERE engine IS NULL").run(engine);
        this.db.prepare("UPDATE running_tasks SET engine = ? WHERE engine IS NULL").run(engine);
      }
    });
    tx();
    logger.info({ engine, model: model ?? "(cli default)", auditRows: pending.n, taskRows: pendingTasks.n }, "backfilled default engine/model onto pre-multi-engine rows");
  }
}
