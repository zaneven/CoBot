import { readFileSync, writeFileSync, existsSync, readdirSync, type Dirent } from "node:fs";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import dotenv from "dotenv";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { logger } from "./util/logger.js";
import type { ApprovalMode } from "./store/db.js";

dotenv.config();

export interface HermesConfig {
  enabled: boolean;
  apiUrl?: string;
  apiKey?: string;
}

/** Interactive tool-approval configuration. */
export interface ApprovalConfig {
  /** "auto" = headless auto-approve (default); "interactive" = prompt for
   *  mutating tools (read-only tools in `skipTools` are still auto-allowed). */
  mode: ApprovalMode;
  /** Tool names that never require a prompt (read-only by default). */
  skipTools: string[];
  /** Per-request approval timeout (ms). Must be < taskTimeoutMs. */
  timeoutMs: number;
  /** Decision when the user doesn't respond in time. Default "allow"
   *  (approve when present, auto-run when away). Set "deny" to fail closed. */
  timeoutAction: "allow" | "deny";
}

/** Default read-only tools that skip the approval prompt. */
export const DEFAULT_APPROVAL_SKIP_TOOLS = [
  "Read",
  "LS",
  "Glob",
  "Grep",
  "TodoWrite",
  "TaskCreate",
  "TaskUpdate",
  "TaskList",
  "TaskGet",
];

export interface AdminConfig {
  enabled: boolean;
  host: string;
  port: number;
  authEnabled: boolean;
  apiKey: string;
}

/** One Telegram Bot identity carried by this process. Every chat-scoped row is
 *  keyed by `(id, chatId)` — the same numeric chat id in two bots is two
 *  different chats. Only `id` is safe to log; `token` is a secret. */
export interface TelegramBotConfig {
  id: string;
  token: string;
  allowedUsers: Set<number>;
  /** Default project for a fresh binding (undefined = no preset). */
  defaultProject?: string;
  /** Default engine backend for a fresh binding (undefined = config.backend). */
  engine?: string;
  /** Default model for a fresh binding (undefined = the engine's own default). */
  model?: string;
  /** Per-bot parallel-task cap; undefined = inherit concurrency.maxParallelTasks. */
  maxParallelTasks?: number;
}

/** Global concurrency gate (M2). Excess tasks wait in the queue rather than
 *  being rejected; one task per project when projectLock is "serialize". */
export interface ConcurrencyConfig {
  /** Max tasks running at once process-wide. Positive integer, default 3. */
  maxParallelTasks: number;
  /** "serialize" = one task per project_path (default); "worktree" is not
   *  implemented yet and is treated as "serialize" with a warning at load. */
  projectLock: "serialize" | "worktree";
}

export const DEFAULT_MAX_PARALLEL_TASKS = 3;

export type EngineBackend = "claude" | "opencode" | "agy" | "dsh";

export interface OpenCodeConfig {
  path?: string;
  model?: string;
  models: string[];
  agent?: string;
  autoApprove: boolean;
  timeoutMs: number;
}

export interface AGyConfig {
  path?: string;        // AGY_PATH
  model?: string;       // AGY_MODEL
  models: string[];     // AGY_MODELS
  agent?: string;       // AGY_AGENT
  effort?: string;      // AGY_EFFORT (low|medium|high)
  autoApprove: boolean; // AGY_AUTO_APPROVE
  timeoutMs: number;    // AGY_TASK_TIMEOUT_MS
}

