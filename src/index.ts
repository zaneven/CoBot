import type { Bot, Api } from "grammy";
import { dirname, join } from "node:path";
import { loadConfig } from "./config.js";
import { Store } from "./store/db.js";
import { Registry } from "./registry/registry.js";
import { createBot } from "./bot/bot.js";
import { BOT_COMMANDS } from "./bot/commands.js";
import { drainAllQueued, makeDrainAll } from "./bot/runs.js";
import { approvalManager } from "./bot/approval.js";
import { logger } from "./util/logger.js";
import { createProxyAgent } from "./util/proxy.js";
import { AdminServer, type AdminBotInfo } from "./admin/server.js";
import type { CronManager } from "./scheduler/cron.js";
import { getSharedDshClient } from "./dsh/client.js";
import { getVersion } from "./version.js";

async function main(): Promise<void> {
  const proxyAgent = createProxyAgent();
  const config = loadConfig();

  const botsWithToken = config.telegramBots.filter((b) => b.token);
  if (!config.telegramToken) {
    logger.error("TELEGRAM_BOT_TOKEN not set. Copy .env.example to .env and configure it.");
    setTimeout(() => process.exit(1), 100);
    return;
  }
  if (botsWithToken.length !== config.telegramBots.length) {
    logger.error({ bots: config.telegramBots.map((b) => b.id) }, "one or more bots have no token — refusing to start");
    setTimeout(() => process.exit(1), 100);
    return;
  }
  if (config.telegramBots.some((b) => b.allowedUsers.size === 0)) {
    logger.warn({ bots: config.telegramBots.filter((b) => b.allowedUsers.size === 0).map((b) => b.id) }, "some bots have an empty allowedUsers list — they will ignore everyone");
  }
  // devRoots' subdirectories are bindable too (isPathAllowed accepts any path
  // at/under a dev root), so this warning is only real when NEITHER an explicit
  // projects list NOR a dev root is configured — otherwise a fresh install
  // with a devRoot set would false-alarm "/bind will refuse all paths".
  if (config.projects.length === 0 && config.devRoots.length === 0) {
    logger.warn("No projects whitelisted in config.yaml — /bind will refuse all paths.");
  }

  const store = new Store(config.dbPath);
  approvalManager.init(store);
  // Stamp pre-multi-engine audit/task rows (engine IS NULL) with the configured
  // default engine + model so admin stats and logs show them consistently.
  store.backfillAuditDefaults(config.backend, config.claude.model);
  const swept = store.sweepStaleRunning();
  if (swept.length) logger.warn({ swept: swept.length }, "marked stale 'running' tasks as aborted (leftover from a crashed run)");
  const mediaDir = join(dirname(config.dbPath), "media");
  // Startup recovery: actually start draining the rows left over from the
  // previous process. Previously this was only logged and the rows waited for a
  // chat to message again; with the M2 gate the drain is process-wide, so it
  // happens here once (after the Telegram handshake below) for every bot.
  const recovered = store.listAllQueued().length;
  if (recovered) logger.warn({ recovered }, "recovered queued tasks from a previous run (draining now)");
  // One Registry + CronManager per bot, all over the same Store. The store
  // facade passed to createBot scopes every chat-scoped query by bot id.
  const botInstances: Bot[] = [];
  const cronManagers: CronManager[] = [];
  const registries: Registry[] = [];
  const registriesById = new Map<string, Registry>();
  const apisById = new Map<string, Api>();
  for (const botConfig of config.telegramBots) {
    const registry = new Registry(store, {
      mediaDir,
      botId: botConfig.id,
      defaults: { projectPath: botConfig.defaultProject, engine: botConfig.engine, model: botConfig.model },
    });
    // /cron is registered inside createBot (CronManager needs bot.api, which
    // only exists once the bot is constructed); here we (re)schedule its jobs.
    const { bot, cron } = createBot(config, store, registry, proxyAgent, botConfig);
    cron.startAll();
    bot.catch((err) => logger.error({ botId: botConfig.id, err: String(err.error) }, "bot error"));
    botInstances.push(bot);
    cronManagers.push(cron);
    registries.push(registry);
    registriesById.set(botConfig.id, registry);
    apisById.set(botConfig.id, bot.api);
  }

  // M2 concurrency gate: every registry must see all bots' active runs for the
  // process-wide cap, and a finished run in any bot triggers the shared drain.
  // The drain is synchronous, so these hooks add no async window.
  for (const registry of registries) {
    registry.setPeerRegistries(() => registries);
    registry.setCrossDrain(makeDrainAll({ config, registries: registriesById, store, apis: apisById }));
    registry.maxParallelTasks = config.concurrency.maxParallelTasks;
  }

  // Non-secret admin metadata per bot (id/username/allowedUsers/limits).
  // Deliberately excludes the token. `username` is filled in after getMe()
  // below (the admin server holds this array by reference).
  const adminBots: AdminBotInfo[] = config.telegramBots.map((b) => ({
    id: b.id,
    username: "",
    allowedUsers: [...b.allowedUsers],
    maxParallelTasks: b.maxParallelTasks ?? config.concurrency.maxParallelTasks,
    engine: b.engine ?? config.backend,
    defaultProject: b.defaultProject,
  }));

  const adminServer = new AdminServer(
    config,
    store,
    registries[0]!,
    cronManagers[0],
    undefined,
    registries,
    cronManagers,
    adminBots,
    apisById,
  );
  adminServer.start();

  // Guard the Telegram handshake for every bot. If the proxy is down or
  // api.telegram.org is unreachable, bot.init()/getMe() would hang silently for
  // minutes (the process stays alive but never receives messages — i.e. "no
  // response"). We fail fast with a clear log so the cause is obvious instead of
  // a silent hang. Each bot is validated independently so the log names the
  // offending bot id (never the token).
  const initTimeoutMs = 25000;
  const meList: Array<{ botId: string; username?: string }> = [];
  for (let i = 0; i < botInstances.length; i++) {
    const bot = botInstances[i]!;
    const botId = config.telegramBots[i]!.id;
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`Telegram init timed out after ${initTimeoutMs / 1000}s — check network/proxy to api.telegram.org`)),
          initTimeoutMs,
        );
        bot
          .init()
          .then(() => bot.api.getMe())
          .then(() => {
            clearTimeout(timer);
            resolve();
          })
          .catch((e) => {
            clearTimeout(timer);
            reject(e);
          });
      });
    } catch (err) {
      logger.error({ botId, err: String(err) }, "bot failed to initialize (cannot reach Telegram — check proxy/token)");
      setTimeout(() => process.exit(1), 100);
      return;
    }
    const me = await bot.api.getMe();
    meList.push({ botId, username: me.username });
    // Fill the admin metadata entry assembled before construction.
    const adminEntry = adminBots.find((b) => b.id === botId);
    if (adminEntry) adminEntry.username = me.username ?? "";
  }
  logger.info(
    { version: getVersion(), bots: config.telegramBots.map((b) => b.id), usernames: meList.map((m) => m.username), hermes: config.hermes.enabled, permissionMode: config.claude.permissionMode, allowDangerousSkip: config.claude.allowDangerousSkip, taskTimeoutMs: config.claude.taskTimeoutMs },
    "CoBot bot started",
  );

  // Register the command menu (the "/" quick-input list) on each bot. Non-fatal:
  // the bot still works if this fails (e.g. transient network error).
  for (const bot of botInstances) {
    try {
      await bot.api.setMyCommands(
        BOT_COMMANDS.map(({ command, description }) => ({ command, description })),
      );
      logger.info({ count: BOT_COMMANDS.length }, "registered bot command menu");
    } catch (err) {
      logger.warn({ err: String(err) }, "failed to register bot command menu");
    }
  }

  // Attach the Mini App "控制台" menu button on each bot. The same URL serves
  // every bot: the server tells them apart by which token signed initData.
  // Non-fatal — a bad URL (e.g. not HTTPS) only costs the menu button.
  if (config.miniapp.enabled && config.miniapp.baseUrl) {
    const appUrl = `${config.miniapp.baseUrl}/app`;
    for (const bot of botInstances) {
      try {
        await bot.api.setChatMenuButton({ menu_button: { type: "web_app", text: "控制台", web_app: { url: appUrl } } });
        logger.info({ url: appUrl }, "registered Mini App menu button");
      } catch (err) {
        logger.warn({ err: String(err) }, "failed to register Mini App menu button");
      }
    }
  }

  // If this process was restarted via Telegram, tell the originating chat the
  // bot is back up. The old instance died before it could confirm, so the id is
  // carried here via COBOT_NOTIFY_CID (set by runBotCtl on /restart). Must run
  // BEFORE startPolling() below — bot.start() blocks for the lifetime of the
  // process, so anything after it would never execute. sendMessage only needs a
  // valid token, not an active long-poll.
  const notifyCid = process.env.COBOT_NOTIFY_CID;
  if (notifyCid) {
    // Only the bot that actually produced the notification can reach the chat
    // (a chat id is per-bot). Default to index 0, the legacy single-bot case.
    const notifyBotIdx = Math.min(Number(process.env.COBOT_NOTIFY_BOT ?? 0) | 0, botInstances.length - 1);
    try {
      await botInstances[Math.max(0, notifyBotIdx)]!.api.sendMessage(Number(notifyCid), "✅ CoBot 已重启成功，服务正常运行");
      logger.info({ chatId: Number(notifyCid) }, "sent restart-success notification");
    } catch (err) {
      logger.warn({ err: String(err) }, "failed to send restart-success notification");
    }
  }

  // Notify chats whose task was left 'running' when the previous process died
  // (watchdog / OOM / crash). The dead process never ran its dashboard
  // finalize, so without this the user sees a frozen "任务进行中" card and no
  // message — and assumes the task hung. Runs after the Telegram handshake so
  // sends are only attempted once the bot can actually reach Telegram. Each
  // send is isolated: one failing chatId must not block the others or startup.
  // (An intentional /restart is unaffected — cobot.sh's cmd_stop pre-sweeps
  // via sqlite3, so `swept` is empty then; this only fires on an ungraceful
  // exit that skipped cmd_stop.)
  for (const t of swept) {
    try {
      const preview = (t.prompt || "").replace(/\s+/g, " ").trim().slice(0, 80);
      const lines = [
        "⚠️ 任务因进程异常终止而中断",
        "",
        "CoBot 进程在上次执行期间意外终止（可能由看门狗 / OOM / 重启触发），该任务未能正常结束，已自动标记为中断。重新发送你的请求即可继续。",
      ];
      if (t.projectPath) lines.push("", `📁 ${t.projectPath}`);
      if (preview) lines.push(`📝 ${preview}`);
      // Route to the bot that owns the row (legacy rows default to index 0 / "default").
      const idx = Math.max(0, config.telegramBots.findIndex((b) => b.id === (t.botId ?? "default")));
      await botInstances[idx]!.api.sendMessage(t.chatId, lines.join("\n"));
      logger.info({ botId: config.telegramBots[idx]!.id, chatId: t.chatId, taskId: t.id }, "sent stale-task interrupt notification");
    } catch (err) {
      logger.warn({ chatId: t.chatId, taskId: t.id, err: String(err) }, "failed to send stale-task interrupt notification");
    }
  }

  // Startup drain (M2 trigger #3): after every bot is constructed and the
  // Telegram handshake has succeeded, start whatever the gate allows from the
  // recovered queue. Runs before startPolling() so it cannot interleave with
  // new updates; it is synchronous apart from the fire-and-forget runOne calls.
  if (recovered) {
    try {
      drainAllQueued({ config, registries: registriesById, store, apis: apisById });
      logger.info({ recovered }, "startup queue drain dispatched");
    } catch (err) {
      logger.warn({ err: String(err) }, "startup queue drain failed");
    }
  }

  let shuttingDown = false;
  const stop = async (sig: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ sig }, "shutting down");
    adminServer.stop();
    for (const cm of cronManagers) cm.stopAll();
    // The dsh runtime is a long-lived child; end it explicitly so no orphan
    // spawn survives the bot (launchd would otherwise leave it under the agent).
    try {
      await getSharedDshClient().shutdown();
    } catch {
      /* best effort */
    }
    try {
      for (const b of botInstances) await b.stop();
    } catch {
      // Ignore stop errors (e.g. 409 Conflict during tsx watch reload)
    }
    store.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void stop("SIGINT"));
  process.on("SIGTERM", () => void stop("SIGTERM"));

  // Long-polling with a SEPARATE token — coexists with Hermes's Telegram platform.
  // Every bot polls concurrently; one bot's start() blocks for the life of the
  // process, so they must not be awaited in sequence.
  const startPolling = async (bot: Bot, botId: string, retries = 3): Promise<void> => {
    try {
      await bot.start({
        drop_pending_updates: false,
        allowed_updates: ["message", "callback_query"],
        timeout: config.telegram.pollTimeout,
      });
    } catch (err: unknown) {
      if (retries > 0 && String(err).includes("409: Conflict")) {
        logger.warn({ botId }, "Telegram 409 Conflict (previous bot instance disconnecting), retrying in 3s...");
        await new Promise((resolve) => setTimeout(resolve, 3000));
        return startPolling(bot, botId, retries - 1);
      }
      logger.error({ botId, err: String(err) }, "bot polling stopped");
      throw err;
    }
  };
  await Promise.all(
    botInstances.map((b, i) => startPolling(b, config.telegramBots[i]!.id)),
  );
}

main().catch((err) => {
  logger.error({ err: String(err) }, "fatal startup error");
  setTimeout(() => process.exit(1), 100);
});
