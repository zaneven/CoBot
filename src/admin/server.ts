import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { loadConfig, saveYamlConfig, readRawYamlContent, listDevProjects, type Config, type YamlConfig } from "../config.js";
import type { Store } from "../store/db.js";
import type { Api } from "grammy";
import type { Registry } from "../registry/registry.js";
import type { CronManager } from "../scheduler/cron.js";
import { logger, getLogLevel, setLogLevel, setLogSink } from "../util/logger.js";
import { createMiniAppRouter, type MiniAppDeps } from "../miniapp/api.js";

export class HttpError extends Error {
  constructor(public statusCode: number, message: string) {
    super(message);
    this.name = "HttpError";
  }
}

/** Non-secret bot metadata the admin panel can display. Deliberately carries
 *  no token (or anything derived from one). */
export interface AdminBotInfo {
  id: string;
  username: string;
  allowedUsers: number[];
  maxParallelTasks?: number;
  engine?: string;
  defaultProject?: string;
}

// In-memory log buffer for live console streaming
const LOG_BUFFER_MAX = 500;
const logBuffer: string[] = [];
const sseClients = new Set<ServerResponse>();

export function appendAdminLog(msg: string): void {
  logBuffer.push(msg);
  if (logBuffer.length > LOG_BUFFER_MAX) logBuffer.shift();
  for (const res of sseClients) {
    res.write(`data: ${JSON.stringify({ log: msg })}\n\n`);
  }
}

/** Loopback remote addresses: the only peers allowed to reach the admin
 *  dashboard (`/`) and `/admin/*`. A tunnel (cloudflared) also connects from
 *  127.0.0.1, which is why the tunnel config must ALSO restrict paths. */
export function isLoopbackAddress(addr: string | null | undefined): boolean {
  if (!addr) return false;
  const a = addr.toLowerCase();
  return a === "::1" || a === "::ffff:127.0.0.1" || /^127\.\d+\.\d+\.\d+$/.test(a);
}

/** The client IP used for rate limiting. Forwarding headers are trusted ONLY
 *  when the direct peer is loopback (a local reverse proxy / cloudflared);
 *  a public peer could otherwise forge them to dodge the per-IP limits. */
export function resolveClientIp(req: {
  headers: IncomingMessage["headers"];
  socket: { remoteAddress?: string | undefined };
}): string {
  const remote = req.socket.remoteAddress || "127.0.0.1";
  if (isLoopbackAddress(remote)) {
    const cf = req.headers["cf-connecting-ip"];
    if (typeof cf === "string" && cf.trim() !== "") return cf.trim();
    const xForwardedFor = req.headers["x-forwarded-for"];
    if (typeof xForwardedFor === "string") {
      const first = (xForwardedFor.split(",")[0] || "").trim();
      if (first) return first;
    }
  }
  return remote;
}

export class AdminServer {
  private server: Server | null = null;
  private startTime = Date.now();

  constructor(
    private config: Config,
    private store: Store,
    private registry: Registry,
    private cronManager?: CronManager,
    private configPath = resolve(process.cwd(), "config.yaml"),
    /** Every bot this process serves (M1: admin shows the bot dimension; finer
     *  per-bot UI comes later). Pass this only when it differs from `registry`;
     *  left unset, the server behaves as the single-bot case. */
    registries?: Registry[],
    /** One CronManager per bot, aligned by index with `registries`. */
    cronManagers?: CronManager[],
    /** Non-secret per-bot metadata (id/username/allowedUsers/limits). Used by
     *  /admin/api/bots; never carries a token. */
    private bots?: AdminBotInfo[],
    /** Each bot's Telegram api, by bot id. The Mini App uses it to submit
     *  prompts and to update the Telegram message behind an approval / question
     *  decided from the app. */
    private apis?: Map<string, Api>,
  ) {
    this.registries = registries && registries.length > 0 ? registries : [registry];
    this.cronManagers = cronManagers && cronManagers.length > 0 ? cronManagers : cronManager ? [cronManager] : [];
    this.miniappDeps = {
      config,
      store,
      registry: this.registries[0]!,
      registries: this.registries,
      startTime: this.startTime,
      apiFor: (botId) => this.apis?.get(botId),
      cronFor: (botId) => this.managerFor(botId),
    };
  }

