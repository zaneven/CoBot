import { Bot, GrammyError, type Transformer } from "grammy";
import type { Agent } from "node:https";
import type { Config, TelegramBotConfig } from "../config.js";
import type { Store } from "../store/db.js";
import type { Registry } from "../registry/registry.js";
import { CronManager } from "../scheduler/cron.js";
import { logger } from "../util/logger.js";
import { approvalManager } from "./approval.js";
import { dialogManager } from "./dialog.js";
import {
  handleStart,
  handleHelp,
  handleApp,
  handleProjects,
  handleProject,
  handleProjectCallback,
  handleProjectPageCallback,
  handleBind,
  handleUnbind,
  handleNew,
  handleStop,
  handleTasks,
  handleQueue,
  handleDrop,
  handleEngine,
  handleEngineCallback,
  handleSessions,
  handleSwitch,
  handleSwitchCallback,
  handleCron,
  handleText,
  handleAuto,
  handleContext,
  handleSkills,
  handleSkillsPage,
  handleModels,
  handleModelCallback,
  handleNewProjectClick,
  handleApprove,
  handleApproveModeCallback,
  handleBot,
  handleNextActionCallback,
  handleVersion,
} from "./commands.js";
import { handlePhoto, handleDocument } from "./media.js";

export function createBot(
  config: Config,
  store: Store,
  registry: Registry,
  agent?: Agent,
  /** Which bot identity this instance serves. Defaults to the first configured
   *  bot so the single-bot call sites keep working unchanged. */
  botConfig?: TelegramBotConfig,
): { bot: Bot; cron: CronManager } {
  const activeBot = botConfig ?? config.telegramBots[0] ?? {
    id: "default",
    token: config.telegramToken,
    allowedUsers: config.allowedUsers,
  };
  const bot = new Bot(
    activeBot.token,
    agent ? { client: { baseFetchConfig: { agent } } } : {},
  );

  // Every chat-scoped store read/write goes through this view, so this bot's
  // bindings / queue / audit never see another bot's rows.
  const scopedStore = store.forBot(activeBot.id);
  // Media handlers build the file URL with the *current* bot's token.
  const botConfigForMedia = { ...activeBot };

  // Retry 429 (Too Many Requests) honoring Telegram's retry_after. grammY only
  // retries the long-poll loop itself, not individual sendMessage/editMessageText
  // calls, so without this a burst of streaming edits fails outright when limited.
  bot.api.config.use(retryOn429);

  // Authorization gate — each bot has its own allow-list (defaults inherited
  // from the top-level telegram.allowedUsers at config load).
  bot.use(async (ctx, next) => {
    if (!ctx.from) return;
    if (activeBot.allowedUsers.size > 0 && !activeBot.allowedUsers.has(ctx.from.id)) {
      logger.warn({ userId: ctx.from.id, username: ctx.from.username }, "unauthorized user ignored");
      return;
    }
    return next();
  });

  bot.command("start", (ctx) => handleStart(ctx));
  bot.command("help", (ctx) => handleHelp(ctx));
  bot.command("app", (ctx) => handleApp(ctx, config));
  bot.command("projects", (ctx) => handleProjects(ctx, config, scopedStore));
  bot.command("project", (ctx) => handleProject(ctx, config, scopedStore));
  bot.callbackQuery(/^proj:/, (ctx) => handleProjectCallback(ctx, config, scopedStore));
  // Pagination buttons from /projects (projpg:<page> = prev/next, projpi:<page> = page indicator).
  bot.callbackQuery(/^projp[gi]:/, (ctx) => handleProjectPageCallback(ctx, config, scopedStore));
  bot.command("bind", (ctx) => handleBind(ctx, config, scopedStore));
  bot.command("unbind", (ctx) => handleUnbind(ctx, scopedStore));
  bot.command("new", (ctx) => handleNew(ctx, scopedStore));
  bot.command("auto", (ctx) => handleAuto(ctx, config, scopedStore, registry));
  bot.command("engine", (ctx) => handleEngine(ctx, config, scopedStore));
  bot.callbackQuery(/^engine:/, (ctx) => handleEngineCallback(ctx, config, scopedStore));
  bot.command("stop", (ctx) => handleStop(ctx, registry));
  bot.command("tasks", (ctx) => handleTasks(ctx, scopedStore, registry));
  bot.command("queue", (ctx) => handleQueue(ctx, registry));
  bot.command("drop", (ctx) => handleDrop(ctx, registry));
  bot.command("sessions", (ctx) => handleSessions(ctx, config, scopedStore));
  bot.command("switch", (ctx) => handleSwitch(ctx, config, scopedStore));
  // Inline-button callback from /sessions (sw:<sessionId>).
  bot.callbackQuery(/^sw:/, (ctx) => handleSwitchCallback(ctx, config, scopedStore));

  // CronManager needs bot.api, so construct it now that the bot exists and
  // register /cron here alongside every other command (the auth middleware above
  // still wraps it). It takes the raw store and threads its own botId, so
  // scheduling and reads stay scoped without double-appending.
  const cron = new CronManager(store, config, registry, bot.api);
  bot.command("cron", (ctx) => handleCron(ctx, scopedStore, cron));
  bot.command("context", (ctx) => handleContext(ctx, registry));
  bot.command("skills", (ctx) => handleSkills(ctx));
  bot.command("models", (ctx) => handleModels(ctx, config, scopedStore));
  bot.command("approve", (ctx) => handleApprove(ctx, scopedStore));
  bot.command("bot", (ctx) => handleBot(ctx));
  // /restart is a convenience alias for /bot restart.
  bot.command("restart", (ctx) => handleBot(ctx, "restart"));
  bot.command("version", (ctx) => handleVersion(ctx));

  // /skills pagination: prev/next buttons (skp:<page>).
  bot.callbackQuery(/^skp:/, (ctx) => handleSkillsPage(ctx));

  // /models model pick (model:<index> into the config list, or
  // model:__default__ to clear the per-chat override).
  bot.callbackQuery(/^model:/, (ctx) => handleModelCallback(ctx, config, scopedStore));

  // Inline-button approval decisions (appr:<shortId>:<action>).
  bot.callbackQuery(/^appr:/, (ctx) => approvalManager.handleCallback(ctx));

  // Inline-button AskUserQuestion option/action taps (ask:<shortId>:…).
  bot.callbackQuery(/^ask:/, (ctx) => dialogManager.handleCallback(ctx));

  // /approve mode toggle (approve:<auto|interactive>) — distinct prefix from
  // the tool-approval `appr:` above so the two never collide.
  bot.callbackQuery(/^approve:/, (ctx) => handleApproveModeCallback(ctx, scopedStore));

  // Suggested next-step buttons (next:<id>) rendered under a finished result.
  bot.callbackQuery(/^next:/, (ctx) => handleNextActionCallback(ctx, { config, store: scopedStore, registry }));

  // /projects "新建项目" button.
  bot.callbackQuery("newproj", (ctx) => handleNewProjectClick(ctx));

  // Dashboard [⏹ 中断当前任务] button callback.
  bot.callbackQuery(/^stop_task:/, async (ctx) => {
    await ctx.answerCallbackQuery({ text: "正在中断任务…" });
    await handleStop(ctx, registry);
  });
  // Inline query handler — required for switchInlineCurrent buttons in /skills.
  bot.on("inline_query", async (ctx) => {
    const q = ctx.inlineQuery.query.trim();
    await ctx.answerInlineQuery(
      [
        {
          type: "article",
          id: "1",
          title: q || "type your query",
          input_message_content: { message_text: q || "(empty)" },
        },
      ],
      { cache_time: 0 },
    );
  });

  // Keyboard‑button presses — map labels to existing handlers (supports English and Chinese).
  bot.hears(/^(New|新建)$/i,        (ctx) => handleNew(ctx, scopedStore));
  bot.hears(/^(Stop|停止)$/i,       (ctx) => handleStop(ctx, registry));
  bot.hears(/^(Sessions?|会话)$/i,  (ctx) => handleSessions(ctx, config, scopedStore));
  bot.hears(/^(Projects?|项目)$/i,  (ctx) => handleProjects(ctx, config, scopedStore));
  bot.hears(/^(Engine|引擎)$/i,     (ctx) => handleEngine(ctx, config, scopedStore));
  bot.hears(/^(Models?|模型)$/i,    (ctx) => handleModels(ctx, config, scopedStore));
  bot.hears(/^(Queue|队列)$/i,      (ctx) => handleQueue(ctx, registry));
  bot.hears(/^(Tasks?|任务)$/i,     (ctx) => handleTasks(ctx, scopedStore, registry));
  bot.hears(/^(Approve|审批)$/i,    (ctx) => handleApprove(ctx, scopedStore));

  bot.on("message:text", (ctx) => handleText(ctx, config, scopedStore, registry));
  // Photos and documents (screenshots / PDFs / text files) become multimodal prompts.
  bot.on("message:photo", (ctx) => handlePhoto(ctx, config, botConfigForMedia, scopedStore, registry, agent));
  bot.on("message:document", (ctx) => handleDocument(ctx, config, botConfigForMedia, scopedStore, registry, agent));

  return { bot, cron };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Transformer that retries 429 responses with retry_after backoff (capped). */
const retryOn429: Transformer = async (prev, method, payload, signal) => {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return await prev(method, payload, signal);
    } catch (err) {
      if (!(err instanceof GrammyError) || err.error_code !== 429) throw err;
      const secs = typeof err.parameters?.retry_after === "number" ? err.parameters.retry_after : 1;
      await sleep(Math.min(secs, 10) * 1000);
    }
  }
  return prev(method, payload, signal);
};
