import { mkdirSync, existsSync } from "node:fs";
import { execSync } from "node:child_process";
import { basename, join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Config, EngineBackend } from "../config.js";
import { isPathAllowed, listDevProjects } from "../config.js";
import type { Store } from "../store/db.js";
import type { Registry } from "../registry/registry.js";
import { describeWaitReason, parseWaitReason } from "../registry/concurrency.js";
import { findAgentSession, listAgentModels, listAgentSessions, listAllAgentSessions } from "../driver/index.js";
import { readClaudeTranscript, type TranscriptTurn } from "../claude/transcript.js";
import { readDshTranscript } from "../dsh/transcript.js";
import { probeDshExecutable } from "../dsh/driver.js";
import cron from "node-cron";
import type { Api } from "grammy";
import type { CronManager } from "../scheduler/cron.js";
import { getVersion } from "../version.js";
import { submitInteractive } from "../bot/runs.js";
import { approvalManager } from "../bot/approval.js";
import { dialogManager, type DialogResolvePayload } from "../bot/dialog.js";
import { logger } from "../util/logger.js";
import { authenticateMiniApp, MINIAPP_INIT_DATA_HEADER, type MiniAppAuthOk } from "./auth.js";

/**
 * `/miniapp/api/*` — the JSON surface behind the Telegram Mini App
 * (`src/admin/web/app.html`). It sits on the same AdminServer port as
 * `/admin/api/*` but authenticates with Telegram initData instead of the admin
 * API key, and every read/write is scoped to `(botId, chatId)` taken from the
 * verified initData — a Mini App user can only ever touch their own chat.
 */

export interface MiniAppDeps {
  config: Config;
  store: Store;
  registry: Registry;
  /** Every registry in this process, to resolve a bot other than `registry`. */
  registries?: Registry[];
  /** Process start time, for `state.server.uptimeSeconds`. */
  startTime?: number;
  /** This bot's Telegram api, for `POST /prompt` and to update the Telegram
   *  side of an approval / dialog decided from the Mini App. */
  apiFor?: (botId: string) => Api | undefined;
  /** The cron manager of a bot, to add / toggle / remove scheduled jobs. */
  cronFor?: (botId: string) => CronManager | undefined;
  /** Reads the local session transcript for `GET /summary`, for the chat's engine; defaults
   *  to the Claude Code reader, or the dsh one when the chat is bound to dsh. Tests inject a
   *  stub so they never depend on a real `~/.claude` or `~/.dsh`. */
  readTranscript?: typeof readClaudeTranscript;
}

export interface MiniAppRouter {
  /** Returns true when the request was handled (a response was written). */
  handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean>;
}

const API_PREFIX = "/miniapp/api/";
const MAX_BODY_SIZE = 1 * 1024 * 1024; // 1MB
const SESSIONS_LIMIT = 20;
const RECENT_LIMIT = 20;
/** Longest prompt accepted by `POST /prompt`. */
const MAX_PROMPT_CHARS = 8000;
const CONVERSATION_PROMPT_CHARS = 80;
const DEFAULT_SUMMARY_TURNS = 8;
const MAX_SUMMARY_TURNS = 20;
/** Longest text reply kept per turn in `GET /summary`. */
const SUMMARY_REPLY_CHARS = 50_000;
const DEFAULT_USAGE_DAYS = 7;
const MAX_USAGE_DAYS = 90;
const ENGINES: readonly EngineBackend[] = ["claude", "opencode", "agy", "dsh"];

export class MiniAppHttpError extends Error {
  constructor(
    public statusCode: number,
    message: string,
    public code?: string,
  ) {
    super(message);
    this.name = "MiniAppHttpError";
  }
}

type Ctx = { auth: MiniAppAuthOk; scoped: Store; registry: Registry; chatId: number; config: Config; now: number; startTime: number };

function json(res: ServerResponse, status: number, data: unknown): void {
  if (res.headersSent) return;
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(data));
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const contentType = req.headers["content-type"] || "";
    if (!contentType.includes("application/json")) {
      reject(new MiniAppHttpError(415, "Content-Type must be application/json"));
      return;
    }
    let bytesRead = 0;
    let aborted = false;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      if (aborted) return;
      bytesRead += chunk.length;
      if (bytesRead > MAX_BODY_SIZE) {
        aborted = true;
        req.pause();
        reject(new MiniAppHttpError(413, "Payload Too Large: limit is 1MB"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (aborted) return;
      const body = Buffer.concat(chunks).toString("utf8");
      if (body.trim() === "") return resolve({});
      try {
        const parsed: unknown = JSON.parse(body);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(new MiniAppHttpError(400, "JSON body must be an object"));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new MiniAppHttpError(400, "Invalid JSON body"));
      }
    });
    req.on("error", (err) => {
      if (!aborted) reject(err);
    });
  });
}

