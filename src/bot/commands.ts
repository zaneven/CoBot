import { InlineKeyboard, Keyboard, type Context } from "grammy";
import { mkdirSync, existsSync } from "node:fs";
import { execSync } from "node:child_process";
import type { Config, EngineBackend } from "../config.js";
import { isPathAllowed, listDevProjects, type DevProject } from "../config.js";
import type { Store, ApprovalMode } from "../store/db.js";
import type { Registry } from "../registry/registry.js";
import { describeWaitReason, parseWaitReason } from "../registry/concurrency.js";
import type { CronManager } from "../scheduler/cron.js";
import { listAgentSessions, listAllAgentSessions, findAgentSession, listAgentModels } from "../driver/index.js";
import { probeDshExecutable } from "../dsh/driver.js";
import type { SwitchableModels } from "../claude/models.js";
import { submitInteractive, resolveEngineModel } from "./runs.js";
import { dialogManager } from "./dialog.js";
import { runBotCtl, tailBotLog, type BotCtlAction } from "./ctl.js";
import { getSuggestion } from "./nextActions.js";
import { logger } from "../util/logger.js";
import { getVersion } from "../version.js";

/** Single source of truth for the bot's commands. Drives both the Telegram
 *  command menu (setMyCommands) and the /help text so they stay in sync. */
export interface BotCommandDef {
  command: string;
  usage: string; // shown in /help, e.g. "/project <name>"
  description: string; // shown in the Telegram menu and /help
}

export const BOT_COMMANDS: readonly BotCommandDef[] = [
  { command: "start", usage: "/start", description: "show the welcome / command list" },
  { command: "app", usage: "/app", description: "打开控制台（Telegram Mini App）" },
  { command: "engine", usage: "/engine [claude|opencode|agy|dsh|default]", description: "切换引擎（claude/agy/opencode/dsh）" },
  { command: "models", usage: "/models [<id>|off]", description: "切换模型（按钮选本机可用）" },
  { command: "projects", usage: "/projects", description: "list dev-root projects (tap to switch)" },
  { command: "project", usage: "/project <name>", description: "switch active project by name" },
  { command: "bind", usage: "/bind <path>", description: "bind to an explicit path" },
  { command: "unbind", usage: "/unbind", description: "unbind this chat from its project" },
  { command: "new", usage: "/new", description: "start a fresh session" },
  { command: "auto", usage: "/auto [off]", description: "persistent auto session mode" },
  { command: "sessions", usage: "/sessions [all]", description: "list agent sessions (tap to switch)" },
  { command: "switch", usage: "/switch <id>", description: "switch the active session by id" },
  { command: "stop", usage: "/stop", description: "interrupt the running task" },
  { command: "tasks", usage: "/tasks", description: "active + recent tasks" },
  { command: "queue", usage: "/queue", description: "show queued prompts" },
  { command: "drop", usage: "/drop", description: "clear queued prompts" },
  { command: "cron", usage: "/cron <5-field cron> | <prompt>", description: "schedule a task" },
  { command: "context", usage: "/context", description: "last turn's context window usage"},
  { command: "skills", usage: "/skills", description: "browse and select skills" },
  { command: "approve", usage: "/approve auto|interactive", description: "tool-call approval mode" },
  { command: "bot", usage: "/bot <start|stop|restart|status|install>", description: "control the bot (--watch for hot-reload)" },
  { command: "restart", usage: "/restart", description: "restart the bot (keeps current launch mode)" },
  { command: "version", usage: "/version", description: "show the running version" },
  { command: "help", usage: "/help", description: "show this help" },
];

const HELP =
  "CoBot - drive Claude Code from Telegram.\n\n" +
  BOT_COMMANDS.map((c) => `${c.usage} - ${c.description}`).join("\n") +
  "\n/cron list · /cron rm <id>\n" +
  "<text> - send a prompt to Claude Code (streams the reply)\n\n" +
  "First time: /projects";

function projectList(config: Config): string {
  const explicit = config.projects.length ? config.projects.map((p) => `• ${p}`).join("\n") : "(none)";
  const roots = config.devRoots.length ? config.devRoots.map((p) => `• ${p}/`).join("\n") : "(none)";
  return `Dev roots:\n${roots}\nExplicit:\n${explicit}`;
}

function truncate(s: string, n: number): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? one.slice(0, n - 1) + "…" : one;
}

