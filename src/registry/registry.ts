import { randomUUID } from "node:crypto";
import type { Store, RunningTask, QueuedTask } from "../store/db.js";
import type { PromptInput } from "../claude/types.js";
import { persistMedia, loadMedia, removeMediaDir } from "../util/mediaStore.js";

export interface ActiveRun {
  taskId: string;
  chatId: number;
  projectPath: string;
  abortController: AbortController;
  startedAt: number;
  sessionId?: string;
  /** Short label shown by /queue (the prompt or "[cron] …"). */
  displayText: string;
  /** Engine backend this run was dispatched to (shown by /tasks and admin). */
  engine?: string;
  /** Requested model for this run (undefined = engine CLI's own default). */
  model?: string;
}

/** One in-memory trace event for a running task. Same shape as a persisted
 *  trace_events row, plus a real per-event timestamp so the live admin modal
 *  shows accurate event times (the DB flush stamps all rows with one `now`). */
export interface LiveTraceEvent {
  eventType: string;
  eventData: string;
  createdAt: number;
}

/** A running task's live trace buffer, kept in memory until ~60s after the
 *  task ends so an open admin modal can catch the final state. */
interface LiveTrace {
  events: LiveTraceEvent[];
  /** Latest one-line action (cleaned narration / tool name) for the row. */
  narration: string;
  finished: boolean;
  status?: string;
}

/** A prompt to enqueue. `projectPath`/`origin`/`cronJobId` persist intent so the
 *  drainer can resume the right project/cron session after a restart. */
export interface QueueItem {
  prompt: PromptInput;
  displayText: string;
  projectPath?: string | null;
  origin?: "interactive" | "cron";
  cronJobId?: string | null;
  /** Initial wait reason when the item is queued already blocked (M2). */
  waitReason?: string | null;
}

/** A dequeued queue entry, ready to run (media buffers already read back). */
export interface Dequeued {
  taskId: string;
  prompt: PromptInput;
  displayText: string;
  projectPath: string | null;
  origin: "interactive" | "cron";
  cronJobId: string | null;
}

/**
 * Tracks the currently-running Claude Code task per Telegram chat plus a FIFO
 * queue of pending prompts. One active task per chat; further prompts enqueue
 * and drain when the active task finishes. The queue is persisted in SQLite
 * (via Store), so pending items survive a process restart: rows are simply
 * picked up again on drain. The active task is swept to 'aborted' by
 * Store.sweepStaleRunning at startup. Registry keeps only runtime state
 * (AbortController, auto-mode toggles, per-chat context pct).
 */
export class Registry {
  private active = new Map<number, ActiveRun>();
  /** Bot identity this registry serves. One Registry instance per bot; the
   *  in-memory maps stay keyed by numeric chatId because no two bots share a
   *  registry. Every store call is scoped by this id. */
  readonly botId: string;
  /** Per-bot fallbacks from `telegram.bots[]`: applied only when the chat has
   *  no explicit binding override. */
  readonly defaults: { projectPath?: string; engine?: string; model?: string };

  constructor(
    private store: Store,
    private opts: { mediaDir?: string; botId?: string; defaults?: Registry["defaults"] } = {},
  ) {
    this.botId = opts.botId ?? "default";
    this.defaults = opts.defaults ?? {};
  }

  /** Cross-bot registry lookup installed once at startup (see setPeerRegistries). */
  private peerSource?: () => Registry[];
  /** Install a provider for all registries in this process. The M2 gate needs
   *  every bot's running tasks, not just this registry's own, to enforce a
   *  process-wide cap. Unset (tests) = only this registry is considered. */
  setPeerRegistries(fn: (() => Registry[]) | undefined): void {
    this.peerSource = fn;
  }

  /** Active runs across every bot in this process (falls back to this one). */
  private allActiveRefs(): Array<{ botId: string; projectPath: string }> {
    const regs = this.peerSource?.() ?? [this];
    return regs.flatMap((r) => r.activeProjectRefs());
  }

  isActive(chatId: number): boolean {
    return this.active.has(chatId);
  }

  get(chatId: number): ActiveRun | undefined {
    return this.active.get(chatId);
  }

  start(chatId: number, projectPath: string, sessionId: string | null, prompt: PromptInput, displayText: string, engine?: string, model?: string): ActiveRun {
    const taskId = randomUUID();
    const abortController = new AbortController();
    const run: ActiveRun = {
      taskId,
      chatId,
      projectPath,
      abortController,
      startedAt: Date.now(),
      sessionId: sessionId ?? undefined,
      displayText,
      engine,
      model,
    };
    const task: RunningTask = {
      id: taskId,
      chatId,
      projectPath,
      sessionId,
      // The DB stores the text portion of the prompt; media isn't persisted.
      prompt: prompt.text,
      status: "running",
      engine: engine ?? null,
      model: model ?? null,
      startedAt: run.startedAt,
      endedAt: null,
    };
    this.store.insertTask(task, this.botId);
    this.active.set(chatId, run);
    return run;
  }

