/**
 * Global concurrency gate (M2): a pure decision function, so it can be unit
 * tested without touching the registry, the store, or the process's live state.
 *
 * Rules (fixed semantics, see docs/multi_bot_design.md §4):
 *  - same project already running → `project_busy` (most specific reason wins);
 *  - this bot is at its own cap (botMax, defaulting to the global cap) →
 *    `at_capacity`;
 *  - the whole process is at the global cap → `at_capacity`.
 *
 * "At the cap" means the running count is already >= the limit, i.e. exactly
 * `maxParallelTasks` running tasks already consume every slot.
 */

export type WaitReason = "project_busy" | "at_capacity";

export interface ActiveTaskRef {
  botId: string;
  projectPath: string;
}

export interface DecideStartInput {
  projectPath: string;
  botId: string;
  /** Every task currently running, across all bots in this process. */
  active: ActiveTaskRef[];
  /** Process-wide parallel limit (config.concurrency.maxParallelTasks). */
  globalMax: number;
  /** Per-bot override; defaults to globalMax when omitted. */
  botMax?: number;
}

export type StartDecision = { ok: true } | { ok: false; reason: WaitReason };

/** Normalize a project path for comparison: no trailing slash except root. */
function normalizeProject(p: string): string {
  if (p.length > 1 && p.endsWith("/")) return p.replace(/\/+$/, "") || "/";
  return p;
}

/**
 * Decide whether a queued/just-submitted task may start now.
 *
 * Pure: reads only its argument. The caller owns the "decide + start is
 * synchronous" invariant (no await in between), which is what makes this safe
 * without a lock.
 */
export function decideStart(input: DecideStartInput): StartDecision {
  const { projectPath, botId, active, globalMax, botMax } = input;
  const project = normalizeProject(projectPath);

  // 1. Same project already running → project_busy. Checked first: it is the
  //    more specific, actionable reason.
  if (active.some((a) => normalizeProject(a.projectPath) === project)) {
    return { ok: false, reason: "project_busy" };
  }

  // 2. This bot's own slot cap. The effective cap inherits the global value
  //    when the bot does not override it.
  const perBotMax = botMax ?? globalMax;
  const botRunning = active.filter((a) => a.botId === botId).length;
  if (botRunning >= perBotMax) return { ok: false, reason: "at_capacity" };

  // 3. Process-wide cap.
  if (active.length >= globalMax) return { ok: false, reason: "at_capacity" };

  return { ok: true };
}

export interface DescribeContext {
  /** Project path shown in the project_busy message. */
  projectPath?: string;
  /** Limit shown in the at_capacity message (e.g. 3). */
  limit?: number;
}

/** Render a stored wait reason as one short Chinese line for /queue and /tasks. */
export function describeWaitReason(reason: WaitReason, ctx: DescribeContext = {}): string {
  if (reason === "project_busy") {
    return ctx.projectPath ? `同项目任务运行中（${ctx.projectPath}）` : "同项目任务运行中";
  }
  return ctx.limit !== undefined ? `已达并行上限（${ctx.limit}）` : "已达并行上限";
}

/** Coerce a raw DB value into a WaitReason (unknown values → undefined). */
export function parseWaitReason(raw: string | null | undefined): WaitReason | undefined {
  return raw === "project_busy" || raw === "at_capacity" ? raw : undefined;
}