export interface DshConfig {
  path?: string;          // DSH_PATH
  model?: string;         // DSH_MODEL — provider/model id or bare model name
  models: string[];       // DSH_MODELS — curated entries merged with the live catalog
  effort?: string;        // DSH_EFFORT (off|low|high|max)
  autoApprove: boolean;   // DSH_AUTO_APPROVE — headless anti-park default (true)
  /** Sandbox preset the runtime runs under: workspace-write (default) keeps
   *  writes inside the project; danger-full-access drops confinement. */
  permissionMode?: string; // DSH_PERMISSION_MODE
  timeoutMs: number;      // DSH_TASK_TIMEOUT_MS
  /** Base URL of the local `dsh --profile web` service (e.g.
   *  http://100.66.91.89:3080). Set = the web catalog becomes the first source
   *  for /models; unset = the whole web layer is skipped. */
  webUrl?: string;        // DSH_WEB_URL
  /** Launch token of the running web service — the `?token=` value printed by
   *  `dsh web: <url>`. Exchanged once for a signed browser cookie. Never logged. */
  webToken?: string;      // DSH_WEB_TOKEN
  /** Web discovery timeout (ms). */
  webTimeoutMs: number;   // DSH_WEB_TIMEOUT_MS
}

export interface Config {
  /** Token of the first bot. Kept for compatibility (media download URL
   *  building and the single-bot startup path); prefer `telegramBots[].token`
   *  in new code. Always equals `telegramBots[0]?.token ?? ""`. */
  telegramToken: string;
  /** All Telegram bot identities this process serves. Never empty: with no
   *  `telegram.bots` configured it holds a single `{ id: "default", … }` entry
   *  built from the legacy single-token settings. */
  telegramBots: TelegramBotConfig[];
  allowedUsers: Set<number>;
  backend: EngineBackend;
  claude: {
    model?: string;
    /** Pick list offered as buttons by /models. Empty list = only the "default"
     *  button plus an /models <id> free-form input. */
    models: string[];
    /** SDK permission mode. Only the two headless-compatible values are
     *  supported: 'acceptEdits' (auto-accept edits + canUseTool auto-approves
     *  other tools) and 'bypassPermissions' (skip all checks, needs
     *  allowDangerouslySkip). The interactive SDK modes 'default'/'plan'/
     *  'dontAsk' need a TTY the bot can't provide and silently deny writes, so
     *  they're intentionally excluded — the loader coerces any other value to
     *  'acceptEdits' with a loud error (see loadConfig). */
    permissionMode: "acceptEdits" | "bypassPermissions";
    allowedTools?: string[];
    allowDangerousSkip: boolean;
    /** Hard per-task wall-clock timeout in ms (prevents a hung task from blocking the chat). */
    taskTimeoutMs: number;
    /** Cap on agentic turns per task. Bounds a runaway tool loop so it can't
     *  run all the way to the wall-clock watchdog. Falls back to
     *  DEFAULT_MAX_TURNS when neither env nor yaml sets a value. */
    maxTurns?: number;
    /** When on, the final reply also carries the intermediate narration text
     *  blocks from the execution trace (admin "详细执行轨迹" text events),
     *  separated by divider lines, so the user can see what was done between
     *  the intermediate steps and the final summary. */
    showTraceText?: boolean;
    /** Per-day spend ceiling per chat (USD). When exceeded, new tasks are
     *  rejected with a notice. Undefined = no cap. */
    dailyCostCapUsd?: number;
    /** Per-day token ceiling per chat (input + output). Undefined = no cap. */
    dailyTokenCap?: number;
    /** Interactive tool-approval settings. Omit to keep headless auto-approve. */
    approval?: ApprovalConfig;
  };
  opencode: OpenCodeConfig;
  agy: AGyConfig;
  dsh: DshConfig;
  admin: AdminConfig;
  /** Telegram Mini App entry (menu button + /app). Disabled unless a public
   *  HTTPS `baseUrl` is configured or COBOT_MINIAPP_URL is set. */
  miniapp: { enabled: boolean; baseUrl?: string };
  dbPath: string;
  projects: string[];
  /** Dev root directories whose immediate subdirectories are switchable projects. */
  devRoots: string[];
  telegram: {
    maxEditChars: number;
    pollTimeout: number;
    flushMs: number;
  };
  concurrency: ConcurrencyConfig;
  hermes: HermesConfig;
  logLevel: string;
}