  setSessionId(chatId: number, sessionId: string): void {
    const run = this.active.get(chatId);
    if (run) run.sessionId = sessionId;
    this.store.setSessionId(chatId, sessionId, this.botId);
  }

  finish(chatId: number, status: RunningTask["status"]): void {
    const run = this.active.get(chatId);
    if (!run) return;
    this.store.updateTaskStatus(run.taskId, status, Date.now());
    this.active.delete(chatId);
  }

  stop(chatId: number): boolean {
    const run = this.active.get(chatId);
    if (!run) return false;
    run.abortController.abort();
    return true;
  }

  stopByTaskId(taskId: string): boolean {
    for (const run of this.active.values()) {
      if (run.taskId === taskId) {
        run.abortController.abort();
        return true;
      }
    }
    return false;
  }

  /** All currently active runs (for /tasks). */
  activeRuns(): ActiveRun[] {
    return [...this.active.values()];
  }

  // ---- live trace (in-memory; powers the admin "real-time task detail") ----

  private liveTraces = new Map<string, LiveTrace>();
  private static LIVE_EVENT_CAP = 500;     // per task
  private static LIVE_TASK_CAP = 30;       // distinct tasks kept in memory
  private static LIVE_RETENTION_MS = 60_000; // keep finished buffer this long

  /** Append a trace event to a running task's live buffer. Also stamps a real
   *  per-event timestamp. Bounded: caps events per task and total tasks. */
  appendTrace(taskId: string, eventType: string, data: Record<string, unknown>): void {
    let t = this.liveTraces.get(taskId);
    if (!t) {
      // Bound the total number of live buffers so a long-lived process can't
      // leak: evict the oldest when over the cap.
      if (this.liveTraces.size >= Registry.LIVE_TASK_CAP) {
        let oldestKey: string | undefined;
        let oldestTs = Number.POSITIVE_INFINITY;
        for (const [k, v] of this.liveTraces) {
          const ts = v.events[0]?.createdAt ?? 0;
          if (ts < oldestTs) { oldestTs = ts; oldestKey = k; }
        }
        if (oldestKey) this.liveTraces.delete(oldestKey);
      }
      t = { events: [], narration: "", finished: false };
      this.liveTraces.set(taskId, t);
    }
    if (t.events.length >= Registry.LIVE_EVENT_CAP) t.events.shift();
    t.events.push({ eventType, eventData: JSON.stringify(data), createdAt: Date.now() });
    // Update the row-level narration from the most informative events.
    if (eventType === "text" && typeof data.content === "string") {
      t.narration = data.content.replace(/\s+/g, " ").trim().slice(0, 60);
    } else if (eventType === "tool" && typeof data.name === "string") {
      t.narration = `🔧 ${data.name}` + (typeof data.summary === "string" ? ": " + data.summary.slice(0, 40) : "");
    } else if (eventType === "status" && typeof data.status === "string") {
      if (!t.narration) t.narration = `⚡ ${data.status}`;
    }
  }

  /** Latest one-line action for a running task (shown on the active-tasks row). */
  liveNarration(taskId: string): string {
    return this.liveTraces.get(taskId)?.narration ?? "";
  }

  /** Snapshot of a running task's live trace (events + finished flag), or null
   *  when no buffer exists (task never ran here / already evicted). */
  getLiveTrace(taskId: string): { events: LiveTraceEvent[]; narration: string; finished: boolean; status?: string } | null {
    const t = this.liveTraces.get(taskId);
    if (!t) return null;
    return { events: [...t.events], narration: t.narration, finished: t.finished, status: t.status };
  }

  /** Mark a task's live trace as finished; keep it briefly so an open admin
   *  modal can render the final state, then evict. */
  finishLiveTrace(taskId: string, status: string): void {
    const t = this.liveTraces.get(taskId);
    if (!t) return;
    t.finished = true;
    t.status = status;
    setTimeout(() => this.liveTraces.delete(taskId), Registry.LIVE_RETENTION_MS);
  }

  // ---- queue (persisted in SQLite via Store) ----

  /** Enqueue a prompt; returns its 1-based position in the queue. Media buffers
   *  are written to temp files and only their paths persisted. */
  enqueue(chatId: number, item: QueueItem): number {
    const id = randomUUID();
    const mediaJson = persistMedia(id, item.prompt.media ?? [], this.opts.mediaDir ?? "");
    this.store.enqueueTask({
      id,
      chatId,
      projectPath: item.projectPath ?? null,
      prompt: item.prompt.text,
      displayText: item.displayText,
      media: mediaJson,
      origin: item.origin ?? "interactive",
      cronJobId: item.cronJobId ?? null,
      createdAt: Date.now(),
      waitReason: item.waitReason ?? null,
    }, this.botId);
    return this.store.queueLength(chatId, this.botId);
  }