/** Escape a string for safe inclusion inside Telegram HTML (<pre>/<code>). */
function escHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function relTime(ms: number): string {
  const diff = Date.now() - ms;
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

export async function handleStart(ctx: Context): Promise<void> {
  await ctx.reply(HELP, { reply_markup: buildActionKeyboard() });
}

export async function handleHelp(ctx: Context): Promise<void> {
  await ctx.reply(HELP, { reply_markup: buildActionKeyboard() });
}

/** /app - open the Telegram Mini App console. */
export async function handleApp(ctx: Context, config: Config): Promise<void> {
  if (!config.miniapp?.enabled || !config.miniapp.baseUrl) {
    await ctx.reply("未启用：在 config.yaml 的 miniapp.baseUrl 配置公网地址（如 https://cobot.example.com）后重启");
    return;
  }
  await ctx.reply("📱 控制台", {
    reply_markup: new InlineKeyboard().webApp("📱 打开控制台", `${config.miniapp.baseUrl}/app`),
  });
}

/** Human-readable elapsed time for /version: 42s · 17m · 3h12m · 2d5h. */
export function formatUptime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "";
  const total = Math.floor(seconds);
  if (total < 60) return `${total}s`;
  const mins = Math.floor(total / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return mins % 60 ? `${hours}h${mins % 60}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  return hours % 24 ? `${days}d${hours % 24}h` : `${days}d`;
}

/** /version — running build + runtime facts. Uptime is measured in-process
 *  (process.uptime()), so it needs no file and resets naturally on restart;
 *  the segment is omitted if the runtime cannot report it. */
export async function handleVersion(ctx: Context): Promise<void> {
  const version = getVersion();
  const parts = [version === "unknown" ? "CoBot (version unknown)" : `CoBot v${version}`, `Node ${process.version}`];
  const uptime = formatUptime(process.uptime());
  if (uptime) parts.push(`started ${uptime} ago`);
  await ctx.reply(parts.join(" · "));
}

// ── ReplyKeyboardMarkup — persistent quick-access bar ──────────────────

/** Build the persistent keyboard that sits above the text-input bar.
 *  Buttons show English labels; each maps to a keyword that is
 *  routed via `bot.hears(...)` in bot.ts. */
export function buildActionKeyboard(): Keyboard {
  return Keyboard.from([
    ["Projects", "Sessions", "New"],
    ["Engine", "Models", "Stop"],
    ["Queue", "Tasks"],
  ]).resized();
}

/** Grid layout for /projects: 5 rows × 2 columns = 10 per page. Pagination
 *  controls appear only when there is more than one page (i.e. > 10 projects). */
const PROJECTS_COLS = 2;
const PROJECTS_ROWS = 5;
const PROJECTS_PAGE_SIZE = PROJECTS_COLS * PROJECTS_ROWS;
/** Inline-button callback prefixes for /projects. `proj:` selects a project;
 *  `projpg:<page>` navigates pages (edits the keyboard); `projpi:<page>` is the
 *  page indicator (no-op, just answers the callback query - avoids a needless
 *  edit that Telegram would reject as "message is not modified"). */
const PROJPG_PREFIX = "projpg:";
const PROJPI_PREFIX = "projpi:";

function parsePage(s: string): number {
  const n = Number.parseInt(s, 10);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

/** Build the paginated inline keyboard for /projects. */
export function renderProjectsKeyboard(projects: DevProject[], current: string | null, page: number): InlineKeyboard {
  const totalPages = Math.max(1, Math.ceil(projects.length / PROJECTS_PAGE_SIZE));
  const safePage = Math.min(Math.max(0, page), totalPages - 1);
  const start = safePage * PROJECTS_PAGE_SIZE;
  const slice = projects.slice(start, start + PROJECTS_PAGE_SIZE);

  // Build the grid as a 2D button array and construct the keyboard from it, so
  // we never emit a trailing empty button row (the `.text().row()` builder
  // pattern leaves a trailing [] that Telegram rejects).
  type Btn = ReturnType<typeof InlineKeyboard.text>;
  const rows: Btn[][] = [];
  for (let i = 0; i < slice.length; i += PROJECTS_COLS) {
    rows.push(
      slice.slice(i, i + PROJECTS_COLS).map((p) =>
        InlineKeyboard.text(`${p.path === current ? "● " : ""}${p.name}`, `proj:${p.name}`),
      ),
    );
  }

  // Prev / page-indicator / Next row, only when paginating.
  if (totalPages > 1) {
    const nav: Btn[] = [];
    if (safePage > 0) nav.push(InlineKeyboard.text("⬅️", `${PROJPG_PREFIX}${safePage - 1}`));
    nav.push(InlineKeyboard.text(`${safePage + 1}/${totalPages}`, `${PROJPI_PREFIX}${safePage}`));
    if (safePage < totalPages - 1) nav.push(InlineKeyboard.text("➡️", `${PROJPG_PREFIX}${safePage + 1}`));
    rows.push(nav);
  }

  // "New project" row — always at the bottom.
  rows.push([InlineKeyboard.text("➕ 新建项目", "newproj")]);

  return new InlineKeyboard(rows);
}

// ── pending‑action state: per‑chat "we asked for a project name" ──────────

const pendingNewProject = new Map<number, true>();

export function isPendingNewProject(chatId: number): boolean {
  return pendingNewProject.has(chatId);
}

export function setPendingNewProject(chatId: number): void {
  pendingNewProject.set(chatId, true);
}

function consumePendingNewProject(chatId: number): boolean {
  return pendingNewProject.delete(chatId);
}

/** Callback: user tapped "➕ 新建项目". Ask them for the project name. */
export async function handleNewProjectClick(ctx: Context): Promise<void> {
  const chatId = ctx.chat?.id;
  if (!chatId) return;
  setPendingNewProject(chatId);
  await ctx.answerCallbackQuery({});
  await ctx.reply("📝 请输入项目名称（纯英文 + 连字符），例如 `my-new-bot`：");
}

/**
 * Called from handleNewProjectText when the user has confirmed a name for the new project.
 * Creates `<devRoot>/<name>`, runs `git init`, and binds the chat to it.
 */
async function handleNewProjectCreate(ctx: Context, config: Config, store: Store, name: string): Promise<void> {
  const chatId = ctx.chat?.id;
  if (!chatId) return;

  const trimmed = name.replace(/\s+/g, "-").replace(/[^a-zA-Z0-9_-]/g, "").replace(/^-+|-+$/g, "");
  if (!trimmed || trimmed.length < 2) {
    await ctx.reply("❌ 无效的项目名称。请输入至少2个字符的英文名称。");
    consumePendingNewProject(chatId);
    return;
  }

  // Use the first dev-root as the parent for new projects.
  const root = config.devRoots[0];
  if (!root) {
    await ctx.reply("❌ No dev roots configured. Set `devRoots` in config.yaml.");
    consumePendingNewProject(chatId);
    return;
  }

  const projectPath = `${root}/${trimmed}`;
  if (existsSync(projectPath)) {
    await ctx.reply(`❌ 目录已存在：${projectPath}`);
    consumePendingNewProject(chatId);
    return;
  }

  try {
    mkdirSync(projectPath, { recursive: true });
    execSync("git init", { cwd: projectPath, stdio: "ignore" });
  } catch (err) {
    logger.error({ err: String(err), path: projectPath }, "new project create failed");
    await ctx.reply(`❌ 创建项目失败：${err instanceof Error ? err.message : String(err)}`);
    consumePendingNewProject(chatId);
    return;
  }

  // The path is already accepted via its devRoot. Bind to it.
  store.upsertBinding(chatId, projectPath, null);

  await ctx.reply(`✅ 项目 ${trimmed} 创建完成（已 git init）\n${projectPath}`, {
    reply_markup: buildActionKeyboard(),
  });
  consumePendingNewProject(chatId);
}

/** /projects - list switchable projects under dev roots as inline buttons,
 *  paginated 5×2 with prev/next when there are more than 10. */
export async function handleProjects(ctx: Context, config: Config, store: Store): Promise<void> {
  const chatId = ctx.chat?.id;
  if (!chatId) return;
  const projects = listDevProjects(config);
  if (!projects.length) {
    await ctx.reply("No dev roots configured. Set `devRoots` in config.yaml (e.g. /Users/a1/Develop).");
    return;
  }
  const b = store.getBinding(chatId);
  const current = b?.projectPath ?? null;
  await ctx.reply("Projects (tap to switch):", { reply_markup: renderProjectsKeyboard(projects, current, 0) });
}

/** /project <name> - switch active project by name (basename under a dev root). */
export async function handleProject(ctx: Context, config: Config, store: Store): Promise<void> {
  const chatId = ctx.chat?.id;
  if (!chatId) return;
  const name = typeof ctx.match === "string" ? ctx.match.trim() : "";
  if (!name) {
    await ctx.reply("Usage: /project <name>\nList with /projects");
    return;
  }
  await switchProject(ctx, config, store, chatId, name);
}

/** Callback for inline `proj:<name>` buttons from /projects. */
export async function handleProjectCallback(ctx: Context, config: Config, store: Store): Promise<void> {
  const data = ctx.callbackQuery?.data ?? "";
  if (!data.startsWith("proj:")) return;
  const chatId = ctx.chat?.id;
  if (!chatId) return;
  const name = data.slice(5);
  await switchProject(ctx, config, store, chatId, name);
  // Refresh the keyboard so the ● moves to the newly-selected project (stay on
  // the page containing it, which is the one the user just tapped).
  const projects = listDevProjects(config);
  const idx = projects.findIndex((p) => p.name === name || p.name.toLowerCase() === name.toLowerCase());
  const page = idx >= 0 ? Math.floor(idx / PROJECTS_PAGE_SIZE) : 0;
  const current = store.getBinding(chatId)?.projectPath ?? null;
  try {
    await ctx.editMessageReplyMarkup({ reply_markup: renderProjectsKeyboard(projects, current, page) });
  } catch (err) {
    logger.debug({ err: String(err) }, "projects select refresh failed");
  }
  await ctx.answerCallbackQuery({ text: "switched project" });
}

/** Callback for inline `projpg:<page>` (prev/next) and `projpi:<page>` (page
 *  indicator) pagination buttons from /projects. */
export async function handleProjectPageCallback(ctx: Context, config: Config, store: Store): Promise<void> {
  const data = ctx.callbackQuery?.data ?? "";
  const chatId = ctx.chat?.id;
  if (!chatId) return;
  if (!data.startsWith(PROJPG_PREFIX) && !data.startsWith(PROJPI_PREFIX)) return;

  const projects = listDevProjects(config);
  const totalPages = Math.max(1, Math.ceil(projects.length / PROJECTS_PAGE_SIZE));
  const b = store.getBinding(chatId);
  const current = b?.projectPath ?? null;

  // Page indicator: no navigation, just acknowledge (avoids a redundant edit).
  if (data.startsWith(PROJPI_PREFIX)) {
    const p = Math.min(parsePage(data.slice(PROJPI_PREFIX.length)), totalPages - 1);
    await ctx.answerCallbackQuery({ text: `Page ${p + 1} / ${totalPages}` });
    return;
  }

  const page = Math.min(parsePage(data.slice(PROJPG_PREFIX.length)), totalPages - 1);
  try {
    await ctx.editMessageReplyMarkup({ reply_markup: renderProjectsKeyboard(projects, current, page) });
  } catch (err) {
    // message too old / deleted - can't swap the keyboard, but still ack the tap
    // so the user doesn't sit on a spinning loader.
    logger.debug({ err: String(err) }, "projects page nav edit failed");
  }
  await ctx.answerCallbackQuery({});
}

async function switchProject(ctx: Context, config: Config, store: Store, chatId: number, name: string): Promise<void> {
  const projects = listDevProjects(config);
  const found =
    projects.find((p) => p.name === name) ?? projects.find((p) => p.name.toLowerCase() === name.toLowerCase());
  if (!found) {
    await ctx.reply(`❌ Project not found: ${name}\nUse /projects to list.`);
    return;
  }
  // Switching cwd -> fresh session (the old session belongs to the previous project).
  store.upsertBinding(chatId, found.path, null);
  await ctx.reply(`📁 Project: ${found.name}\n${found.path}\nSession: fresh. Send a message (or /sessions to resume).`, {
    reply_markup: buildActionKeyboard(),
  });
}

export async function handleBind(ctx: Context, config: Config, store: Store): Promise<void> {
  const chatId = ctx.chat?.id;
  if (!chatId) return;
  const arg = typeof ctx.match === "string" ? ctx.match.trim() : "";
  if (!arg) {
    await ctx.reply(`Usage: /bind <path>\n\n${projectList(config)}`);
    return;
  }
  if (!isPathAllowed(config, arg)) {
    await ctx.reply(`❌ Not allowed.\n\n${projectList(config)}`);
    return;
  }
  store.upsertBinding(chatId, arg, null);
  await ctx.reply(`✅ Bound to ${arg}\nSession: fresh. Send a message to start.`, {
    reply_markup: buildActionKeyboard(),
  });
}

export async function handleUnbind(ctx: Context, store: Store): Promise<void> {
  const chatId = ctx.chat?.id;
  if (!chatId) return;
  store.clearBinding(chatId);
  await ctx.reply("🔓 Unbound. Use /projects or /bind to bind a project again.", {
    reply_markup: { remove_keyboard: true },
  });
}

export async function handleNew(ctx: Context, store: Store): Promise<void> {
  const chatId = ctx.chat?.id;
  if (!chatId) return;
  const b = store.getBinding(chatId);
  if (!b) {
    await ctx.reply("Pick a project first: /projects");
    return;
  }
  store.setSessionId(chatId, null);
  await ctx.reply(`🆕 Fresh session for ${b.projectPath}. Send your message.`, {
    reply_markup: buildActionKeyboard(),
  });
}

export async function handleStop(ctx: Context, registry: Registry): Promise<void> {
  const chatId = ctx.chat?.id;
  if (!chatId) return;
  const dropped = registry.dropQueue(chatId);
  if (registry.stop(chatId))
    await ctx.reply(`⏹ Interrupting current task${dropped ? ` · dropped ${dropped} queued` : ""}…`);
  else if (dropped) await ctx.reply(`🗑 Dropped ${dropped} queued prompt${dropped > 1 ? "s" : ""}.`);
  else await ctx.reply("Nothing is running.");
}

/** /queue - show the running task + queued prompts. */
export async function handleQueue(ctx: Context, registry: Registry): Promise<void> {
  const chatId = ctx.chat?.id;
  if (!chatId) return;
  const active = registry.get(chatId);
  const items = registry.queuedItems(chatId);
  if (!active && items.length === 0) {
    await ctx.reply("Queue is empty.");
    return;
  }
  const lines: string[] = [];
  if (active) lines.push(`▶️ running: ${truncate(active.displayText, 60)}`);
  const limit = registry.maxParallelTasks;
  items.forEach((it, i) => {
    const reason = parseWaitReason(it.waitReason);
    const suffix = reason
      ? ` — 等待原因：${describeWaitReason(reason, { limit, projectPath: it.projectPath ?? undefined })}`
      : "";
    lines.push(`${i + 1}. ${truncate(it.displayText, 60)}${suffix}`);
  });
  await ctx.reply(lines.join("\n"));
}

/** /drop - clear queued prompts (the running task keeps going; use /stop for that). */
export async function handleDrop(ctx: Context, registry: Registry): Promise<void> {
  const chatId = ctx.chat?.id;
  if (!chatId) return;
  const n = registry.dropQueue(chatId);
  await ctx.reply(n ? `🗑 Dropped ${n} queued prompt${n > 1 ? "s" : ""}.` : "Queue is already empty.");
}

export async function handleTasks(ctx: Context, store: Store, registry: Registry): Promise<void> {
  const chatId = ctx.chat?.id;
  if (!chatId) return;
  const binding = store.getBinding(chatId);
  const projectPath = binding?.projectPath;
  const active = registry.activeRuns().filter((r) => r.chatId === chatId && (!projectPath || r.projectPath === projectPath));
  const recent = store.listTasksByProject(chatId, projectPath).slice(0, 10);
  const emoji: Record<string, string> = { running: "▶️", done: "✅", aborted: "⏹", error: "❌" };
  const lines: string[] = [];
  if (!projectPath) {
    lines.push("⚠️ No project bound. Use /projects to pick one.");
  }
  if (active.length) {
    lines.push(`Active (${projectPath ? projectPath.split("/").pop() : "all"}):`);
    for (const r of active) {
      lines.push(`▶️ ${r.sessionId ? r.sessionId.slice(0, 8) : "fresh"} · ${r.engine ?? "claude"} · ${relTime(r.startedAt)}`);
    }
  }
  // Waiting prompts (M2): show one line per queued item with its recorded wait
  // reason, so a user can see why their task hasn't started.
  const queued = registry.queuedItems(chatId);
  if (queued.length) {
    lines.push(`Waiting (${queued.length}):`);
    const limit = registry.maxParallelTasks;
    for (const it of queued) {
      const reason = parseWaitReason(it.waitReason);
      const suffix = reason ? ` — 等待原因：${describeWaitReason(reason, { limit, projectPath: it.projectPath ?? undefined })}` : "";
      lines.push(`⏳ ${truncate(it.displayText, 50)}${suffix}`);
    }
  }
  if (recent.length) {
    lines.push(`Recent${projectPath ? ` (${projectPath.split("/").pop()})` : ""}:`);
    for (const t of recent) {
      const projLabel = projectPath ? "" : ` · ${t.projectPath.split("/").pop()}`;
      lines.push(`${emoji[t.status] ?? "•"} ${t.status} · ${truncate(t.prompt, 50)}${projLabel} · ${t.engine ?? "claude"} · ${relTime(t.startedAt)}`);
    }
  }
  if (!active.length && !recent.length) {
    lines.push("No tasks yet.");
  }
  await ctx.reply(lines.join("\n"));
}

export async function handleText(ctx: Context, config: Config, store: Store, registry: Registry): Promise<void> {
  const chatId = ctx.chat?.id;
  const text = ctx.message?.text;
  if (!chatId || !text) return;

  // AskUserQuestion freeform ("Other") reply: if a dialog is armed for this
  // chat, the next plain-text message becomes the answer instead of a prompt.
  if (await dialogManager.handleTextReply(chatId, text, ctx.api)) return;

  // Pending "new project" name → intercept before Claude Code.
  if (pendingNewProject.has(chatId)) {
    await handleNewProjectCreate(ctx, config, store, text);
    return;
  }

  const binding = store.getBinding(chatId);
  if (!binding) {
    // A bot can ship a default project (telegram.bots[].defaultProject): bind
    // it lazily on the chat's first message so the preset sticks like /bind.
    if (registry.defaults.projectPath) {
      store.upsertBinding(chatId, registry.defaults.projectPath, null);
    } else {
      await ctx.reply("No project selected. Use /projects to pick one.");
      return;
    }
  }
  // dsh with no model for this chat: tell the user which models the local dsh
  // web service offers and let them pick — fire-and-forget, so the task below
  // starts immediately with the runtime default and never waits on discovery.
  const { engine, model } = resolveEngineModel(store, config, chatId, registry.botId, registry.defaults);
  if (engine === "dsh" && !model) {
    void promptDshModelChoice({ api: ctx.api, chatId, config, store });
  }
  // Non-blocking: runs now if idle, else enqueues. grammY's update loop isn't
  // held, so /stop and /queue stay responsive while a task streams.
  submitInteractive({ api: ctx.api, chatId, prompt: { text }, displayText: text, config, registry, store });
}

// ── dsh: "no model specified" prompt ────────────────────────────────────

/** Don't re-prompt on every message; one nudge per chat per window is enough. */
const DSH_MODEL_PROMPT_TTL_MS = 10 * 60 * 1000;
const dshModelPromptedAt = new Map<number, number>();

/** Test seam: forget which chats were nudged. */
export function resetDshModelPromptThrottle(): void {
  dshModelPromptedAt.clear();
}

/** Pure throttle decision: prompt only for dsh with no model, once per window. */
export function shouldPromptDshModel(opts: {
  engine: EngineBackend;
  model: string | undefined;
  lastPromptedAt: number | undefined;
  now: number;
}): boolean {
  if (opts.engine !== "dsh" || opts.model) return false;
  return opts.lastPromptedAt === undefined || opts.now - opts.lastPromptedAt >= DSH_MODEL_PROMPT_TTL_MS;
}

/** One line naming the discovery layer that produced `models`. */
export function dshModelSourceLine(source: string | undefined): string {
  if (source === "acp") return "本地 dsh web 不可用，以下是从 dsh 运行时（ACP）获取的模型：";
  if (source === "static") return "本地 dsh web 与运行时均不可用，以下是配置里 curated 的模型：";
  return "以下是本地 dsh web 当前可用的模型：";
}

/** Build the nudge text; `models` empty + `error` set = discovery failed. */
export function dshModelPromptText(models: string[], note: string, error?: string, source?: string): string {
  if (error) {
    return (
      `⚠️ 未指定模型，且无法获取本地 dsh web 的模型列表（${error}）。\n` +
      `本条任务将按 dsh 运行时默认模型继续跑，不会卡住。\n` +
      `可用 /models <模型ID> 手动指定；/models 可查看当前列表。`
    );
  }
  if (!models.length) {
    return `⚠️ 未指定模型，本地 dsh web 也没有可选的模型。本条任务将按 dsh 运行时默认继续；可用 /models <模型ID> 手动指定。`;
  }
  return (
    `🧠 未指定模型：本 chat 还没选模型，本条任务先用 dsh 运行时默认跑。\n` +
    `${dshModelSourceLine(source)}点按钮切换（下一条任务生效），或直接 /models <模型ID>。\n` +
    `${note}`
  );
}

/**
 * Send the dsh "no model" nudge with the shared /models keyboard. Discovery is
 * best-effort: any failure is reported in one line and the task is untouched.
 */
async function promptDshModelChoice(opts: {
  api: Context["api"];
  chatId: number;
  config: Config;
  store: Store;
}): Promise<void> {
  const { api, chatId, config, store } = opts;
  const now = Date.now();
  if (!shouldPromptDshModel({ engine: "dsh", model: undefined, lastPromptedAt: dshModelPromptedAt.get(chatId), now })) return;
  dshModelPromptedAt.set(chatId, now);

  let models: string[] = [];
  let note = "";
  let source: string | undefined;
  let error: string | undefined;
  try {
    const discovered = await listAgentModels(config, "dsh");
    models = discovered.models;
    note = discovered.note;
    source = discovered.source;
  } catch (err) {
    error = String(err instanceof Error ? err.message : err).split("\n")[0]!.slice(0, 120);
  }
  if (!error && !models.length) error = "dsh 未返回任何模型";

  try {
    const text = dshModelPromptText(models, note, error, source);
    if (models.length) {
      await api.sendMessage(chatId, text, { reply_markup: renderModelsKeyboard(models, store.getBinding(chatId)?.model ?? null) });
    } else {
      await api.sendMessage(chatId, text);
    }
  } catch (err) {
    logger.debug({ err: String(err) }, "dsh model prompt send failed");
  }
}

/**
 * /sessions [all] - list agent sessions for the bound project (or across
 * all projects with `all`), as inline buttons. Tapping a button switches to it.
 */
export async function handleSessions(ctx: Context, config: Config, store: Store): Promise<void> {
  const chatId = ctx.chat?.id;
  if (!chatId) return;
  const b = store.getBinding(chatId);
  const engine = b?.engine ?? config.backend;
  const wantAll = (typeof ctx.match === "string" ? ctx.match.trim() : "") === "all";
  if (!b && !wantAll) {
    await ctx.reply("Pick a project first: /projects\n(or use /sessions all)");
    return;
  }
  const sessions = wantAll ? await listAllAgentSessions(engine, 20) : await listAgentSessions(b!.projectPath, engine, 20);
  if (!sessions.length) {
    await ctx.reply(wantAll ? `No ${engine} sessions found.` : `No ${engine} sessions found for ${b!.projectPath}`);
    return;
  }
  const current = b?.sessionId ?? null;
  const kb = new InlineKeyboard();
  for (const s of sessions) {
    const mark = s.sessionId === current ? "● " : "";
    const label = `${mark}${truncate(s.summary, 48)} · ${relTime(s.lastModified)} · ${s.sessionId.slice(0, 6)}`;
    kb.text(label, `sw:${s.sessionId}`).row();
  }
  await ctx.reply(`${wantAll ? "All sessions" : `Sessions in ${b!.projectPath}`} [${engine}] (tap to switch):`, {
    reply_markup: kb,
  });
}

/** /switch <session-id> - switch the chat's active session by id. */
export async function handleSwitch(ctx: Context, config: Config, store: Store): Promise<void> {
  const chatId = ctx.chat?.id;
  if (!chatId) return;
  const arg = typeof ctx.match === "string" ? ctx.match.trim() : "";
  if (!arg) {
    await ctx.reply("Usage: /switch <session-id>\nList with /sessions");
    return;
  }
  await switchTo(ctx, config, store, chatId, arg);
}

/** Callback handler for inline `sw:<sessionId>` buttons from /sessions. */
export async function handleSwitchCallback(ctx: Context, config: Config, store: Store): Promise<void> {
  const data = ctx.callbackQuery?.data ?? "";
  if (!data.startsWith("sw:")) return;
  const chatId = ctx.chat?.id;
  if (!chatId) return;
  const id = data.slice(3);
  await switchTo(ctx, config, store, chatId, id);
  await ctx.answerCallbackQuery({ text: "switched" });
}

async function switchTo(ctx: Context, config: Config, store: Store, chatId: number, sessionId: string): Promise<void> {
  const b = store.getBinding(chatId);
  const engine = b?.engine ?? config.backend;
  const info = await findAgentSession(sessionId, engine);
  if (!info) {
    await ctx.reply(`❌ Session not found: ${sessionId}`);
    return;
  }
  if (!b) {
    await ctx.reply("Pick a project first: /projects");
    return;
  }
  store.setSessionId(chatId, sessionId);
  await ctx.reply(`🔁 Switched to ${sessionId.slice(0, 8)}…\n${truncate(info.summary, 200)}`, {
    reply_markup: buildActionKeyboard(),
  });
}

// ── /engine command — switch between Claude Code and OpenCode ──────────

export const ENGINE_CB_PREFIX = "engine:";

export function renderEngineKeyboard(current: EngineBackend | null, globalDefault: EngineBackend): InlineKeyboard {
  const effective = current ?? globalDefault;
  const isClaude = effective === "claude";
  const isOpenCode = effective === "opencode";
  const isAGy = effective === "agy";
  const isDsh = effective === "dsh";
  const isDefault = current === null;

  const kb = new InlineKeyboard();
  kb.text(`${isClaude ? "✅ " : ""}Claude Code`, `${ENGINE_CB_PREFIX}claude`).row();
  kb.text(`${isOpenCode ? "✅ " : ""}OpenCode`, `${ENGINE_CB_PREFIX}opencode`).row();
  kb.text(`${isAGy ? "✅ " : ""}Antigravity CLI`, `${ENGINE_CB_PREFIX}agy`).row();
  kb.text(`${isDsh ? "✅ " : ""}DeepSeek Harness`, `${ENGINE_CB_PREFIX}dsh`).row();
  kb.text(`${isDefault ? "● " : ""}跟随全局默认 (${globalDefault})`, `${ENGINE_CB_PREFIX}default`).row();
  return kb;
}

export function engineStatusText(selected: EngineBackend | null, globalDefault: EngineBackend): string {
  const effective = selected ?? globalDefault;
  const tag = selected === null ? `默认 (${globalDefault})` : selected;
  // dsh runs a sandboxed runtime with no images and block-at-a-time streaming;
  // say so up front so a surprising silence/format is never mistaken for a hang.
  const dshHint =
    effective === "dsh"
      ? "\nℹ️ DeepSeek Harness 走 ACP 常驻运行时：文本按块输出（非逐字流式），不支持图片/PDF，工具写操作受 sandbox 预设约束。"
      : "";
  return `⚙️ 当前驱动引擎: <b>${tag}</b>\n(生效引擎: <code>${effective}</code>)${dshHint}\n\n点击下方按钮切换当前会话所使用的 AI 编程驱动:`;
}

/** /engine [claude|opencode|default] - view or switch the chat's AI engine. */
export async function handleEngine(ctx: Context, config: Config, store: Store): Promise<void> {
  const chatId = ctx.chat?.id;
  if (!chatId) return;
  const arg = (typeof ctx.match === "string" ? ctx.match.trim().toLowerCase() : "");
  const current = store.getBinding(chatId)?.engine ?? null;

  if (!arg) {
    await ctx.reply(engineStatusText(current, config.backend), {
      parse_mode: "HTML",
      reply_markup: renderEngineKeyboard(current, config.backend),
    });
    return;
  }

  if (!store.getBinding(chatId)) {
    await ctx.reply("先选择项目: /projects");
    return;
  }

  if (arg === "default" || arg === "off" || arg === "默认") {
    store.setEngine(chatId, null);
    store.setSessionId(chatId, null);
    await ctx.reply(engineStatusText(null, config.backend), {
      parse_mode: "HTML",
      reply_markup: renderEngineKeyboard(null, config.backend),
    });
    return;
  }

  if (arg === "claude" || arg === "opencode" || arg === "agy" || arg === "dsh") {
    store.setEngine(chatId, arg as EngineBackend);
    store.setSessionId(chatId, null);
    // Switching TO dsh warns immediately when the CLI is missing — better than
    // the user discovering it as a failed task a minute later.
    let availability = "";
    if (arg === "dsh") {
      const ok = await probeDshExecutable(config.dsh?.path);
      availability = ok
        ? "\n✅ 已检测到 dsh CLI。"
        : "\n⚠️ 未检测到 dsh CLI：请先安装 `@deepseek-ai/dsh`（npm i -g @deepseek-ai/dsh），或在 dsh.path / DSH_PATH 指定路径。";
    }
    await ctx.reply(engineStatusText(arg as EngineBackend, config.backend) + availability, {
      parse_mode: "HTML",
      reply_markup: renderEngineKeyboard(arg as EngineBackend, config.backend),
    });
    return;
  }

  await ctx.reply("用法: /engine [claude|opencode|agy|dsh|default]");
}

/** Callback for inline `engine:<engine>` buttons. */
export async function handleEngineCallback(ctx: Context, config: Config, store: Store): Promise<void> {
  const data = ctx.callbackQuery?.data ?? "";
  if (!data.startsWith(ENGINE_CB_PREFIX)) {
    await ctx.answerCallbackQuery();
    return;
  }
  const chatId = ctx.chat?.id;
  if (!chatId) {
    await ctx.answerCallbackQuery();
    return;
  }
  if (!store.getBinding(chatId)) {
    await ctx.answerCallbackQuery({ text: "请先 /projects 选择项目" });
    return;
  }

  const target = data.slice(ENGINE_CB_PREFIX.length);
  let newEngine: EngineBackend | null = null;
  if (target === "claude" || target === "opencode" || target === "agy" || target === "dsh") {
    newEngine = target as EngineBackend;
  }

  store.setEngine(chatId, newEngine);
  // Reset session when switching engine
  store.setSessionId(chatId, null);

  try {
    await ctx.editMessageText(engineStatusText(newEngine, config.backend), {
      parse_mode: "HTML",
      reply_markup: renderEngineKeyboard(newEngine, config.backend),
    });
  } catch (err) {
    logger.debug({ err: String(err) }, "engine status edit failed");
  }

  await ctx.answerCallbackQuery({
    text: newEngine ? `已切换到 ${newEngine}` : `已恢复全局默认 (${config.backend})`,
  });
}

/** /cron - manage scheduled Claude Code tasks. */
export async function handleCron(ctx: Context, store: Store, cron: CronManager): Promise<void> {
  const chatId = ctx.chat?.id;
  if (!chatId) return;
  const match = typeof ctx.match === "string" ? ctx.match.trim() : "";

  if (!match || match === "list") {
    const jobs = cron.list(chatId);
    if (!jobs.length) {
      await ctx.reply("No cron jobs.\nUsage: /cron <5-field cron> | <prompt>");
      return;
    }
    const lines = jobs.map((j) => {
      const last = j.lastRunAt ? relTime(j.lastRunAt) : "never";
      const state = j.enabled ? "" : "[disabled] ";
      return `${state}${j.id.slice(0, 8)} · ${j.schedule} · ${truncate(j.prompt, 40)} · last: ${last}`;
    });
    await ctx.reply(lines.join("\n"));
    return;
  }

  if (match.startsWith("rm ")) {
    const id = match.slice(3).trim();
    await ctx.reply(cron.remove(chatId, id) ? `🗑 Removed ${id.slice(0, 8)}` : "Not found");
    return;
  }

  if (match.startsWith("enable ")) {
    const id = match.slice(7).trim();
    await ctx.reply(cron.enable(id) ? `✅ Cron ${id.slice(0, 8)} re-enabled.` : "Not found");
    return;
  }

  if (match.startsWith("disable ")) {
    const id = match.slice(8).trim();
    await ctx.reply(cron.disable(id) ? `⏸ Cron ${id.slice(0, 8)} disabled.` : "Not found");
    return;
  }

  const b = store.getBinding(chatId);
  if (!b) {
    await ctx.reply("Pick a project first: /projects");
    return;
  }
  const sep = match.indexOf("|");
  if (sep < 0) {
    await ctx.reply("Usage: /cron <5-field cron> | <prompt>\nAlso: /cron list, /cron rm <id>");
    return;
  }
  const schedule = match.slice(0, sep).trim();
  const prompt = match.slice(sep + 1).trim();
  if (!cron.validate(schedule)) {
    await ctx.reply(`❌ Invalid cron schedule: ${schedule}`);
    return;
  }
  if (!prompt) {
    await ctx.reply("❌ Empty prompt.");
    return;
  }
  const job = cron.add(chatId, b.projectPath, schedule, prompt);
  logger.info({ chatId, jobId: job.id, schedule }, "cron job added");
  await ctx.reply(`✅ Scheduled (${job.id.slice(0, 8)})\n${schedule}\n${truncate(prompt, 120)}`);
}

/** /context — show the last turn's context-window usage %. Reads from the
 *  in‑memory registry (set on each completed task), so it is reset on restart. */
export async function handleContext(ctx: Context, registry: Registry): Promise<void> {
  const chatId = ctx.chat?.id;
  if (!chatId) return;
  const pct = registry.getContextUsage(chatId);
  if (pct === undefined) {
    await ctx.reply("No context usage yet. Run a task first.");
    return;
  }
  const bar = contextBar(pct);
  await ctx.reply(`📊 Context: ${pct}%\n${bar}`);
}

/** Build a segmented bar: 10 blocks, filled proportionally. */
function contextBar(pct: number): string {
  const n = Math.round(Math.min(pct, 100) / 10);
  return "█".repeat(n) + "░".repeat(10 - n) + ` ${pct}%`;
}

/** Skill definition: name + short description. Descriptions are read from the
 *  YAML frontmatter of ~/.claude/skills/<name>/SKILL.md at bot startup. */
export interface SkillDef {
  name: string;
  desc: string;
  category: string;
}

/** Skill registry, grouped by category for the /skills keyboard. Section order
 *  controls the split point in the paginated grid. */
const SKILLS: readonly SkillDef[] = [
  // ── arkcli — volcengine ARK platform ──
  { name: "arkcli-chat", desc: "对话/推理 · 多模态, 流式, reasoning", category: "arkcli" },
  { name: "arkcli-gen", desc: "图片/视频生成 · seedream/seedance", category: "arkcli" },
  { name: "arkcli-understand", desc: "多模态理解 · OCR, ASR, 视频总结, 字幕", category: "arkcli" },
  { name: "arkcli-deploy", desc: "创建推理接入点 (Endpoint)", category: "arkcli" },
  { name: "arkcli-models", desc: "查询公共基础模型", category: "arkcli" },
  { name: "arkcli-custommodel", desc: "自定义模型仓库管理", category: "arkcli" },
  { name: "arkcli-train-finetune", desc: "模型精调训练", category: "arkcli" },
  { name: "arkcli-onboard", desc: "端到端接入向导", category: "arkcli" },
  { name: "arkcli-doctor", desc: "诊断 · 报错,资源,配额,指标", category: "arkcli" },
  { name: "arkcli-usage", desc: "用量查询 · Token / 请求数", category: "arkcli" },
  { name: "arkcli-billing", desc: "拆分账单 · 结算金额", category: "arkcli" },
  { name: "arkcli-pricing", desc: "模型单价 (含折扣)", category: "arkcli" },
  { name: "arkcli-plans", desc: "套餐管理 · API Key · 席位", category: "arkcli" },
  { name: "arkcli-profile", desc: "profile 切面管理", category: "arkcli" },
  { name: "arkcli-resources", desc: "看接入点/模型资源", category: "arkcli" },
  { name: "arkcli-auth", desc: "认证管理 · 登录, API Key", category: "arkcli" },
  { name: "arkcli-config", desc: "本地配置", category: "arkcli" },
  { name: "arkcli-connect", desc: "安装 skills 到本机 AI Agent", category: "arkcli" },
  { name: "arkcli-helper", desc: "配 AI Agent / MCP / 豆包搜索", category: "arkcli" },
  { name: "arkcli-managed-agent", desc: "ARK Managed Agent", category: "arkcli" },
  { name: "arkcli-infer-endpoint", desc: "已建端点管理 · 启停/更新", category: "arkcli" },
  { name: "arkcli-api-explorer", desc: "Raw API 兜底", category: "arkcli" },
  { name: "arkcli-code-example", desc: "生成 SDK/curl 调用示例", category: "arkcli" },

  // ── search ──
  { name: "byted-web-search", desc: "豆包搜索 · 联网搜索/网页/图片", category: "搜索" },

  // ── tools ──
  { name: "dataviz", desc: "图表/dashboard 可视化", category: "工具" },
  { name: "review", desc: "代码审查 (PR or diff)", category: "工具" },
  { name: "simplify", desc: "代码简化/重构", category: "工具" },

  // ── config ──
  { name: "claude-api", desc: "Claude API / SDK 参考", category: "API" },

  // ── CoBot agents ──
  { name: "cobot-architect", desc: "CoBot 架构设计", category: "CoBot" },
  { name: "cobot-debug", desc: "CoBot 故障排查", category: "CoBot" },
  { name: "cobot-review", desc: "CoBot 代码审查", category: "CoBot" },
];

// Group skills by category: each block has a header row + one row per skill

const SKILLS_PER_PAGE = 12;
const SK_PAGE_CB = "skp:";

/** Build the paginated inline keyboard for /skills. Each skill button opens an
 *  inline query (switchInlineCurrent) with the skill trigger pre‑filled.
 *  Pagination row uses prev / indicator / next like /projects. */
export function renderSkillsKeyboard(page: number): InlineKeyboard {
  const totalPages = Math.max(1, Math.ceil(SKILLS.length / SKILLS_PER_PAGE));
  const safePage = Math.min(Math.max(0, page), totalPages - 1);
  const slice = SKILLS.slice(safePage * SKILLS_PER_PAGE, (safePage + 1) * SKILLS_PER_PAGE);

  const kb = new InlineKeyboard();
  for (const s of slice) {
    kb.switchInlineCurrent(`${s.name} — ${s.desc}`, s.name).row();
  }

  // Navigation row (same layout as /projects)
  if (totalPages > 1) {
    type Btn = ReturnType<typeof InlineKeyboard.text>;
    const nav: Btn[] = [];
    if (safePage > 0) nav.push(InlineKeyboard.text("⬅️", `${SK_PAGE_CB}${safePage - 1}`));
    nav.push(InlineKeyboard.text(`${safePage + 1}/${totalPages}`, `${SK_PAGE_CB}${safePage}`));
    if (safePage < totalPages - 1) nav.push(InlineKeyboard.text("➡️", `${SK_PAGE_CB}${safePage + 1}`));
    kb.row(...nav);
  }

  return kb;
}

/** /skills — paginated inline keyboard. Tap a skill to open inline query mode. */
export async function handleSkills(ctx: Context): Promise<void> {
  await ctx.reply("Skills (tap to fill the input bar, then type your query):", {
    reply_markup: renderSkillsKeyboard(0),
  });
}

/** Callback handler for /skills page navigation (prev/next). */
export async function handleSkillsPage(ctx: Context): Promise<void> {
  const data = ctx.callbackQuery?.data ?? "";
  if (!data.startsWith(SK_PAGE_CB)) return;
  const page = parseInt(data.slice(SK_PAGE_CB.length), 10) || 0;
  try {
    await ctx.editMessageReplyMarkup({ reply_markup: renderSkillsKeyboard(page) });
  } catch (err) {
    logger.debug({ err: String(err) }, "skills page nav edit failed");
  }
  await ctx.answerCallbackQuery({});
}

// ── /models — per-chat Claude model picker ──────────────────────────────

/** Callback data for the "default" (clear per-chat override) button. Deliberately
 *  non-numeric so it can never collide with an index into the models list. */
const MODEL_DEFAULT_CB = "__default__";
/** Inline-button callback prefix for /models (`model:<id>` with the model id
 *  embedded, `model:i:<n>` as an index fallback, or `model:__default__`).
 *  Distinct from every other callback prefix; wired in bot.ts via /^model:/. */
const MODEL_CB_PREFIX = "model:";

/** Telegram caps callback_data at 64 bytes. Embed the model id directly when
 *  it fits (immune to list drift between render and tap); otherwise fall back
 *  to an index into the merged pick list, refetched at tap time. */
function modelCbData(model: string, index: number): string {
  return `model:${model.length <= 64 - MODEL_CB_PREFIX.length ? model : `i:${index}`}`;
}

/** Inline keyboard for /models: one button per switchable model (merged config
 *  + live CLI discovery), the current pick highlighted with ✅, and a bottom
 *  "default" row that clears the per-chat override. */
export function renderModelsKeyboard(models: string[], current: string | null): InlineKeyboard {
  const kb = new InlineKeyboard();
  models.forEach((m, i) => {
    kb.text(`${m === current ? "✅ " : ""}${truncate(m, 60)}`, modelCbData(m, i)).row();
  });
  const defLbl = current === null ? "✅ 默认 (跟随配置)" : "⚪ 默认 (跟随配置)";
  return kb.text(defLbl, `${MODEL_CB_PREFIX}${MODEL_DEFAULT_CB}`);
}

/** Status text for /models and its callback edits. `discovered` carries the
 *  live CLI list metadata (default model + how the list was obtained). */
function modelStatusText(
  selected: string | null,
  engine: EngineBackend,
  configModel: string | undefined,
  discovered: SwitchableModels | undefined,
): string {
  const selTxt = selected ?? "默认（不指定）";
  const globTxt = configModel ?? "(未设置)";
  return (
    `🧠 模型选择\n` +
    `• 当前引擎: ${engine}\n` +
    `• 当前会话: ${selTxt}\n` +
    `• 全局配置: ${globTxt}\n` +
    (discovered?.defaultModel ? `• CLI 默认 (default): ${discovered.defaultModel}\n` : "") +
    `\n生效规则: 会话选择 > 全局配置 > 引擎默认\n` +
    (discovered ? `${discovered.note}\n` : "") +
    `点按钮切换；「默认」清除会话选择；或 /models <模型ID> 直接设置。`
  );
}

/**
 * /models — view or set the per-chat model for the chat's active engine.
 *
 *   /models            → show the current selection + button picker (the list
 *                        merges the engine's config list with its live CLI
 *                        model discovery)
 *   /models <id>       → set the model (any id the engine/gateway accepts)
 *   /models off|default→ clear the pick (follow global config / engine default)
 *
 * The selection persists on the binding (like /approve's mode) and applies to
 * the next dispatched task, including queued and cron runs for this chat.
 */
export async function handleModels(
  ctx: Context,
  config: Config,
  store: Store,
  lister: (config: Config, engine: EngineBackend) => Promise<SwitchableModels> = listAgentModels,
): Promise<void> {
  const chatId = ctx.chat?.id;
  if (!chatId) return;
  const arg = (typeof ctx.match === "string" ? ctx.match.trim() : "");
  const binding = store.getBinding(chatId);
  const current = binding?.model ?? null;
  // The pick list (and the fallback default) follows the chat's active engine.
  const engine = binding?.engine ?? config.backend;

  // No arg → status + button picker (viewing works without a bound project).
  if (!arg) {
    const discovered = await lister(config, engine);
    await ctx.reply(modelStatusText(current, engine, engineDefaultModel(config, engine), discovered), {
      reply_markup: renderModelsKeyboard(discovered.models, current),
    });
    return;
  }

  // Setting requires a binding — the pick lives on it.
  if (!binding) {
    await ctx.reply("先选择项目: /projects");
    return;
  }

  const lower = arg.toLowerCase();
  if (lower === "off" || lower === "default" || arg === "默认") {
    store.setModel(chatId, null);
    const discovered = await lister(config, engine);
    await ctx.reply(modelStatusText(null, engine, engineDefaultModel(config, engine), discovered), {
      reply_markup: renderModelsKeyboard(discovered.models, null),
    });
    return;
  }

  store.setModel(chatId, arg);
  const discovered = await lister(config, engine);
  await ctx.reply(modelStatusText(arg, engine, engineDefaultModel(config, engine), discovered), {
    reply_markup: renderModelsKeyboard(discovered.models, arg),
  });
}

/** The engine-specific config default a chat falls back to when it has no
 *  /models pick — mirrors runTurn's model resolution. */
function engineDefaultModel(config: Config, engine: EngineBackend): string | undefined {
  if (engine === "opencode") return config.opencode?.model;
  if (engine === "agy") return config.agy?.model;
  if (engine === "dsh") return config.dsh?.model;
  return config.claude.model;
}

/** Refresh an already-sent /models status message after a button tap. */
async function editModelStatus(ctx: Context, config: Config, engine: EngineBackend, selected: string | null, discovered: SwitchableModels): Promise<void> {
  try {
    await ctx.editMessageText(modelStatusText(selected, engine, engineDefaultModel(config, engine), discovered), {
      reply_markup: renderModelsKeyboard(discovered.models, selected),
    });
  } catch (err) {
    logger.debug({ err: String(err) }, "models status edit failed");
  }
}

/** Callback for inline `model:<id>` / `model:i:<n>` / `model:__default__`
 *  buttons. Switches the chat's model and refreshes the keyboard so the ✅
 *  marker moves. */
export async function handleModelCallback(
  ctx: Context,
  config: Config,
  store: Store,
  lister: (config: Config, engine: EngineBackend) => Promise<SwitchableModels> = listAgentModels,
): Promise<void> {
  const data = ctx.callbackQuery?.data ?? "";
  if (!data.startsWith(MODEL_CB_PREFIX)) {
    await ctx.answerCallbackQuery();
    return;
  }
  const chatId = ctx.chat?.id;
  if (!chatId) {
    await ctx.answerCallbackQuery();
    return;
  }
  const binding = store.getBinding(chatId);
  if (!binding) {
    await ctx.answerCallbackQuery({ text: "请先 /projects 选择项目" });
    return;
  }
  const engine = binding.engine ?? config.backend;

  const key = data.slice(MODEL_CB_PREFIX.length);
  if (key === MODEL_DEFAULT_CB) {
    store.setModel(chatId, null);
    const discovered = await lister(config, engine);
    await editModelStatus(ctx, config, engine, null, discovered);
    await ctx.answerCallbackQuery({ text: "已恢复默认" });
    return;
  }

  // Index fallback for ids too long to embed in callback_data: resolve against
  // the merged list refetched at tap time. A stale index (the CLI list changed
  // since render) answers gracefully instead of selecting the wrong model.
  const idxMatch = /^i:(\d+)$/.exec(key);
  if (idxMatch) {
    const discovered = await lister(config, engine);
    const idx = Number(idxMatch[1]);
    if (idx >= discovered.models.length) {
      await ctx.answerCallbackQuery({ text: "该选项已失效，请重新 /models" });
      return;
    }
    const model = discovered.models[idx]!;
    store.setModel(chatId, model);
    await editModelStatus(ctx, config, engine, model, discovered);
    await ctx.answerCallbackQuery({ text: `已切换为 ${model}` });
    return;
  }

  // Embedded id — set it directly (no list lookup needed for the selection).
  store.setModel(chatId, key);
  const discovered = await lister(config, engine);
  await editModelStatus(ctx, config, engine, key, discovered);
  await ctx.answerCallbackQuery({ text: `已切换为 ${key}` });
}

/** /auto [off] — toggle persistent auto‑session mode. Stays active until /auto off or restart. */
export async function handleAuto(ctx: Context, config: Config, store: Store, registry: Registry): Promise<void> {
  const chatId = ctx.chat?.id;
  if (!chatId) return;
  const match = (typeof ctx.match === "string" ? ctx.match.trim() : "").toLowerCase();

  if (match === "off") {
    registry.setAuto(chatId, false);
    await ctx.reply("🤖 Auto mode off. The session is still active — /new to reset.", {
      reply_markup: buildActionKeyboard(),
    });
    return;
  }

  const b = store.getBinding(chatId);
  if (!b) {
    await ctx.reply("Pick a project first: /projects");
    return;
  }
  registry.setAuto(chatId, true);
  // Fresh session for the auto session.
  store.setSessionId(chatId, null);
  await ctx.reply(`🤖 Auto mode ON — session stays live.\nProject: ${b.projectPath}\nSend a message to start.`, {
    reply_markup: buildActionKeyboard(),
  });
}

/**
 * /approve [auto|interactive|list|clear <tool|all>]
 *
 * Tool-call approval mode for this chat. "interactive" prompts before mutating
 * tools (read-only tools skip the prompt); "auto" headless-approves everything.
 * "always allow" rules (set via the ⭐ button) persist in SQLite and are listed
 * here. Mode persists on the binding.
 *
 * With no argument (or `list`) the command renders an inline keyboard showing
 * the current mode — tap a button to switch (see `handleApproveModeCallback`).
 */
export async function handleApprove(ctx: Context, store: Store): Promise<void> {
  const chatId = ctx.chat?.id;
  if (!chatId) return;
  const arg = (typeof ctx.match === "string" ? ctx.match.trim().toLowerCase() : "");

  // No arg / "list" → show current mode + a toggle keyboard.
  if (arg === "" || arg === "list") {
    const b = store.getBinding(chatId);
    const mode = b?.approvalMode ?? "auto";
    const rules = store.listAlwaysAllow(chatId);
    await ctx.reply(approvalStatusText(mode, rules), { reply_markup: renderApprovalKeyboard(mode) });
    return;
  }

  const b = store.getBinding(chatId);
  if (!b) {
    await ctx.reply("先选择项目: /projects");
    return;
  }

  if (arg === "auto" || arg === "interactive") {
    store.setApprovalMode(chatId, arg);
    const rules = store.listAlwaysAllow(chatId);
    await ctx.reply(approvalStatusText(arg, rules), { reply_markup: renderApprovalKeyboard(arg) });
    return;
  }

  if (arg === "clear" || arg.startsWith("clear ")) {
    const tool = arg === "clear" ? "all" : arg.slice("clear ".length).trim();
    if (tool === "all") {
      const n = store.clearAlwaysAllow(chatId);
      await ctx.reply(`🧹 清除 ${n} 条始终允许规则`);
    } else if (tool) {
      const n = store.clearAlwaysAllow(chatId, tool);
      await ctx.reply(n ? `🧹 移除 ${tool}` : `${tool} 不在列表中`);
    }
    return;
  }

  await ctx.reply("用法: /approve auto|interactive|list|clear <tool|all>");
}

/** Inline keyboard for /approve: shows the current mode (highlighted with ✅)
 *  and two buttons that switch between auto and interactive. Callback data is
 *  `approve:<target>` — deliberately distinct from the `appr:` tool-approval
 *  prefix so the two never collide. */
export function renderApprovalKeyboard(mode: ApprovalMode): InlineKeyboard {
  const autoLbl = mode === "auto" ? "✅ 自动 (auto)" : "⚪ 自动 (auto)";
  const intLbl = mode === "interactive" ? "✅ 手动 (interactive)" : "⚪ 手动 (interactive)";
  return new InlineKeyboard().text(autoLbl, "approve:auto").row().text(intLbl, "approve:interactive");
}

function approvalModeBlurb(mode: ApprovalMode): string {
  return mode === "auto"
    ? "自动 (auto)：所有工具调用自动通过，无需确认"
    : "手动 (interactive)：变更类工具会弹出审批请求，需你点击确认";
}

function approvalStatusText(mode: ApprovalMode, rules: string[]): string {
  const rulesTxt = rules.length ? rules.map((t) => `• ${t}`).join("\n") : "(无)";
  return (
    `🔐 审批模式\n当前: ${mode === "auto" ? "自动" : "手动"}\n${approvalModeBlurb(mode)}` +
    `\n\n始终允许的工具:\n${rulesTxt}`
  );
}

/** Callback for inline `approve:<target>` buttons. Switches the chat's approval
 *  mode and refreshes the keyboard (the new current mode is highlighted). Mode
 *  persists on the binding, so a project must be bound first. */
export async function handleApproveModeCallback(ctx: Context, store: Store): Promise<void> {
  const data = ctx.callbackQuery?.data ?? "";
  if (!data.startsWith("approve:")) {
    await ctx.answerCallbackQuery();
    return;
  }
  const chatId = ctx.chat?.id;
  if (!chatId) {
    await ctx.answerCallbackQuery();
    return;
  }
  const target = data.slice("approve:".length);
  if (target !== "auto" && target !== "interactive") {
    await ctx.answerCallbackQuery();
    return;
  }
  if (!store.getBinding(chatId)) {
    await ctx.answerCallbackQuery({ text: "请先 /projects 选择项目" });
    return;
  }
  store.setApprovalMode(chatId, target);
  const rules = store.listAlwaysAllow(chatId);
  try {
    await ctx.editMessageText(approvalStatusText(target, rules), {
      reply_markup: renderApprovalKeyboard(target),
    });
  } catch (err) {
    logger.debug({ err: String(err) }, "approve mode edit failed");
  }
  await ctx.answerCallbackQuery({ text: `已切换为 ${target === "auto" ? "自动" : "手动"}` });
}

/**
 * Callback for inline `next:<id>` buttons — fire the suggested follow-up action.
 *
 * The id maps to a suggestion persisted per chat (registered when the result
 * message's keyboard was built). Tapping it sends the action's prompt to Claude
 * Code as a new interactive message, continuing the bound project/session. The
 * lookup is non-destructive, so the same button stays tappable — it survives bot
 * restarts and never expires on a timer. Unknown / stale ids report gracefully
 * instead of firing a wrong prompt.
 */
export async function handleNextActionCallback(
  ctx: Context,
  deps: { config: Config; store: Store; registry: Registry },
): Promise<void> {
  const data = ctx.callbackQuery?.data ?? "";
  if (!data.startsWith("next:")) {
    await ctx.answerCallbackQuery();
    return;
  }
  const chatId = ctx.chat?.id;
  if (!chatId) {
    await ctx.answerCallbackQuery();
    return;
  }
  const id = data.slice("next:".length);
  const action = getSuggestion(deps.store, chatId, id);
  if (!action) {
    await ctx.answerCallbackQuery({ text: "该按钮已失效，请直接输入指令" });
    return;
  }
  await ctx.answerCallbackQuery({ text: "已发送" });
  submitInteractive({
    api: ctx.api,
    chatId,
    prompt: { text: action.prompt },
    displayText: action.label,
    config: deps.config,
    registry: deps.registry,
    store: deps.store,
  });
}

// ── Bot lifecycle control (/bot start|stop|restart|status|install) ──────────

const BOT_CTL_ACTIONS = new Set(["start", "stop", "restart", "status", "install"]);

/**
 * /bot <action> — drive scripts/cobot.sh from Telegram.
 *
 *   status  → read-only report (in-process, no `ps` dependency)
 *   restart → ack, then fire the DETACHED control script (it kills this
 *             process and boots a fresh instance) — do NOT await it
 *   stop    → same self-kill pattern as restart
 *   start   → ack + await the script (does not kill this process)
 *   install → ack + await the script (npm install / rebuild / link)
 *
 * /restart is a convenience alias wired to forcedArg="restart" in bot.ts.
 */
export async function handleBot(ctx: Context, forcedArg?: string): Promise<void> {
  const rawArg = forcedArg ?? (typeof ctx.match === "string" ? ctx.match.trim().toLowerCase() : "");
  // Split action from flags like --watch / --no-watch.
  const parts = rawArg.split(/\s+/).filter(Boolean);
  const arg = parts[0] ?? "";
  let forceWatch: boolean | undefined;
  if (parts.includes("--watch")) forceWatch = true;
  else if (parts.includes("--no-watch")) forceWatch = false;

  if (!BOT_CTL_ACTIONS.has(arg)) {
    await ctx.reply(
      "用法: /bot <动作> [--watch|--no-watch]\n" +
        "• start   启动服务\n" +
        "• stop    停止服务\n" +
        "• restart 重启服务 (默认沿用当前启动模式)\n" +
        "• status  查看运行状态与最近日志\n" +
        "• install 安装依赖 / 重建原生绑定 / 注册命令\n\n" +
        "--watch    以热重载(tsx watch)模式启动\n" +
        "--no-watch 以普通模式启动",
    );
    return;
  }

  // status — report without touching the process.
  if (arg === "status") {
    const uptimeMin = Math.floor(process.uptime() / 60);
    const proxy =
      process.env.COBOT_PROXY || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || "(system / none)";
    const watch = process.env.COBOT_WATCH === "1" ? "✅ 热重载 (tsx watch)" : "❌ 普通模式 (tsx)";
    const log = escHtml(tailBotLog(12));
    await ctx.reply(
      `🤖 CoBot 状态\n` +
        `• 运行状态: 运行中 (PID ${process.pid})\n` +
        `• 运行时长: ${uptimeMin}m\n` +
        `• 启动模式: ${watch}\n` +
        `• 代理: ${escHtml(proxy)}\n\n` +
        `📜 最近日志:\n<pre>${log}</pre>`,
      { parse_mode: "HTML" },
    );
    return;
  }

  // restart / stop — these kill THIS process, so acknowledge first and then
  // fire the detached script without awaiting (the process will be gone).
  if (arg === "restart" || arg === "stop") {
    const verb = arg === "restart" ? "🔄 正在重启 CoBot…" : "⏹ 正在停止 CoBot…";
    const modeHint = forceWatch === true ? " (热重载模式)" : forceWatch === false ? " (普通模式)" : "";
    const eta = arg === "restart" ? "约需 10 秒，重启后自动恢复" : "约需 5 秒";
    await ctx.reply(`${verb}${modeHint}\n(${eta})`);
    // On restart, carry the originating chat id so the next instance can push a
    // "restart complete" confirmation (this instance dies first).
    const notifyChatId = arg === "restart" ? ctx.chat?.id ?? ctx.from?.id : undefined;
    void runBotCtl(arg as BotCtlAction, undefined, { forceWatch, notifyChatId });
    return;
  }

  // start / install — safe to await; the script does not kill this process.
  const verb = arg === "install" ? "📦 正在安装依赖并重建原生绑定" : "▶️ 正在启动 CoBot";
  const modeHint = forceWatch === true ? " (热重载模式)" : forceWatch === false ? " (普通模式)" : "";
  await ctx.reply(`${verb}${modeHint}…`);
  const res = await runBotCtl(arg as BotCtlAction, undefined, { forceWatch });
  const head = escHtml(tailBotLog(12));
  if (res.ok) {
    await ctx.reply(`${arg === "install" ? "📦 安装" : "▶️ 启动"}完成 ✅\n\n<pre>${head}</pre>`, {
      parse_mode: "HTML",
    });
  } else {
    await ctx.reply(`${arg === "install" ? "📦 安装" : "▶️ 启动"}失败 ❌ (exit ${res.code})\n\n<pre>${head}</pre>`, {
      parse_mode: "HTML",
    });
  }
}