export interface YamlConfig {
  backend?: EngineBackend;
  projects?: string[];
  devRoots?: string[];
  defaults?: { model?: string; models?: string[]; maxTurns?: number; taskTimeoutMs?: number; dailyCostCapUsd?: number; dailyTokenCap?: number; showTraceText?: boolean };
  opencode?: {
    path?: string;
    model?: string;
    models?: string[];
    agent?: string;
    autoApprove?: boolean;
    timeoutMs?: number;
  };
  agy?: {
    path?: string;
    model?: string;
    models?: string[];
    agent?: string;
    effort?: string;
    autoApprove?: boolean;
    timeoutMs?: number;
  };
  dsh?: {
    path?: string;
    model?: string;
    models?: string[];
    effort?: string;
    autoApprove?: boolean;
    permissionMode?: string;
    timeoutMs?: number;
    webUrl?: string;
    webToken?: string;
    webTimeoutMs?: number;
  };
  telegram?: {
    botToken?: string;
    allowedUsers?: number[] | string;
    /** Multi-bot mode. When non-empty, each entry is one bot identity and the
     *  legacy `botToken` above is ignored. Empty/absent = single-bot fallback. */
    bots?: Array<{
      id?: string;
      token?: string;
      allowedUsers?: (number | string)[];
      defaultProject?: string;
      engine?: string;
      model?: string;
      /** Per-bot parallel-task cap; absent = inherit concurrency.maxParallelTasks. */
      maxParallelTasks?: number;
    }>;
    maxEditChars?: number;
    pollTimeout?: number;
    flushMs?: number;
  };
  concurrency?: {
    /** Global parallel-task cap. Must be a positive integer; invalid → 3. */
    maxParallelTasks?: number;
    /** "serialize" (default) or "worktree" (not implemented; treated as serialize). */
    projectLock?: "serialize" | "worktree";
  };
  hermes?: { enabled?: boolean; apiUrl?: string; apiKey?: string };
  approval?: { mode?: ApprovalMode; skipTools?: string[]; timeoutMs?: number; timeoutAction?: "allow" | "deny" };
  admin?: { enabled?: boolean; host?: string; port?: number; authEnabled?: boolean; apiKey?: string };
  /** Telegram Mini App: when `baseUrl` is set (or env COBOT_MINIAPP_URL is),
   *  the bot gets a "控制台" menu button and the /app command. */
  miniapp?: { enabled?: boolean; baseUrl?: string };
}

export function readRawYamlContent(configPath = resolve(process.cwd(), "config.yaml")): string {
  if (!existsSync(configPath)) return "";
  try {
    return readFileSync(configPath, "utf8");
  } catch {
    return "";
  }
}

export function saveYamlConfig(updates: Partial<YamlConfig>, configPath = resolve(process.cwd(), "config.yaml")): YamlConfig {
  const currentYaml = loadYaml(configPath);
  const merged: YamlConfig = {
    ...currentYaml,
    ...updates,
  };

  if (updates.defaults || currentYaml.defaults) {
    merged.defaults = { ...currentYaml.defaults, ...updates.defaults };
  }
  if (updates.opencode || currentYaml.opencode) {
    merged.opencode = { ...currentYaml.opencode, ...updates.opencode };
  }
  if (updates.telegram || currentYaml.telegram) {
    merged.telegram = { ...currentYaml.telegram, ...updates.telegram };
  }
  if (updates.approval || currentYaml.approval) {
    merged.approval = { ...currentYaml.approval, ...updates.approval };
  }
  if (updates.admin || currentYaml.admin) {
    merged.admin = { ...currentYaml.admin, ...updates.admin };
  }
  if (updates.hermes || currentYaml.hermes) {
    merged.hermes = { ...currentYaml.hermes, ...updates.hermes };
  }

  const cleanObject = (obj: any): any => {
    if (Array.isArray(obj)) return obj;
    if (obj !== null && typeof obj === "object") {
      const out: any = {};
      for (const [k, v] of Object.entries(obj)) {
        if (v !== undefined) out[k] = cleanObject(v);
      }
      return out;
    }
    return obj;
  };

  const cleaned = cleanObject(merged);
  const yamlString = stringifyYaml(cleaned);
  writeFileSync(configPath, yamlString, "utf8");
  return merged;
}