  /** Remove and return the head of the queue, or undefined if empty. Reads
   *  media buffers back from disk, then cleans up the temp files. */
  dequeue(chatId: number): Dequeued | undefined {
    const task = this.store.dequeueTask(chatId, this.botId);
    if (!task) return undefined;
    const media = loadMedia(task.media, this.opts.mediaDir ?? "");
    if (task.media) removeMediaDir(task.id, this.opts.mediaDir ?? "");
    return {
      taskId: task.id,
      prompt: { text: task.prompt, ...(media ? { media } : {}) },
      displayText: task.displayText,
      projectPath: task.projectPath,
      origin: task.origin,
      cronJobId: task.cronJobId,
    };
  }

  queueLength(chatId: number): number {
    return this.store.queueLength(chatId, this.botId);
  }

  /** Drop the entire queue; returns how many items were removed. */
  dropQueue(chatId: number): number {
    return this.store.dropQueue(chatId, this.botId);
  }

  /** Snapshot of queued items (for /queue display). Does not mutate. */
  queuedItems(chatId: number): { displayText: string; waitReason?: string | null; projectPath?: string | null }[] {
    return this.store.queuedTasks(chatId, this.botId).map((t) => ({
      displayText: t.displayText,
      waitReason: t.waitReason ?? null,
      projectPath: t.projectPath ?? null,
    }));
  }

  /** Configured process-wide parallel cap (set at startup; undefined in tests). */
  maxParallelTasks: number | undefined = undefined;

  // ---- cross-chat / cross-bot queue (M2 concurrency gate) ----

  /** Run a function synchronously after any run in this process finishes.
   *  Set once per registry at startup; a no-op when unset (tests). */
  private crossDrain?: (() => void) | undefined;
  setCrossDrain(fn: (() => void) | undefined): void {
    this.crossDrain = fn;
  }
  /** Trigger the process-wide drain (safe to call from any run's finish path). */
  requestCrossDrain(): void {
    this.crossDrain?.();
  }

  /** Active refs for just this registry, or every bot's when peers are wired. */
  activeRefs(): Array<{ botId: string; projectPath: string }> {
    return this.allActiveRefs();
  }

  /** Every active run in THIS registry (one bot's chats). */
  activeProjectRefs(): Array<{ botId: string; projectPath: string }> {
    return [...this.active.values()].map((r) => ({ botId: this.botId, projectPath: r.projectPath }));
  }

  /** Active run for a chat in THIS registry (gate decision input). */
  activeForChat(chatId: number): { botId: string; projectPath: string } | undefined {
    const r = this.active.get(chatId);
    return r ? { botId: this.botId, projectPath: r.projectPath } : undefined;
  }

  /** Read this bot's whole persisted queue in strict FIFO order. */
  listQueued(): QueuedTask[] {
    return this.store.listQueuedAll(this.botId);
  }

  /** Remove one persisted queued row (the drainer starts it itself). */
  removeQueued(id: string): void {
    this.store.deleteQueuedTask(id);
  }

  /** Record why a queued row is still waiting. */
  setWaitReason(id: string, reason: string): void {
    this.store.updateQueueWaitReason(id, reason);
  }

  /** Read media buffers back for an already-popped/selected queue row. */
  loadQueuedPrompt(task: QueuedTask): PromptInput {
    const media = loadMedia(task.media, this.opts.mediaDir ?? "");
    return { text: task.prompt, ...(media ? { media } : {}) };
  }

  /** Remove a queued row's temp media files once it has been started. */
  cleanQueuedMedia(id: string): void {
    removeMediaDir(id, this.opts.mediaDir ?? "");
  }

  // ---- auto mode (in-memory, resets on restart) ----

  private autoChats = new Set<number>();

  setAuto(chatId: number, enabled: boolean): void {
    if (enabled) this.autoChats.add(chatId);
    else this.autoChats.delete(chatId);
  }

  isAuto(chatId: number): boolean {
    return this.autoChats.has(chatId);
  }

  // ---- context usage (in-memory, resets on restart) ----

  private contextUsage = new Map<number, number>();

  setContextUsage(chatId: number, pct: number): void {
    this.contextUsage.set(chatId, pct);
  }

  getContextUsage(chatId: number): number | undefined {
    return this.contextUsage.get(chatId);
  }

  clearContextUsage(chatId: number): void {
    this.contextUsage.delete(chatId);
  }
}
