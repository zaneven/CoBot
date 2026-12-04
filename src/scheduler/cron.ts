import cron from "node-cron";
import { randomUUID } from "node:crypto";
import type { Api } from "grammy";
import type { Config } from "../config.js";
import type { Store, CronJob } from "../store/db.js";
import type { Registry } from "../registry/registry.js";
import { runOne } from "../bot/runs.js";
import { decideStart, describeWaitReason } from "../registry/concurrency.js";
import { logger } from "../util/logger.js";

function truncate(s: string, n: number): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? one.slice(0, n - 1) + "…" : one;
}

/** Gate limits for a bot: yaml-config values with the documented defaults. */
function resolveGateLimitsFor(config: Config, botId: string): { globalMax: number; botMax: number | undefined } {
  const globalMax = config.concurrency?.maxParallelTasks ?? 3;
  const botMax = config.telegramBots?.find((b) => b.id === botId)?.maxParallelTasks;
  return { globalMax, botMax };
}

/**
 * Manages cron-scheduled Claude Code tasks. Each job runs its prompt in its
 * bound project (resuming the same session across fires for continuity) and
 * streams the result back to the originating Telegram chat.
 */
export class CronManager {
  private tasks = new Map<string, cron.ScheduledTask>();

  constructor(
    private store: Store,
    private config: Config,
    private registry: Registry,
    private api: Api,
    /** Bot identity this manager schedules for. Only jobs with this bot_id are
     *  loaded, and every fire sends through this manager's own `api`. */
    private botId: string = registry.botId,
  ) {}

  /** Re-schedule all enabled jobs from the store (call at startup). */
  startAll(): void {
    const jobs = this.store.listAllCron(this.botId);
    for (const job of jobs) this.scheduleJob(job);
    logger.info({ botId: this.botId, count: this.tasks.size }, "cron jobs scheduled");
  }

  validate(schedule: string): boolean {
    return cron.validate(schedule);
  }

  add(chatId: number, projectPath: string, schedule: string, prompt: string): CronJob {
    const job: CronJob = {
      id: randomUUID(),
      botId: this.botId,
      chatId,
      projectPath,
      schedule,
      prompt,
      claudeSessionId: null,
      enabled: 1,
      createdAt: Date.now(),
      lastRunAt: null,
    };
    this.store.insertCron(job, this.botId);
    this.scheduleJob(job);
    return job;
  }

  list(chatId: number): CronJob[] {
    return this.store.listCron(chatId, this.botId);
  }

  remove(chatId: number, id: string): boolean {
    const t = this.tasks.get(id);
    if (t) {
      t.stop();
      this.tasks.delete(id);
    }
    return this.store.deleteCron(chatId, id, this.botId);
  }

  /** Stop a running cron job without deleting it from the store. */
  disable(id: string): boolean {
    const t = this.tasks.get(id);
    if (t) {
      t.stop();
      this.tasks.delete(id);
    }
    const job = this.store.getCron(id);
    if (!job) return false;
    this.store.setCronEnabled(id, 0);
    return true;
  }

  /** Re-schedule a previously disabled cron job. */
  enable(id: string): boolean {
    const job = this.store.getCron(id);
    if (!job) return false;
    if (this.tasks.has(id)) return true; // already scheduled
    this.scheduleJob(job);
    this.store.setCronEnabled(id, 1);
    return true;
  }

  private scheduleJob(job: CronJob): void {
    if (!this.validate(job.schedule)) {
      logger.warn({ id: job.id, schedule: job.schedule }, "invalid cron schedule, skipping");
      return;
    }
    const task = cron.schedule(job.schedule, () => {
      void this.fire(job.id);
    });
    this.tasks.set(job.id, task);
  }

  private async fire(jobId: string): Promise<void> {
    const job = this.store.getCron(jobId);
    if (!job) return;
    const chatId = job.chatId;

    logger.info({ jobId, chatId, schedule: job.schedule }, "cron firing");
    await this.api.sendMessage(chatId, `⏰ Cron (${job.schedule}): ${truncate(job.prompt, 120)}`);

    // If a task is already running, enqueue (persisted); the drainer resumes the
    // cron session and bumps last_run. Otherwise check the process-wide gate
    // (M2): a busy project or a full process queues it rather than starting.
    if (this.registry.isActive(chatId)) {
      const pos = this.registry.enqueue(chatId, {
        prompt: { text: job.prompt },
        displayText: `[cron] ${truncate(job.prompt, 40)}`,
        projectPath: job.projectPath,
        origin: "cron",
        cronJobId: jobId,
      });
      await this.api.sendMessage(chatId, `📋 Queued #${pos} (a task is running).`);
      return;
    }
    const { globalMax, botMax } = resolveGateLimitsFor(this.config, this.registry.botId);
    const gate = decideStart({
      projectPath: job.projectPath,
      botId: this.registry.botId,
      active: this.registry.activeRefs(),
      globalMax,
      botMax,
    });
    if (!gate.ok) {
      const pos = this.registry.enqueue(chatId, {
        prompt: { text: job.prompt },
        displayText: `[cron] ${truncate(job.prompt, 40)}`,
        projectPath: job.projectPath,
        origin: "cron",
        cronJobId: jobId,
        waitReason: gate.reason,
      });
      const reasonText = describeWaitReason(gate.reason, { projectPath: job.projectPath, limit: botMax ?? globalMax });
      await this.api.sendMessage(chatId, `📋 Queued #${pos}（等待原因：${reasonText}）。`);
      return;
    }

    const outcome = await runOne({
      api: this.api,
      chatId,
      projectPath: job.projectPath,
      sessionId: job.claudeSessionId,
      prompt: { text: job.prompt },
      displayText: `[cron] ${truncate(job.prompt, 40)}`,
      config: this.config,
      registry: this.registry,
      store: this.store,
      origin: "cron",
      onSessionId: (id) => {
        this.store.setCronSessionId(jobId, id);
      },
    });

    this.store.setCronLastRun(jobId, Date.now());
    logger.info({ jobId, outcome: outcome.status }, "cron finished");
  }

  stopAll(): void {
    for (const t of this.tasks.values()) t.stop();
    this.tasks.clear();
  }
}