/** The engine-specific config default a chat falls back to without a model
 *  pick — same rule as the /models command and runTurn. */
function engineDefaultModel(config: Config, engine: EngineBackend): string | undefined {
  if (engine === "opencode") return config.opencode?.model;
  if (engine === "agy") return config.agy?.model;
  if (engine === "dsh") return config.dsh?.model;
  return config.claude.model;
}

function shortId(id: string | null | undefined, n = 8): string | null {
  return id ? id.slice(0, n) : null;
}

/** A query-string integer, bounded to `lo..hi`; `fallback` when absent or not a number. */
function clampInt(raw: string | null, fallback: number, lo: number, hi: number): number {
  const n = Number(raw);
  if (raw === null || raw.trim() === "" || !Number.isFinite(n)) return fallback;
  return Math.min(hi, Math.max(lo, Math.trunc(n)));
}

/**
 * The agent's text reply of one turn: the `content` of its `text` trace events, joined by a blank line.
 * Tool calls, tool results and thinking are left out; unparsable events are skipped. The reply is cut
 * to `maxChars` (plus "…") — `truncated` tells whether that happened.
 */
function textReplyOf(events: readonly { eventType: string; eventData: string }[], maxChars: number): { reply: string; truncated: boolean } {
  const parts: string[] = [];
  for (const ev of events) {
    if (ev.eventType !== "text") continue;
    try {
      const content: unknown = (JSON.parse(ev.eventData) as { content?: unknown } | null)?.content;
      if (typeof content === "string") {
        const text = content.trim();
        if (text) parts.push(text);
      }
    } catch { /* a damaged event is not worth failing the whole summary */ }
  }
  const reply = parts.join("\n\n");
  return reply.length > maxChars
    ? { reply: reply.slice(0, maxChars) + "…", truncated: true }
    : { reply, truncated: false };
}

/** A prompt as the audit log and the engine transcript would spell it: same text, any whitespace. */
function normalizePrompt(prompt: string | null | undefined): string {
  return (prompt ?? "").replace(/\s+/g, " ").trim();
}

interface AuditMeta {
  id: string;
  prompt: string;
  status: string;
  engine: string | null;
  model: string | null;
}

/**
 * Finds the audit row behind a transcript turn, so the turn can show how the Bot's task for it
 * ended and on which engine and model.
 *
 * The two prompts are not equal: the Bot appends its own instructions to the prompt it sends,
 * so the transcript's text is the audit prompt plus a tail. One prompt starting with the other
 * is a match; each audit row is used at most once. Turns started outside the Bot (a local
 * Claude Code session) match nothing.
 */
function auditMetaFor(prompt: string, audit: AuditMeta[], used: boolean[]): Omit<AuditMeta, "prompt"> | null {
  const needle = normalizePrompt(prompt);
  if (!needle) return null;
  for (let i = 0; i < audit.length; i++) {
    if (used[i]) continue;
    const haystack = normalizePrompt(audit[i]!.prompt);
    if (!haystack) continue;
    if (needle.startsWith(haystack) || haystack.startsWith(needle)) {
      used[i] = true;
      const a = audit[i]!;
      return { id: a.id, status: a.status, engine: a.engine, model: a.model };
    }
  }
  return null;
}

/** The tool names behind an audit row's JSON `tools` column; `[]` when unparsable. */
function parseTools(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((item) =>
      typeof item === "string" ? item : String((item as { name?: string; tool?: string } | null)?.name || (item as { tool?: string })?.tool || item),
    );
  } catch {
    return [];
  }
}