function loadYaml(path: string): YamlConfig {
  if (!existsSync(path)) return {};
  try {
    return parseYaml(readFileSync(path, "utf8")) as YamlConfig;
  } catch (err) {
    logger.warn({ path, err: String(err) }, "failed to parse yaml config, ignoring");
    return {};
  }
}

function envList(name: string): string[] | undefined {
  const v = process.env[name];
  if (!v) return undefined;
  return v.split(",").map((s) => s.trim()).filter(Boolean);
}

/** Parse an optional numeric env var (e.g. a cost/token cap). Returns undefined
 *  when unset or non-numeric so yaml defaults can take over. */
function envNum(name: string): number | undefined {
  const v = process.env[name];
  if (v === undefined || v.trim() === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/** Parse an optional non-empty string env var. */
function envStr(name: string): string | undefined {
  const v = process.env[name];
  return v && v.trim() !== "" ? v.trim() : undefined;
}

/** Coerce a maxTurns value to a positive int, else undefined (SDK default).
 *  Capped at 200 to bound runaway tool loops even if misconfigured. */
export const MAX_TURNS = 200;
/** Conservative default per-task turn cap, applied when neither env nor yaml
 *  configures maxTurns. Bounds runaway tool loops before the wall-clock
 *  watchdog even fires. Set CLAUDE_MAX_TURNS / defaults.maxTurns to override. */
export const DEFAULT_MAX_TURNS = 50;
export function clampTurns(v: number | undefined): number | undefined {
  if (!v || !Number.isFinite(v) || v <= 0) return undefined;
  const capped = Math.min(Math.floor(v), MAX_TURNS);
  if (capped < v) {
    logger.warn({ requested: v, capped: MAX_TURNS }, "maxTurns exceeds cap; clamped");
  }
  return capped;
}

/** sha256 of a token, first 6 hex chars — safe to log / show in errors. */
export function tokenFingerprint(token: string): string {
  return createHash("sha256").update(token).digest("hex").slice(0, 6);
}

/** Coerce a configured parallel cap to a positive integer.
 *  - valid positive integer → itself
 *  - undefined / empty            → undefined (caller decides the default)
 *  - anything else (0, -1, 2.5, "abc") → undefined + warn; never throws, so a
 *    bad value cannot stop the bot from starting.
 *  `where` names the source in the warning (env var or yaml path). */
export function normalizeMaxParallelTasks(value: unknown, where: string): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(n) || n <= 0) {
    logger.warn({ where, value, fallback: "inherited/default" }, "maxParallelTasks must be a positive integer; ignoring the configured value");
    return undefined;
  }
  return n;
}

/** Normalize `telegram.bots[]` into the runtime list. Rules:
 *  - non-empty list → one entry per item; a missing `id` becomes `bot<N>`
 *    (N = 1-based index, stable across reloads as long as order is unchanged);
 *    `allowedUsers` defaults to the top-level list; a blank token is an error.
 *  - empty/absent list → one legacy entry `{ id: "default", token, allowedUsers }`
 *    so single-bot behaviour is byte-for-byte unchanged.
 *  - duplicate tokens are rejected (two pollers on one token would fight over
 *    Telegram's 409 long-poll lock). Error text carries bot ids + token
 *    fingerprints only — never the token itself. */