  private registries: Registry[];
  private cronManagers: CronManager[];
  /** Deps for the Mini App router; `config` is refreshed on every request so a
   *  hot-reloaded config (POST /admin/api/config) takes effect there too. */
  private miniappDeps: MiniAppDeps;

  /** All known bot ids (from the registries, which always exist). */
  private botIds(): string[] {
    return this.registries.map((r) => r.botId);
  }

  /**
   * Resolve the optional `?bot=` filter. Returns `undefined` for "no filter"
   * (missing, empty, or `all`), the id for a single bot, and throws a 400 for
   * an id this process does not serve. An empty string is treated as absent,
   * never as an unknown id.
   */
  private resolveBotFilter(url: URL, param = "bot"): string | undefined {
    const raw = url.searchParams.get(param);
    if (raw === null) return undefined;
    const value = raw.trim();
    if (value === "" || value === "all") return undefined;
    if (!this.botIds().includes(value)) {
      throw new HttpError(400, `Unknown bot id: ${value}`);
    }
    return value;
  }

  /** Map (botId, username) → display metadata for the requested ids. */
  private botInfoById(): Map<string, AdminBotInfo> {
    const map = new Map<string, AdminBotInfo>();
    for (const b of this.bots ?? []) map.set(b.id, b);
    return map;
  }

  /** Resolve the cron manager that owns a bot (undefined bot id = first/legacy). */
  private managerFor(botId?: string): CronManager | undefined {
    if (!botId) return undefined;
    const idx = this.registries.findIndex((r) => r.botId === botId);
    return idx >= 0 ? this.cronManagers[idx] : undefined;
  }

  private sseTokens = new Map<string, number>();
  private rateLimits = new Map<string, { count: number; resetAt: number; failedAttempts: number; bannedUntil: number }>();

  private getClientIp(req: IncomingMessage): string {
    return resolveClientIp(req);
  }

  private checkRateLimit(ip: string): { allowed: boolean; reason?: string } {
    const now = Date.now();
    let entry = this.rateLimits.get(ip);
    if (!entry) {
      entry = { count: 0, resetAt: now + 60_000, failedAttempts: 0, bannedUntil: 0 };
      this.rateLimits.set(ip, entry);
    }

    if (entry.bannedUntil > now) {
      return { allowed: false, reason: "IP temporarily banned due to repeated auth failures" };
    }

    if (now > entry.resetAt) {
      entry.count = 0;
      entry.resetAt = now + 60_000;
    }

    entry.count += 1;
    if (entry.count > 300) {
      return { allowed: false, reason: "Too Many Requests: Rate limit exceeded (300 req/min/IP)" };
    }

    return { allowed: true };
  }

  private recordAuthFailure(ip: string): void {
    const now = Date.now();
    let entry = this.rateLimits.get(ip);
    if (!entry) {
      entry = { count: 1, resetAt: now + 60_000, failedAttempts: 0, bannedUntil: 0 };
      this.rateLimits.set(ip, entry);
    }
    entry.failedAttempts += 1;
    if (entry.failedAttempts >= 5) {
      entry.bannedUntil = now + 15 * 60 * 1000;
    }
  }

  private recordAuthSuccess(ip: string): void {
    const entry = this.rateLimits.get(ip);
    if (entry) {
      entry.failedAttempts = 0;
    }
  }

  createSseToken(): string {
    const token = randomBytes(16).toString("hex");
    this.sseTokens.set(token, Date.now() + 60_000);
    return token;
  }

  validateAndConsumeSseToken(token: string): boolean {
    const expiresAt = this.sseTokens.get(token);
    if (!expiresAt) return false;
    this.sseTokens.delete(token);
    return Date.now() <= expiresAt;
  }

  getPort(): number {
    const addr = this.server?.address();
    if (addr && typeof addr === "object") return addr.port;
    return this.config.admin.port;
  }