/** Local midnight — the start of "today" for the stats card. */
export function startOfDayMs(now = Date.now()): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function cleanProjectName(raw: string): string {
  return String(raw ?? "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^a-zA-Z0-9_-]/g, "");
}

function buildState(ctx: Ctx): Record<string, unknown> {
  const { auth, scoped, registry, chatId, config, now } = ctx;
  const binding = scoped.getBinding(chatId);
  const engineSelected = binding?.engine ?? null;
  const engineEffective = engineSelected ?? config.backend;
  const engineDefault = engineDefaultModel(config, engineEffective) ?? null;
  const runs = registry.activeRuns().filter((r) => r.chatId === chatId);
  // With several parallel tasks per chat, surface the most recently started.
  const run = runs.length ? runs.reduce((a, b) => (b.startedAt > a.startedAt ? b : a)) : null;
  const queueLength = registry.queuedItems(chatId).length;
  const stats = scoped.getAuditStats(startOfDayMs(now), auth.botId);
  const contextPct = registry.getContextUsage(chatId);
  return {
    botId: auth.botId,
    chatId,
    project: binding
      ? { bound: true, path: binding.projectPath, name: basename(binding.projectPath) }
      : null,
    engine: { selected: engineSelected, effective: engineEffective, default: config.backend },
    model: { selected: binding?.model ?? null, effective: binding?.model ?? engineDefault, default: engineDefault },
    sessionId: binding?.sessionId ?? null,
    auto: registry.isAuto(chatId),
    approvalMode: binding?.approvalMode ?? ctx.config.claude.approval?.mode ?? "auto",
    contextUsagePct: contextPct === undefined ? null : contextPct,
    running: run
      ? {
          taskId: run.taskId,
          startedAt: run.startedAt,
          displayText: run.displayText,
          narration: registry.liveNarration(run.taskId),
          queueLength,
        }
      : null,
    queuedCount: queueLength,
    pendingApprovals: approvalManager.listPending(chatId).length,
    pendingDialogs: dialogManager.listPending(chatId).length,
    today: {
      tasks: stats.totalTasks,
      costUsd: stats.totalCostUsd,
      tokens: stats.totalTokens,
      windowStart: startOfDayMs(now),
    },
    server: {
      version: getVersion(),
      uptimeSeconds: Math.max(0, Math.floor((now - ctx.startTime) / 1000)),
    },
  };
}

export function createMiniAppRouter(deps: MiniAppDeps): MiniAppRouter {
  const startedAt = deps.startTime ?? Date.now();

  const registryFor = (botId: string): Registry =>
    deps.registry.botId === botId
      ? deps.registry
      : (deps.registries?.find((r) => r.botId === botId) ?? deps.registry);

  const authenticate = (req: IncomingMessage): MiniAppAuthOk => {
    const header = req.headers[MINIAPP_INIT_DATA_HEADER];
    const initData = Array.isArray(header) ? header[0] ?? "" : header ?? "";
    const bots = deps.config.telegramBots.filter((b) => b.token);
    const result = authenticateMiniApp(initData, bots);
    if (!result.ok) {
      throw new MiniAppHttpError(
        result.status,
        result.code === "expired"
          ? "Unauthorized: initData has expired, reopen the Mini App"
          : result.code === "unauthorized"
            ? "Forbidden: this Telegram user is not allowed on this bot"
            : "Unauthorized: invalid Telegram initData",
        result.code,
      );
    }
    return result;
  };

  const requireBinding = (ctx: Ctx) => {
    const binding = ctx.scoped.getBinding(ctx.chatId);
    if (!binding) throw new MiniAppHttpError(400, "no project bound — pick or bind a project first");
    return binding;
  };

  const guard = async (req: IncomingMessage, res: ServerResponse, url: URL, fn: (ctx: Ctx, body: Record<string, unknown>) => Promise<void> | void) => {
    try {
      const auth = authenticate(req);
      const registry = registryFor(auth.botId);
      const ctx: Ctx = {
        auth,
        registry,
        scoped: deps.store.forBot(auth.botId),
        chatId: auth.chatId,
        config: deps.config,
        now: Date.now(),
        startTime: startedAt,
      };
      await fn(ctx, req.method === "POST" ? await readJsonBody(req) : {});
    } catch (err) {
      if (err instanceof MiniAppHttpError) {
        json(res, err.statusCode, err.code ? { error: err.message, code: err.code } : { error: err.message });
        return;
      }
      logger.error({ err: String(err) }, "miniapp API handler error");
      json(res, 500, { error: "Internal Server Error" });
    }
  };

  const state = (res: ServerResponse, ctx: Ctx) => json(res, 200, { state: buildState(ctx) });
  const apiFor = (ctx: Ctx) => deps.apiFor?.(ctx.auth.botId);

  const notFound = (res: ServerResponse) => json(res, 404, { error: "Not Found" });

  /** The cron manager serving the caller's bot (undefined when none does),
   *  after checking that job `id` belongs to the caller's own chat and bot. */
  const ownCronManager = (ctx: Ctx, id: string): CronManager | undefined => {
    const own = ctx.scoped.listCron(ctx.chatId).some((j) => j.id === id);
    if (!own) throw new MiniAppHttpError(404, "cron job not found");
    return deps.cronFor?.(ctx.auth.botId);
  };

  return {
    async handle(req, res, url) {
      const pathname = url.pathname;
      if (!pathname.startsWith(API_PREFIX)) return false;
      const route = pathname.slice(API_PREFIX.length);

      // ── GET endpoints ────────────────────────────────────────────────
      if (req.method === "GET") {
        switch (route) {
          case "state":
            await guard(req, res, url, (_ctx) => state(res, _ctx));
            return true;
          case "models": {
            await guard(req, res, url, async (ctx) => {
              const b = ctx.scoped.getBinding(ctx.chatId);
              const raw = url.searchParams.get("engine");
              const engine = raw ? raw.toLowerCase() : b?.engine ?? ctx.config.backend;
              if (!ENGINES.includes(engine as EngineBackend)) {
                throw new MiniAppHttpError(400, `unknown engine: ${raw}`);
              }
              const listed = await listAgentModels(ctx.config, engine as EngineBackend);
              json(res, 200, {
                engine,
                models: listed.models,
                defaultModel: listed.defaultModel ?? null,
                note: listed.note,
                source: listed.source ?? null,
              });
            });
            return true;
          }
          case "projects":
            await guard(req, res, url, (ctx) => {
              const current = ctx.scoped.getBinding(ctx.chatId)?.projectPath ?? null;
              json(res, 200, {
                projects: listDevProjects(ctx.config).map((p) => ({ name: p.name, path: p.path, current: p.path === current })),
                devRoots: ctx.config.devRoots,
                current,
              });
            });
            return true;
          case "sessions":
            await guard(req, res, url, async (ctx) => {
              const scope = url.searchParams.get("scope") === "all" ? "all" : "project";
              const b = scope === "project" ? requireBinding(ctx) : ctx.scoped.getBinding(ctx.chatId);
              const engine = b?.engine ?? ctx.config.backend;
              const sessions =
                scope === "all"
                  ? await listAllAgentSessions(engine, SESSIONS_LIMIT)
                  : await listAgentSessions(b!.projectPath, engine, SESSIONS_LIMIT);
              const current = b?.sessionId ?? null;
              json(res, 200, {
                engine,
                scope,
                sessions: sessions.map((s) => ({
                  sessionId: s.sessionId,
                  summary: s.summary,
                  lastModified: s.lastModified,
                  current: s.sessionId === current,
                })),
              });
            });
            return true;
          case "approvals":
            await guard(req, res, url, (ctx) => {
              json(res, 200, { pending: approvalManager.listPending(ctx.chatId) });
            });
            return true;
          case "dialogs":
            await guard(req, res, url, (ctx) => {
              json(res, 200, { pending: dialogManager.listPending(ctx.chatId) });
            });
            return true;
          case "tasks":
            await guard(req, res, url, (ctx) => {
              const { registry, scoped, chatId } = ctx;
              const projectPath = scoped.getBinding(chatId)?.projectPath;
              json(res, 200, {
                active: registry
                  .activeRuns()
                  .filter((r) => r.chatId === chatId)
                  .map((r) => ({
                    taskId: r.taskId,
                    startedAt: r.startedAt,
                    sessionId: r.sessionId ?? null,
                    engine: r.engine ?? null,
                    model: r.model ?? null,
                    displayText: r.displayText,
                    narration: registry.liveNarration(r.taskId),
                    queueLength: registry.queuedItems(chatId).length,
                  })),
                queued: registry.queuedItems(chatId).map((it) => {
                  const reason = parseWaitReason(it.waitReason);
                  return {
                    displayText: it.displayText,
                    projectPath: it.projectPath ?? null,
                    waitReason: reason
                      ? describeWaitReason(reason, { limit: registry.maxParallelTasks, projectPath: it.projectPath ?? undefined })
                      : null,
                  };
                }),
                recent: scoped
                  .listTasksByProject(chatId, projectPath)
                  .slice(0, RECENT_LIMIT)
                  .map((t) => ({
                    id: t.id,
                    prompt: t.prompt,
                    status: t.status,
                    engine: t.engine ?? null,
                    model: t.model ?? null,
                    startedAt: t.startedAt,
                    endedAt: t.endedAt ?? null,
                  })),
              });
            });
            return true;
          case "tasks/live-trace":
            await guard(req, res, url, (ctx) => {
              const id = url.searchParams.get("id");
              // Only this chat's own task: the trace holds the prompt and tool output.
              const own = id && ctx.registry.activeRuns().some((r) => r.taskId === id && r.chatId === ctx.chatId);
              const trace = own ? ctx.registry.getLiveTrace(id!) : null;
              if (!trace) {
                json(res, 404, { error: "no live trace for this task (it may have finished or belong to another chat)" });
                return;
              }
              json(res, 200, trace);
            });
            return true;
          case "tasks/trace":
            await guard(req, res, url, (ctx) => {
              const id = url.searchParams.get("id");
              if (!id) throw new MiniAppHttpError(400, "missing id");
              const audit = deps.store.getAuditLogById(id);
              if (!audit || audit.chatId !== ctx.chatId || (audit.botId ?? "default") !== ctx.auth.botId) {
                json(res, 404, { error: "task not found" });
                return;
              }
              json(res, 200, { trace: ctx.scoped.getTraceEvents(id) });
            });
            return true;
          case "conversations":
            await guard(req, res, url, (ctx) => {
              // Scoped to (botId, chatId) only — it also works with no project bound.
              const { chatId, auth } = ctx;
              const current = ctx.scoped.getBinding(chatId)?.sessionId ?? null;
              json(res, 200, {
                conversations: deps.store.listConversationSessions(chatId, auth.botId).map((c) => ({
                  sessionId: c.sessionId,
                  tasks: c.tasks,
                  firstAt: c.firstAt,
                  lastAt: c.lastAt,
                  lastPrompt: c.lastPrompt.length > CONVERSATION_PROMPT_CHARS ? c.lastPrompt.slice(0, CONVERSATION_PROMPT_CHARS) + "…" : c.lastPrompt,
                  current: c.sessionId === current,
                })),
                noSessionTasks: deps.store.countAuditWithoutSession(chatId, auth.botId),
              });
            });
            return true;
          case "conversation": {
            await guard(req, res, url, (ctx) => {
              const sessionId = (url.searchParams.get("sessionId") ?? "").trim();
              if (!sessionId) throw new MiniAppHttpError(400, "missing sessionId");
              const limit = clampInt(url.searchParams.get("limit"), 50, 1, 200);
              const turns = deps.store.listAuditBySession(ctx.chatId, sessionId, limit, ctx.auth.botId).map((a) => ({
                id: a.id,
                prompt: a.prompt,
                status: a.status,
                engine: a.engine ?? null,
                model: a.model ?? null,
                costUsd: a.costUsd,
                durationMs: a.durationMs,
                inputTokens: a.inputTokens,
                outputTokens: a.outputTokens,
                contextUsagePct: a.contextUsagePct,
                startedAt: a.startedAt,
                endedAt: a.endedAt,
                tools: parseTools(a.tools),
              }));
              json(res, 200, { sessionId, turns });
            });
            return true;
          }
          case "summary": {
            await guard(req, res, url, (ctx) => {
              const sessionId = (url.searchParams.get("sessionId") ?? "").trim();
              if (!sessionId) throw new MiniAppHttpError(400, "missing sessionId");
              const limit = clampInt(url.searchParams.get("limit"), DEFAULT_SUMMARY_TURNS, 1, MAX_SUMMARY_TURNS);
              // Same scope and oldest-first order as /conversation; only the text reply is kept per turn.
              const auditRows = deps.store.listAuditBySession(ctx.chatId, sessionId, limit, ctx.auth.botId);
              // The engine's own transcript also covers turns the Bot did not start; the audit
              // log alone only knows the Bot's. The transcript wins whenever it has content.
              let transcript: TranscriptTurn[] | null = null;
              try {
                // Same engine as GET /sessions. Only Claude Code and dsh have a local
                // transcript reader; the other engines try the Claude Code one and fall
                // back to the audit log when it finds nothing.
                const engine = ctx.scoped.getBinding(ctx.chatId)?.engine ?? ctx.config.backend;
                const reader = deps.readTranscript ?? (engine === "dsh" ? readDshTranscript : readClaudeTranscript);
                transcript = reader(sessionId, { maxTurns: limit, maxReplyChars: SUMMARY_REPLY_CHARS });
              } catch { /* unreadable transcript: fall through to the audit log */ }
              if (transcript && transcript.length > 0) {
                const audit: AuditMeta[] = auditRows.map((a) => ({
                  id: a.id, prompt: a.prompt, status: a.status, engine: a.engine ?? null, model: a.model ?? null,
                }));
                const used = audit.map(() => false);
                json(res, 200, {
                  sessionId,
                  limit,
                  source: "transcript",
                  turns: transcript.map((t) => {
                    const meta = auditMetaFor(t.prompt, audit, used);
                    return {
                      prompt: t.prompt,
                      reply: t.reply,
                      truncated: t.truncated,
                      startedAt: t.startedAt,
                      status: meta?.status ?? null,
                      engine: meta?.engine ?? null,
                      model: meta?.model ?? null,
                      id: meta?.id ?? null,
                    };
                  }),
                });
                return;
              }
              const turns = auditRows.map((a) => {
                const { reply, truncated } = textReplyOf(deps.store.getTraceEvents(a.id), SUMMARY_REPLY_CHARS);
                return {
                  id: a.id,
                  prompt: a.prompt,
                  status: a.status,
                  engine: a.engine ?? null,
                  model: a.model ?? null,
                  startedAt: a.startedAt,
                  endedAt: a.endedAt,
                  reply,
                  truncated,
                };
              });
              json(res, 200, { sessionId, limit, source: "audit", turns });
            });
            return true;
          }
          case "usage":
            await guard(req, res, url, (ctx) => {
              // Whole-bot figures (same scope as /admin/api/stats), not this chat's.
              const days = clampInt(url.searchParams.get("days"), DEFAULT_USAGE_DAYS, 1, MAX_USAGE_DAYS);
              // These three are not in Store.BOT_SCOPED_METHODS, so the bot id is passed explicitly.
              const botId = ctx.auth.botId;
              const range = deps.store.getAuditStats(ctx.now - days * 86400e3, botId);
              json(res, 200, {
                scope: "bot",
                botId,
                days,
                today: deps.store.getAuditStats(startOfDayMs(ctx.now), botId),
                range,
                daily: deps.store.getDailyAnalytics(days, botId),
                tools: deps.store.getToolUsageDistribution(botId),
                byEngine: range.byEngine,
                byModel: range.byModel,
              });
            });
            return true;
          case "cron":
            await guard(req, res, url, (ctx) => {
              json(res, 200, { jobs: ctx.scoped.listCron(ctx.chatId) });
            });
            return true;
          default:
            notFound(res);
            return true;
        }
      }

      // ── POST endpoints ───────────────────────────────────────────────
      if (req.method === "POST") {
        switch (route) {
          case "engine":
            await guard(req, res, url, async (ctx, body) => {
              requireBinding(ctx);
              const raw = body.engine;
              if (raw !== "default" && !ENGINES.includes(raw as EngineBackend)) {
                throw new MiniAppHttpError(400, `unknown engine: ${String(raw)}`);
              }
              const engine = raw === "default" ? null : (raw as EngineBackend);
              ctx.scoped.setEngine(ctx.chatId, engine);
              // Same contract as the /engine buttons: switching engine resets the session.
              ctx.scoped.setSessionId(ctx.chatId, null);
              let dshAvailable: boolean | undefined;
              if (engine === "dsh") {
                try {
                  dshAvailable = await probeDshExecutable(ctx.config.dsh?.path);
                } catch {
                  dshAvailable = false;
                }
              }
              json(res, 200, { dshAvailable, state: buildState(ctx) });
            });
            return true;
          case "model":
            await guard(req, res, url, (ctx, body) => {
              requireBinding(ctx);
              const model = body.model;
              if (model !== null && (typeof model !== "string" || model.trim() === "")) {
                throw new MiniAppHttpError(400, "model must be a non-empty string or null");
              }
              ctx.scoped.setModel(ctx.chatId, model === null ? null : String(model).trim());
              state(res, ctx);
            });
            return true;
          case "project":
            await guard(req, res, url, (ctx, body) => {
              const name = typeof body.name === "string" ? body.name.trim() : "";
              if (!name) throw new MiniAppHttpError(400, "missing project name");
              const target = listDevProjects(ctx.config).find((p) => p.name.toLowerCase() === name.toLowerCase());
              if (!target) throw new MiniAppHttpError(404, `unknown project: ${name}`);
              // Switching project starts a fresh session (same as /project).
              ctx.scoped.upsertBinding(ctx.chatId, target.path, null);
              state(res, ctx);
            });
            return true;
          case "project/new":
            await guard(req, res, url, (ctx, body) => {
              const name = cleanProjectName(String(body.name ?? ""));
              if (name.length < 2) throw new MiniAppHttpError(400, "project name must be at least 2 characters (letters, digits, - or _)");
              const parent = ctx.config.devRoots[0];
              if (!parent) throw new MiniAppHttpError(400, "no devRoots configured — set devRoots in config.yaml first");
              const dir = join(parent, name);
              if (existsSync(dir)) throw new MiniAppHttpError(409, `project already exists: ${dir}`);
              mkdirSync(dir, { recursive: true });
              try {
                execSync("git init", { cwd: dir, stdio: "ignore", timeout: 15_000 });
              } catch (err) {
                logger.warn({ err: String(err), dir }, "git init failed for new miniapp project");
              }
              ctx.scoped.upsertBinding(ctx.chatId, dir, null);
              state(res, ctx);
            });
            return true;
          case "bind": {
            await guard(req, res, url, (ctx, body) => {
              const path = typeof body.path === "string" ? body.path.trim() : "";
              if (!path) throw new MiniAppHttpError(400, "missing path");
              if (!isPathAllowed(ctx.config, path)) {
                throw new MiniAppHttpError(403, "path is not allowed — it must be a configured project or live under a devRoot");
              }
              ctx.scoped.upsertBinding(ctx.chatId, path, null);
              state(res, ctx);
            });
            return true;
          }
          case "unbind":
            await guard(req, res, url, (ctx) => {
              ctx.scoped.clearBinding(ctx.chatId);
              state(res, ctx);
            });
            return true;
          case "session":
            await guard(req, res, url, async (ctx, body) => {
              const b = requireBinding(ctx);
              if (body.action === "new") {
                ctx.scoped.setSessionId(ctx.chatId, null);
                state(res, ctx);
                return;
              }
              const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
              if (!sessionId) throw new MiniAppHttpError(400, "missing sessionId (or action: \"new\")");
              const info = await findAgentSession(sessionId, b.engine ?? ctx.config.backend);
              if (!info) throw new MiniAppHttpError(404, "session not found");
              ctx.scoped.setSessionId(ctx.chatId, sessionId);
              state(res, ctx);
            });
            return true;
          case "prompt":
            await guard(req, res, url, (ctx, body) => {
              if (typeof body.text !== "string" || body.text.trim() === "") {
                throw new MiniAppHttpError(400, "text must be a non-empty string");
              }
              const text = body.text.trim();
              if (text.length > MAX_PROMPT_CHARS) {
                throw new MiniAppHttpError(400, "text is too long: limit is " + MAX_PROMPT_CHARS + " characters");
              }
              const api = apiFor(ctx);
              if (!api) throw new MiniAppHttpError(503, "bot api unavailable");
              // submitInteractive only says "no project" in Telegram (it queues
              // an unbound chat instead of rejecting) — check first so the app
              // gets a real answer.
              requireBinding(ctx);
              const { registry, chatId, scoped, config } = ctx;
              const wasActive = registry.isActive(chatId);
              const before = registry.queueLength(chatId);
              submitInteractive({ api, chatId, prompt: { text }, displayText: text, config, registry, store: scoped });
              const after = registry.queueLength(chatId);
              const queued = after > before;
              json(res, 200, { started: !wasActive && !queued, queued, position: queued ? after : null });
            });
            return true;
          case "approvals/resolve":
            await guard(req, res, url, (ctx, body) => {
              const action = body.action;
              if (action !== "allow" && action !== "deny" && action !== "always") {
                throw new MiniAppHttpError(400, "action must be allow, deny or always");
              }
              if (typeof body.shortId !== "number") throw new MiniAppHttpError(400, "shortId must be a number");
              if (!approvalManager.resolve(ctx.chatId, body.shortId, action, apiFor(ctx))) {
                throw new MiniAppHttpError(404, "approval not found (it may have been decided or expired)");
              }
              json(res, 200, { ok: true });
            });
            return true;
          case "dialogs/answer":
            await guard(req, res, url, (ctx, body) => {
              const action = body.action;
              if (action !== "select" && action !== "submit" && action !== "cancel" && action !== "text") {
                throw new MiniAppHttpError(400, "action must be select, submit, cancel or text");
              }
              if (typeof body.shortId !== "number") throw new MiniAppHttpError(400, "shortId must be a number");
              const payload: DialogResolvePayload = { action };
              if (body.questionIndex !== undefined) payload.questionIndex = Number(body.questionIndex);
              if (body.optionIndex !== undefined) payload.optionIndex = Number(body.optionIndex);
              if (typeof body.text === "string") payload.text = body.text;
              const r = dialogManager.resolve(ctx.chatId, body.shortId, payload, apiFor(ctx));
              if (!r.ok) {
                if (r.error === "not found") throw new MiniAppHttpError(404, "question not found (it may have been answered or expired)");
                throw new MiniAppHttpError(400, r.error ?? "invalid answer");
              }
              json(res, 200, { ok: true, result: r.result ?? null, pending: r.pending ?? null });
            });
            return true;
          case "tasks/abort":
            await guard(req, res, url, (ctx, body) => {
              const taskId = typeof body.taskId === "string" ? body.taskId : "";
              // Ownership check first: never let one chat abort another chat's task by id.
              const own = taskId && ctx.registry.activeRuns().some((r) => r.taskId === taskId && r.chatId === ctx.chatId);
              if (!own || !ctx.registry.stopByTaskId(taskId)) {
                json(res, 404, { error: "task not found or already finished" });
                return;
              }
              json(res, 200, { success: true });
            });
            return true;
          case "queue/drop":
            await guard(req, res, url, (ctx) => {
              json(res, 200, { dropped: ctx.registry.dropQueue(ctx.chatId) });
            });
            return true;
          case "cron": {
            await guard(req, res, url, (ctx, body) => {
              // A scheduled job always runs in the chat's bound project.
              const binding = requireBinding(ctx);
              const schedule = typeof body.schedule === "string" ? body.schedule.trim() : "";
              const manager = deps.cronFor?.(ctx.auth.botId);
              // The manager's own validator, or node-cron's when no manager serves this bot.
              const valid = manager ? manager.validate(schedule) : cron.validate(schedule);
              if (!valid) throw new MiniAppHttpError(400, "invalid cron schedule");
              const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
              if (!prompt) throw new MiniAppHttpError(400, "prompt must be a non-empty string");
              if (!manager) throw new MiniAppHttpError(503, "cron manager unavailable");
              json(res, 200, { job: manager.add(ctx.chatId, binding.projectPath, schedule, prompt) });
            });
            return true;
          }
          case "cron/toggle":
            await guard(req, res, url, (ctx, body) => {
              if (typeof body.id !== "string" || body.id === "") throw new MiniAppHttpError(400, "missing id");
              if (typeof body.enabled !== "boolean") throw new MiniAppHttpError(400, "enabled must be a boolean");
              // setCronEnabled is not bot-scoped in the store, but the id has just
              // been checked against this chat's own jobs.
              const manager = ownCronManager(ctx, body.id);
              const id = body.id;
              const ok = manager ? (body.enabled ? manager.enable(id) : manager.disable(id)) : true;
              if (!ok) throw new MiniAppHttpError(404, "cron job not found");
              if (!manager) ctx.scoped.setCronEnabled(id, body.enabled ? 1 : 0);
              json(res, 200, { ok: true });
            });
            return true;
          case "cron/delete":
            await guard(req, res, url, (ctx, body) => {
              if (typeof body.id !== "string" || body.id === "") throw new MiniAppHttpError(400, "missing id");
              const manager = ownCronManager(ctx, body.id);
              const removed = manager ? manager.remove(ctx.chatId, body.id) : ctx.scoped.deleteCron(ctx.chatId, body.id);
              json(res, 200, { removed });
            });
            return true;
          default:
            notFound(res);
            return true;
        }
      }

      // Any other verb under the prefix is not part of the Mini App surface.
      notFound(res);
      return true;
    },
  };
}