export function normalizeTelegramBots(
  yaml: YamlConfig,
  legacyToken: string,
  legacyAllowedUsers: Set<number>,
): TelegramBotConfig[] {
  const raw = yaml.telegram?.bots;
  if (!Array.isArray(raw) || raw.length === 0) {
    return [{ id: "default", token: legacyToken, allowedUsers: legacyAllowedUsers }];
  }

  const bots: TelegramBotConfig[] = raw.map((entry, idx) => {
    const id = (entry?.id ?? "").trim() || `bot${idx + 1}`;
    const token = (entry?.token ?? "").trim();
    if (!token) {
      throw new Error(`telegram.bots[${idx}] (id=${id}) has no token`);
    }
    const allowedUsers = Array.isArray(entry?.allowedUsers) && entry.allowedUsers.length > 0
      ? new Set(
          entry.allowedUsers
            .map((u) => Number(u))
            .filter((n) => Number.isFinite(n)),
        )
      : legacyAllowedUsers;
    const defaultProject = entry?.defaultProject ? resolve(entry.defaultProject) : undefined;
    return {
      id,
      token,
      allowedUsers,
      defaultProject,
      engine: entry?.engine,
      model: entry?.model,
      maxParallelTasks: normalizeMaxParallelTasks(entry?.maxParallelTasks, `telegram.bots[${idx}] (id=${id})`),
    };
  });

  // Reject duplicate ids as well: they would collide in logs and in the
  // admin's per-bot grouping even when tokens are unique.
  const seenIds = new Map<string, number>();
  bots.forEach((b, idx) => {
    const prev = seenIds.get(b.id);
    if (prev !== undefined) {
      throw new Error(`duplicate telegram bot id '${b.id}' (bots[${prev}] and bots[${idx}])`);
    }
    seenIds.set(b.id, idx);
  });

  // Duplicate tokens: never echo the token; show the two bot ids and the
  // shared token's fingerprint so an operator can tell which pair collides.
  const byToken = new Map<string, string[]>();
  for (const b of bots) {
    const ids = byToken.get(b.token) ?? [];
    ids.push(b.id);
    byToken.set(b.token, ids);
  }
  for (const [tok, ids] of byToken) {
    if (ids.length > 1) {
      throw new Error(
        `duplicate telegram bot token (sha256:${tokenFingerprint(tok)}) shared by bots: ${ids.join(", ")}`,
      );
    }
  }

  return bots;
}