  async start(): Promise<void> {
    if (!this.config.admin.enabled) {
      logger.info("Admin Web Server is disabled by config.");
      return;
    }

    if (!this.config.admin.apiKey && this.config.admin.authEnabled !== false) {
      logger.warn("COBOT_ADMIN_API_KEY is not set; Admin Web Server will not start.");
      return;
    }

    const preferredPort = this.config.admin.port;
    const host = this.config.admin.host;

    // Wire the logger's tee into the admin live-log SSE buffer. Strip ANSI
    // color codes so the web panel shows clean text (the terminal keeps colors).
    setLogSink((line) => appendAdminLog(line.replace(/\x1b\[[0-9;]*m/g, "")));

    this.server = createServer((req, res) => {
      this.handleRequest(req, res).catch((err) => {
        if (err instanceof HttpError) {
          if (!res.headersSent) {
            res.writeHead(err.statusCode, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: err.message }));
          }
          return;
        }
        logger.error({ err: String(err) }, "Admin HTTP handler uncaught error");
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Internal Server Error" }));
        }
      });
    });

    // Bind the configured port, auto-falling-back to the next free port on
    // EADDRINUSE (e.g. another local app already holds it). Previously a port
    // conflict emitted an 'error' event with no listener and crashed the whole
    // bot; now we tell the user which port was busy, switch to a free one, and
    // keep the admin panel reachable. Non-port errors and an exhausted
    // fallback range degrade without crashing — the Telegram long-polling core
    // keeps running either way.
    const bound = await this.tryListen(preferredPort, host, 20);
    if (bound === null) {
      logger.error(
        { configuredPort: preferredPort, host },
        `Admin Web Server: could not bind ${preferredPort} or any of the next 19 ports — disabling admin panel. The bot itself continues. Free a port or set COBOT_ADMIN_PORT, then restart.`,
      );
      try { this.server?.close(); } catch { /* never bound */ }
      this.server = null;
      return;
    }
    if (bound !== preferredPort) {
      logger.warn(
        { configuredPort: preferredPort, port: bound, host },
        `⚠️ Admin Web Server: configured port ${preferredPort} is in use — switched to free port ${bound}. Admin panel: http://${host}:${bound}`,
      );
    }
    logger.info({ port: bound, host, apiKeySet: !!this.config.admin.apiKey }, "Admin Web Server started");
  }

  /** Try to listen on `port`, advancing to port+1 … on EADDRINUSE so the panel
   *  stays reachable when the configured port is already taken. Returns the
   *  bound port, or null after exhausting `attemptsLeft` / on a non-port error. */
  private tryListen(port: number, host: string, attemptsLeft: number): Promise<number | null> {
    if (attemptsLeft <= 0) return Promise.resolve(null);
    const server = this.server;
    if (!server) return Promise.resolve(null);
    return new Promise<number | null>((resolve) => {
      const onError = (err: NodeJS.ErrnoException) => {
        server.off("error", onError);
        if (err.code === "EADDRINUSE") {
          // Same Server instance can re-listen after a failed bind — the socket
          // never opened, so advance to the next candidate port.
          resolve(this.tryListen(port + 1, host, attemptsLeft - 1));
        } else {
          logger.error({ err: String(err) }, "Admin Web Server listen error — disabling admin panel.");
          try { server.close(); } catch { /* never bound */ }
          this.server = null;
          resolve(null);
        }
      };
      server.on("error", onError);
      server.listen(port, host, () => {
        server.off("error", onError);
        resolve(port);
      });
    });
  }

  stop(): void {
    if (this.server) {
      for (const client of sseClients) {
        client.end();
      }
      sseClients.clear();
      this.sseTokens.clear();
      this.rateLimits.clear();
      this.server.close();
      this.server = null;
      setLogSink(null);
      logger.info("Admin Web Server stopped");
    }
  }

  private authenticate(req: IncomingMessage): boolean {
    // Open mode: auth disabled via config — allow all requests.
    if (this.config.admin.authEnabled === false) return true;

    const expectedKey = this.config.admin.apiKey;
    if (!expectedKey) return false;

    const authHeader = req.headers["authorization"];
    if (authHeader && authHeader.startsWith("Bearer ")) {
      if (authHeader.slice(7) === expectedKey) return true;
    }

    const customKey = req.headers["x-admin-api-key"];
    if (customKey === expectedKey) return true;

    return false;
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = url.pathname;

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    // Mini App page + API. Public by design (the tunnel is restricted to these
    // paths, and the API authenticates every request with signed Telegram
    // initData), so they must be matched BEFORE the loopback-only guard below.
    if (pathname === "/app" || pathname === "/app/") {
      return this.serveMiniAppHtml(res);
    }
    if (pathname === "/miniapp/" || pathname.startsWith("/miniapp/")) {
      const rateCheck = this.checkRateLimit(this.getClientIp(req));
      if (!rateCheck.allowed) {
        res.writeHead(429, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: rateCheck.reason }));
        return;
      }
      this.miniappDeps.config = this.config;
      const handled = await createMiniAppRouter(this.miniappDeps).handle(req, res, url);
      if (!handled) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Not Found" }));
      }
      return;
    }

    // Everything else (dashboard + /admin/api/*) is reachable from this
    // machine only.
    if (!isLoopbackAddress(req.socket.remoteAddress)) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "forbidden: admin is loopback-only" }));
      return;
    }

    // Serve Static Dashboard SPA (HTML)
    if (pathname === "/" || pathname === "/index.html") {
      return this.serveStaticHtml(res);
    }

    // Require Auth and Rate Limit for API Endpoints
    if (pathname.startsWith("/admin/api/")) {
      if (pathname === "/admin/api/auth-status") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ authEnabled: this.config.admin.authEnabled }));
        return;
      }

      const clientIp = this.getClientIp(req);
      const rateCheck = this.checkRateLimit(clientIp);
      if (!rateCheck.allowed) {
        res.writeHead(429, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: rateCheck.reason }));
        return;
      }

      if (pathname === "/admin/api/logs/stream") {
        const token = url.searchParams.get("token");
        if (!token || !this.validateAndConsumeSseToken(token)) {
          this.recordAuthFailure(clientIp);
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Unauthorized: Invalid or expired SSE token" }));
          return;
        }
        this.recordAuthSuccess(clientIp);
      } else {
        if (!this.authenticate(req)) {
          this.recordAuthFailure(clientIp);
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Unauthorized: Invalid Admin API Key" }));
          return;
        }
        this.recordAuthSuccess(clientIp);
      }

      return this.handleApi(req, res, pathname, url);
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not Found" }));
  }

  private async handleApi(req: IncomingMessage, res: ServerResponse, pathname: string, url: URL): Promise<void> {
    const json = (data: unknown, statusCode = 200) => {
      res.writeHead(statusCode, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };

    // 1. System Status
    if (pathname === "/admin/api/status" && req.method === "GET") {
      const activeRuns = this.registries.flatMap((r) => r.activeRuns());
      return json({
        status: "ok",
        uptimeSeconds: Math.floor((Date.now() - this.startTime) / 1000),
        pid: process.pid,
        nodeVersion: process.version,
        proxyEnv: process.env.HTTP_PROXY || process.env.HTTPS_PROXY || "http://127.0.0.1:10808",
        activeTaskCount: activeRuns.length,
        bots: this.registries.map((r) => r.botId),
        memoryUsage: process.memoryUsage(),
        config: {
          permissionMode: this.config.claude.permissionMode,
          allowDangerousSkip: this.config.claude.allowDangerousSkip,
          taskTimeoutMs: this.config.claude.taskTimeoutMs,
          maxTurns: this.config.claude.maxTurns,
          projectsCount: this.config.projects.length,
          devRoots: this.config.devRoots,
        },
      });
    }

    // 1b. Per-bot metadata + live queue counters (never exposes a token).
    if (pathname === "/admin/api/bots" && req.method === "GET") {
      const info = this.botInfoById();
      return json(
        this.registries.map((r) => {
          const meta = info.get(r.botId);
          return {
            id: r.botId,
            username: meta?.username ?? "",
            allowedUsers: meta?.allowedUsers ?? [],
            activeTasks: r.activeRuns().length,
            queuedTasks: r.listQueued().length,
            maxParallelTasks: meta?.maxParallelTasks,
            engine: meta?.engine,
            defaultProject: meta?.defaultProject,
          };
        }),
      );
    }

    // 2. Dashboard Audit Statistics
    if (pathname === "/admin/api/stats" && req.method === "GET") {
      const since = Number(url.searchParams.get("since") || "0");
      const botId = this.resolveBotFilter(url);
      const stats = this.store.getAuditStats(since, botId);
      return json(stats);
    }

    // 3. Running & Queued Tasks
    if (pathname === "/admin/api/tasks" && req.method === "GET") {
      const botFilter = this.resolveBotFilter(url);
      const regs = botFilter ? this.registries.filter((r) => r.botId === botFilter) : this.registries;
      const activeRuns = regs.flatMap((reg) =>
        reg.activeRuns().map((r) => ({
          taskId: r.taskId,
          botId: reg.botId,
          chatId: r.chatId,
          projectPath: r.projectPath,
          startedAt: r.startedAt,
          sessionId: r.sessionId || null,
          displayText: r.displayText,
          engine: r.engine || null,
          model: r.model || null,
          queueLength: reg.queueLength(r.chatId),
          narration: reg.liveNarration(r.taskId),
        })),
      );
      return json({ activeTasks: activeRuns });
    }

    // 3b. Live trace of a running task (in-memory; updates as the task runs).
    if (pathname === "/admin/api/tasks/live-trace" && req.method === "GET") {
      const id = url.searchParams.get("id");
      if (!id) return json({ error: "missing id" }, 400);
      const trace = this.registries.map((r) => r.getLiveTrace(id)).find(Boolean);
      if (!trace) return json({ error: "no live trace for this task (it may have finished or run on an older process)" }, 404);
      return json(trace);
    }

    // 4. Abort Running Task
    if (pathname === "/admin/api/tasks/abort" && req.method === "POST") {
      const body = await this.readJsonBody<{ taskId?: string; chatId?: number; botId?: string }>(req);
      const targets = body.botId ? this.registries.filter((r) => r.botId === body.botId) : this.registries;
      let stopped = false;
      for (const reg of targets) {
        if (body.taskId) {
          stopped = reg.stopByTaskId(body.taskId) || stopped;
        } else if (body.chatId) {
          stopped = reg.stop(body.chatId) || stopped;
        }
      }
      return json({ success: stopped, message: stopped ? "Task aborted" : "Task not found or already finished" });
    }

    // 5. Historical Audit Logs (Paginated)
    if (pathname === "/admin/api/audit" && req.method === "GET") {
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") || "50")));
      const offset = Math.max(0, Number(url.searchParams.get("offset") || "0"));
      const botId = this.resolveBotFilter(url);
      const result = this.store.listAllAuditLogs(limit, offset, botId);
      return json(result);
    }

    // 6. Cron Jobs List & Operations
    if (pathname === "/admin/api/cron" && req.method === "GET") {
      // `bot` is the cross-endpoint filter; `botId` is the legacy name this
      // endpoint already accepted. `bot` wins when both are present.
      const hasBotParam = url.searchParams.has("bot");
      const botId = hasBotParam
        ? this.resolveBotFilter(url, "bot")
        : this.resolveBotFilter(url, "botId");
      const crons = this.store.listAllCron(botId);
      return json({ cronJobs: crons });
    }

    if (pathname === "/admin/api/cron/toggle" && req.method === "POST") {
      const body = await this.readJsonBody<{ id: string; enabled: boolean; botId?: string }>(req);
      if (!body.id) return json({ error: "Missing cron id" }, 400);
      const manager = this.managerFor(body.botId) ?? this.cronManagers[0];
      if (manager) {
        if (body.enabled) {
          manager.enable(body.id);
        } else {
          manager.disable(body.id);
        }
      } else {
        this.store.setCronEnabled(body.id, body.enabled ? 1 : 0);
      }
      return json({ success: true });
    }

    if (pathname === "/admin/api/cron/delete" && req.method === "POST") {
      const body = await this.readJsonBody<{ id: string; chatId: number; botId?: string }>(req);
      if (!body.id || !body.chatId) return json({ error: "Missing id or chatId" }, 400);
      let deleted = false;
      const manager = this.managerFor(body.botId) ?? this.cronManagers[0];
      if (manager) {
        deleted = manager.remove(body.chatId, body.id);
      } else {
        deleted = this.store.deleteCron(body.chatId, body.id, body.botId);
      }
      return json({ success: deleted });
    }

    // 7. Bindings & Dev Roots
    if (pathname === "/admin/api/bindings" && req.method === "GET") {
      const botId = this.resolveBotFilter(url);
      const bindings = this.store.listAllBindings(botId);
      return json({
        bindings,
        bots: this.registries.map((r) => r.botId),
        projects: this.config.projects,
        devRoots: this.config.devRoots,
        devProjects: listDevProjects(this.config),
      });
    }

    if (pathname === "/admin/api/bindings" && req.method === "POST") {
      const body = await this.readJsonBody<{ chatId: number; projectPath: string }>(req);
      if (!body.chatId || !body.projectPath) {
        return json({ error: "Missing chatId or projectPath" }, 400);
      }
      this.store.upsertBinding(body.chatId, body.projectPath);
      return json({ success: true });
    }

    if (pathname === "/admin/api/bindings" && req.method === "DELETE") {
      const body = await this.readJsonBody<{ chatId: number }>(req);
      if (!body.chatId) {
        return json({ error: "Missing chatId" }, 400);
      }
      this.store.clearBinding(body.chatId);
      return json({ success: true });
    }

    // 8. Online Config Management
    if (pathname === "/admin/api/config" && req.method === "GET") {
      return json({
        config: this.config,
        rawYaml: readRawYamlContent(this.configPath),
        devProjects: listDevProjects(this.config),
      });
    }

    if (pathname === "/admin/api/config" && req.method === "POST") {
      const updates = await this.readJsonBody<Partial<YamlConfig>>(req);
      saveYamlConfig(updates, this.configPath);
      // Hot-reload memory config
      this.config = loadConfig(this.configPath);
      return json({ success: true, config: this.config, rawYaml: readRawYamlContent(this.configPath) });
    }

    if (pathname === "/admin/api/dev-projects" && req.method === "GET") {
      return json({ devProjects: listDevProjects(this.config) });
    }

    // 8. Approval Rules (Tool Whitelist)
    if (pathname === "/admin/api/approval-rules" && req.method === "GET") {
      const rules = this.store.listAllApprovalRules();
      return json({ rules, defaultSkipTools: this.config.claude.approval?.skipTools || [] });
    }

    if (pathname === "/admin/api/approval-rules" && req.method === "DELETE") {
      const body = await this.readJsonBody<{ chatId: number; toolName?: string }>(req);
      if (!body.chatId) return json({ error: "Missing chatId" }, 400);
      const deletedCount = this.store.clearAlwaysAllow(body.chatId, body.toolName);
      return json({ success: true, deletedCount });
    }

    // 9. Multi-dimensional Analytics & Audit Detail (Phase 2)
    if (pathname === "/admin/api/analytics/daily" && req.method === "GET") {
      const days = Number(url.searchParams.get("days") || "7");
      const botId = this.resolveBotFilter(url);
      const dailyData = this.store.getDailyAnalytics(days, botId);
      return json({ daily: dailyData });
    }

    if (pathname === "/admin/api/analytics/tools" && req.method === "GET") {
      const botId = this.resolveBotFilter(url);
      const toolDistribution = this.store.getToolUsageDistribution(botId);
      return json({ tools: toolDistribution });
    }

    if (pathname === "/admin/api/audit/detail" && req.method === "GET") {
      const id = url.searchParams.get("id");
      if (!id) return json({ error: "Missing audit id" }, 400);
      const audit = this.store.getAuditLogById(id);
      if (!audit) return json({ error: "Audit log not found" }, 404);
      return json({ audit });
    }

    // 9b. Detailed Execution Trace for an Audit Log
    if (pathname === "/admin/api/audit/trace" && req.method === "GET") {
      const id = url.searchParams.get("id");
      if (!id) return json({ error: "Missing audit id" }, 400);
      const events = this.store.getTraceEvents(id);
      return json({ trace: events });
    }

    // 10. Dynamic Log Level Management
    if (pathname === "/admin/api/log-level" && req.method === "GET") {
      return json({ level: getLogLevel() });
    }

    if (pathname === "/admin/api/log-level" && req.method === "POST") {
      const body = await this.readJsonBody<{ level: string }>(req);
      if (!body.level) return json({ error: "Missing level parameter" }, 400);
      const success = setLogLevel(body.level);
      if (success) {
        logger.info({ newLevel: body.level }, "Admin changed global log level");
        return json({ success: true, level: getLogLevel() });
      }
      return json({ error: "Invalid log level" }, 400);
    }

    // 11. SSE Log Stream Endpoint
    if (pathname === "/admin/api/logs/stream" && req.method === "GET") {
      const filterStr = url.searchParams.get("filter") || "";
      const levelFilter = url.searchParams.get("level") || "";

      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      if (typeof res.flushHeaders === "function") {
        res.flushHeaders();
      } else {
        res.write("\n");
      }

      const matches = (log: string): boolean => {
        if (levelFilter && !log.toLowerCase().includes(levelFilter.toLowerCase())) return false;
        if (filterStr && !log.toLowerCase().includes(filterStr.toLowerCase())) return false;
        return true;
      };

      // Send recent buffered logs first
      for (const log of logBuffer) {
        if (matches(log)) {
          res.write(`data: ${JSON.stringify({ log })}\n\n`);
        }
      }

      sseClients.add(res);
      req.on("close", () => {
        sseClients.delete(res);
      });
      return;
    }

    // 12. Short-lived Log Stream Token Endpoint
    if (pathname === "/admin/api/logs/token" && req.method === "POST") {
      const token = this.createSseToken();
      return json({ token });
    }

    json({ error: "API Endpoint Not Found" }, 404);
  }

  private readJsonBody<T>(req: IncomingMessage): Promise<T> {
    return new Promise((resolve, reject) => {
      if (req.method === "POST") {
        const contentType = req.headers["content-type"] || "";
        if (!contentType.includes("application/json")) {
          reject(new HttpError(415, "Unsupported Media Type: Content-Type must be application/json"));
          return;
        }
      }

      let bytesRead = 0;
      let aborted = false;
      const chunks: Buffer[] = [];
      const MAX_BODY_SIZE = 1 * 1024 * 1024; // 1MB

      req.on("data", (chunk: Buffer) => {
        if (aborted) return;
        bytesRead += chunk.length;
        if (bytesRead > MAX_BODY_SIZE) {
          aborted = true;
          req.pause();
          reject(new HttpError(413, "Payload Too Large: Limit is 1MB"));
          return;
        }
        chunks.push(chunk);
      });

      req.on("end", () => {
        if (aborted) return;
        const body = Buffer.concat(chunks).toString("utf8");
        if (!body || body.trim() === "") {
          resolve({} as T);
          return;
        }
        try {
          resolve(JSON.parse(body));
        } catch (e) {
          reject(new HttpError(400, "Invalid JSON body"));
        }
      });

      req.on("error", (err) => {
        if (!aborted) reject(err);
      });
    });
  }

  /** The Telegram Mini App page. Re-read from disk on every request (like the
   *  admin SPA) so the frontend can be edited without restarting the process —
   *  which matters because a restart sweeps running tasks to "aborted". */
  private serveMiniAppHtml(res: ServerResponse): void {
    const htmlPath = resolve(process.cwd(), "src/admin/web/app.html");
    if (existsSync(htmlPath)) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(readFileSync(htmlPath, "utf8"));
    } else {
      res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<h1>CoBot 控制台</h1><p>Mini App 页面缺失：src/admin/web/app.html 不存在。</p>");
    }
  }

  private serveStaticHtml(res: ServerResponse): void {
    const htmlPath = resolve(process.cwd(), "src/admin/web/index.html");
    if (existsSync(htmlPath)) {
      const content = readFileSync(htmlPath, "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(content);
    } else {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<h1>CoBot Admin</h1><p>Admin web bundle loading error.</p>");
    }
  }
}