export function loadConfig(configPath = resolve(process.cwd(), "config.yaml")): Config {
  const yaml = loadYaml(configPath);

  // Env wins (documented contract); fall back to the YAML value, then "".
  // `??` would let an empty `botToken: ""` from the template shadow a real env
  // var — `||` treats that empty string as unset so the env var (or the value
  // setup wrote into config.yaml) is actually used.
  const token = (process.env.TELEGRAM_BOT_TOKEN ?? "").trim() || (yaml.telegram?.botToken ?? "").trim() || "";
  if (!token) {
    logger.warn("TELEGRAM_BOT_TOKEN / telegram.botToken not set; bot will not start until configured");
  }

  // Env wins; fall back to the YAML list (mirrors the token logic above). An
  // empty/absent env var uses what setup wrote into config.yaml; an env var,
  // when set, overrides it.
  const envAllowedUsers = (process.env.TELEGRAM_ALLOWED_USERS ?? "").trim();
  const yamlAllowedUsers = yaml.telegram?.allowedUsers !== undefined
    ? (Array.isArray(yaml.telegram.allowedUsers) ? yaml.telegram.allowedUsers.join(",") : String(yaml.telegram.allowedUsers))
    : "";
  const allowedUsersRaw = envAllowedUsers || yamlAllowedUsers;
  const allowedUsers = new Set(
    allowedUsersRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => Number(s))
      .filter((n) => Number.isFinite(n)),
  );

  // Headless (no human at a terminal) can only run a mode that never needs an
  // interactive prompt: 'acceptEdits' (auto-accept file edits; the driver's
  // canUseTool callback auto-approves every other tool) or 'bypassPermissions'
  // (skip all checks, needs allowDangerouslySkip). The SDK's 'default'/'plan'/
  // 'dontAsk' modes need a TTY the bot can't provide — a write task then
  // silently fails (claude auto-denies with no prompt message). Those are NOT
  // supported: any other value (incl. typos / future SDK modes) is rejected
  // and coerced to 'acceptEdits' so the bot keeps working, with a loud error.
  const SUPPORTED_PERMISSION_MODES = ["acceptEdits", "bypassPermissions"] as const;
  const permissionModeRaw = process.env.CLAUDE_PERMISSION_MODE ?? "acceptEdits";
  const permissionModeSupported = (SUPPORTED_PERMISSION_MODES as readonly string[]).includes(permissionModeRaw);
  if (!permissionModeSupported) {
    logger.error(
      { requested: permissionModeRaw, coercedTo: "acceptEdits", fix: "set CLAUDE_PERMISSION_MODE=acceptEdits (auto-accept edits + auto-approve other tools) or =bypassPermissions (with CLAUDE_ALLOW_DANGEROUS_SKIP_PERMISSIONS=true) in .env" },
      `CLAUDE_PERMISSION_MODE='${permissionModeRaw}' is unsupported for headless operation (default/plan/dontAsk need an interactive TTY, so writes get auto-denied) — coerced to 'acceptEdits' so the bot keeps working`,
    );
  }
  const permissionMode = (permissionModeSupported ? permissionModeRaw : "acceptEdits") as Config["claude"]["permissionMode"];
  const allowDangerousSkip = (process.env.CLAUDE_ALLOW_DANGEROUS_SKIP_PERMISSIONS ?? "false") === "true";

  if (allowDangerousSkip && permissionMode === "bypassPermissions") {
    logger.warn("CLAUDE_ALLOW_DANGEROUS_SKIP_PERMISSIONS=true + bypassPermissions — spawned sessions skip ALL permission checks");
  } else if (allowDangerousSkip) {
    // The flag only takes effect under bypassPermissions; elsewhere it's inert.
    // Surprising for a user who set it expecting permissiveness but still hits
    // denials — exactly the unsupported-mode footgun above.
    logger.warn({ permissionMode }, "CLAUDE_ALLOW_DANGEROUS_SKIP_PERMISSIONS=true is inert here — it only takes effect under CLAUDE_PERMISSION_MODE=bypassPermissions");
  }

  const apiKey = process.env.HERMES_API_KEY;
  const hermes: HermesConfig = {
    enabled: yaml.hermes?.enabled ?? false,
    apiUrl: yaml.hermes?.apiUrl ?? process.env.HERMES_API_URL,
    apiKey: yaml.hermes?.apiKey === "${HERMES_API_KEY}" ? apiKey : (yaml.hermes?.apiKey ?? apiKey),
  };

  // Hard per-task wall-clock watchdog (interrupts a hung task). Env overrides
  // yaml; default 10 min. Exposed in the admin panel as "单次任务超时" (minutes).
  const taskTimeoutMs = Number(
    process.env.CLAUDE_TASK_TIMEOUT_MS ?? yaml.defaults?.taskTimeoutMs ?? 10 * 60 * 1000,
  );
  // Approval timeout must be strictly less than the task watchdog, otherwise the
  // watchdog kills the task mid-prompt. Clamp with a 30s safety margin.
  const approvalTimeoutMs = (() => {
    const raw = envNum("COBOT_APPROVAL_TIMEOUT_MS") ?? yaml.approval?.timeoutMs ?? 5 * 60 * 1000;
    const max = taskTimeoutMs - 30_000;
    if (raw >= max) {
      logger.warn({ raw, max }, "approval.timeoutMs >= taskTimeoutMs; clamped");
      return Math.max(60_000, max);
    }
    return raw;
  })();
  const approval: ApprovalConfig = {
    mode: (envStr("COBOT_APPROVAL_MODE") ?? yaml.approval?.mode ?? "auto") as ApprovalMode,
    skipTools: envList("COBOT_APPROVAL_SKIP_TOOLS") ?? yaml.approval?.skipTools ?? DEFAULT_APPROVAL_SKIP_TOOLS,
    timeoutMs: approvalTimeoutMs,
    timeoutAction: (envStr("COBOT_APPROVAL_TIMEOUT_ACTION") ?? yaml.approval?.timeoutAction ?? "allow") as "allow" | "deny",
  };

  const admin: AdminConfig = {
    enabled: (process.env.COBOT_ADMIN_ENABLED ?? (yaml.admin?.enabled ?? true).toString()) === "true",
    host: envStr("COBOT_ADMIN_HOST") ?? yaml.admin?.host ?? "127.0.0.1",
    port: envNum("COBOT_ADMIN_PORT") ?? yaml.admin?.port ?? 8085,
    authEnabled: yaml.admin?.authEnabled ?? true,
    apiKey: envStr("COBOT_ADMIN_API_KEY") ?? yaml.admin?.apiKey ?? "",
  };

  const backendRaw = (process.env.COBOT_BACKEND ?? yaml.backend ?? "claude").toLowerCase();
  const backend: EngineBackend =
    backendRaw === "opencode" ? "opencode" : backendRaw === "agy" ? "agy" : backendRaw === "dsh" ? "dsh" : "claude";

  const opencode: OpenCodeConfig = {
    path: envStr("OPENCODE_PATH") ?? yaml.opencode?.path,
    model: envStr("OPENCODE_MODEL") ?? yaml.opencode?.model,
    models: envList("OPENCODE_MODELS") ?? yaml.opencode?.models ?? [],
    agent: envStr("OPENCODE_AGENT") ?? yaml.opencode?.agent,
    autoApprove: (process.env.OPENCODE_AUTO_APPROVE ?? (yaml.opencode?.autoApprove ?? true).toString()) === "true",
    timeoutMs: Number(process.env.OPENCODE_TASK_TIMEOUT_MS ?? yaml.opencode?.timeoutMs ?? taskTimeoutMs),
  };

  const agy: AGyConfig = {
    path: envStr("AGY_PATH") ?? yaml.agy?.path,
    model: envStr("AGY_MODEL") ?? yaml.agy?.model,
    models: envList("AGY_MODELS") ?? yaml.agy?.models ?? [],
    agent: envStr("AGY_AGENT") ?? yaml.agy?.agent,
    effort: envStr("AGY_EFFORT") ?? yaml.agy?.effort,
    autoApprove: (process.env.AGY_AUTO_APPROVE ?? (yaml.agy?.autoApprove ?? true).toString()) === "true",
    timeoutMs: Number(process.env.AGY_TASK_TIMEOUT_MS ?? yaml.agy?.timeoutMs ?? taskTimeoutMs),
  };

  const dsh: DshConfig = {
    path: envStr("DSH_PATH") ?? yaml.dsh?.path,
    model: envStr("DSH_MODEL") ?? yaml.dsh?.model,
    models: envList("DSH_MODELS") ?? yaml.dsh?.models ?? [],
    effort: envStr("DSH_EFFORT") ?? yaml.dsh?.effort,
    autoApprove: (process.env.DSH_AUTO_APPROVE ?? (yaml.dsh?.autoApprove ?? true).toString()) === "true",
    permissionMode: envStr("DSH_PERMISSION_MODE") ?? yaml.dsh?.permissionMode,
    timeoutMs: Number(process.env.DSH_TASK_TIMEOUT_MS ?? yaml.dsh?.timeoutMs ?? taskTimeoutMs),
    webUrl: envStr("DSH_WEB_URL") ?? yaml.dsh?.webUrl,
    // A token is a secret: never log it, and treat an empty string as unset so a
    // stray `webToken: ""` in the template can't shadow the env var.
    webToken: envStr("DSH_WEB_TOKEN") ?? yaml.dsh?.webToken,
    webTimeoutMs: envNum("DSH_WEB_TIMEOUT_MS") ?? yaml.dsh?.webTimeoutMs ?? 5000,
  };

  const telegramBots = normalizeTelegramBots(yaml, token, allowedUsers);

  // ── Global concurrency gate (M2) ──
  // Env wins over yaml. A non-positive / non-integer value falls back to the
  // default (3) with a warning instead of aborting startup.
  const envMaxParallel = process.env.COBOT_MAX_PARALLEL_TASKS;
  const maxParallelTasks = envMaxParallel !== undefined
    ? normalizeMaxParallelTasks(envMaxParallel, "COBOT_MAX_PARALLEL_TASKS") ?? DEFAULT_MAX_PARALLEL_TASKS
    : normalizeMaxParallelTasks(yaml.concurrency?.maxParallelTasks, "concurrency.maxParallelTasks") ?? DEFAULT_MAX_PARALLEL_TASKS;
  const projectLockRaw = envStr("COBOT_PROJECT_LOCK") ?? yaml.concurrency?.projectLock ?? "serialize";
  let projectLock: ConcurrencyConfig["projectLock"];
  if (projectLockRaw === "serialize" || projectLockRaw === "worktree") {
    projectLock = projectLockRaw;
  } else {
    logger.warn({ requested: projectLockRaw, fallback: "serialize" }, "concurrency.projectLock must be 'serialize' or 'worktree'; falling back to serialize");
    projectLock = "serialize";
  }
  if (projectLock === "worktree") {
    logger.warn("concurrency.projectLock='worktree' is not implemented yet; running as 'serialize' for now");
    projectLock = "serialize";
  }
  const concurrency: ConcurrencyConfig = { maxParallelTasks, projectLock };

  return {
    telegramToken: telegramBots[0]?.token || token,
    telegramBots,
    allowedUsers,
    backend,
    claude: {
      model: process.env.CLAUDE_MODEL ?? yaml.defaults?.model,
      models: envList("CLAUDE_MODELS") ?? yaml.defaults?.models ?? [],
      permissionMode,
      allowedTools: envList("CLAUDE_ALLOWED_TOOLS"),
      allowDangerousSkip,
      taskTimeoutMs,
      maxTurns: clampTurns(
        process.env.CLAUDE_MAX_TURNS
          ? Number(process.env.CLAUDE_MAX_TURNS)
          : (yaml.defaults?.maxTurns ?? DEFAULT_MAX_TURNS),
      ),
      dailyCostCapUsd: envNum("COBOT_DAILY_COST_CAP_USD") ?? yaml.defaults?.dailyCostCapUsd,
      dailyTokenCap: envNum("COBOT_DAILY_TOKEN_CAP") ?? yaml.defaults?.dailyTokenCap,
      showTraceText: yaml.defaults?.showTraceText ?? false,
      approval,
    },
    opencode,
    agy,
    dsh,
    admin,
    miniapp: (() => {
      const envUrl = envStr("COBOT_MINIAPP_URL");
      // The env var wins outright: a non-empty value both enables the Mini App
      // and supplies its address.
      const baseUrl = (envUrl ?? yaml.miniapp?.baseUrl ?? "").trim().replace(/\/+$/, "");
      const enabled = envUrl ? true : (yaml.miniapp?.enabled ?? false);
      return enabled && baseUrl ? { enabled: true, baseUrl } : { enabled: false };
    })(),
    dbPath: process.env.COBOT_DB_PATH ?? resolve(process.cwd(), "data/cobot.db"),
    projects: (yaml.projects ?? []).map((p) => resolve(p)),
    devRoots: (yaml.devRoots ?? []).map((p) => resolve(p)),
    telegram: {
      maxEditChars: yaml.telegram?.maxEditChars ?? 3500,
      pollTimeout: yaml.telegram?.pollTimeout ?? 30,
      flushMs: yaml.telegram?.flushMs ?? 900,
    },
    concurrency,
    hermes,
    logLevel: process.env.LOG_LEVEL ?? "info",
  };
}

export function isPathAllowed(config: Config, path: string): boolean {
  const abs = resolve(path);
  if (config.projects.some((p) => abs === p)) return true;
  // Any path at or under a dev root is allowed (switchable projects live there).
  return config.devRoots.some((root) => abs === root || abs.startsWith(root + "/"));
}

export interface DevProject {
  name: string;
  path: string;
}

/** Enumerate immediate subdirectories of configured dev roots (switchable projects). */
export function listDevProjects(config: Config): DevProject[] {
  const out: DevProject[] = [];
  for (const root of config.devRoots) {
    let entries: Dirent[];
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith(".")) continue;
      out.push({ name: e.name, path: resolve(root, e.name) });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
