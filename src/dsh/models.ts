import type { Config } from "../config.js";
import type { SwitchableModels } from "../claude/models.js";
import { getSharedDshClient, type DshAcpClient } from "./client.js";
import { buildDshEnv } from "./env.js";
import { fetchDshWebModels, detectWebEndpoint, oneLine, type DshWebCatalogResult, type DshWebEndpoint } from "./webmodels.js";
import type { AcpConfigOption } from "./types.js";
import { logger } from "../util/logger.js";

/**
 * Model discovery for the dsh engine's /models pick list.
 *
 * Three layers, tried in order, each degrading to the next instead of throwing:
 *
 *  1. **Local dsh web API** (`dsh.webUrl`) — the most authoritative source: it is
 *     what the running service itself lists as routable, with the operator's
 *     configured providers and account routes. See `webmodels.ts` for the wire
 *     protocol and why it is an RPC call rather than a REST path.
 *  2. **ACP advertised catalog** — the runtime's own `model` config option on a
 *     throwaway session. Live and credential-aware; needs a runtime boot.
 *  3. **`dsh.models`** — the curated static list from config.yaml.
 *
 * The runtime is shared with runs, so layer 2 only pays for the boot (and one
 * `session/new`) on the first call after the bot starts.
 */

/** Convert one advertised value `["provider","model"]` into the `provider/model`
 *  id the bot stores on the binding (same spelling as other engines). Bare
 *  model names are passed through unchanged. */
export function normalizeDshModelId(value: string): string {
  const tuple = parseDshModelTuple(value);
  if (tuple) return `${tuple[0]}/${tuple[1]}`;
  return value.trim();
}

/** Parse `["provider","model"]` (or a bare name) into a tuple. */
export function parseDshModelTuple(value: string): [string, string] | undefined {
  const t = value.trim();
  if (!t.startsWith("[")) return undefined;
  try {
    const raw = JSON.parse(t) as unknown;
    if (Array.isArray(raw) && raw.length === 2 && typeof raw[0] === "string" && typeof raw[1] === "string") {
      return [raw[0], raw[1]];
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** Model id (`provider/model` or bare name) → the ACP config value. */
export function mapDshModelValue(model: string): string {
  const m = model.trim();
  const tuple = parseDshModelTuple(m);
  if (tuple) return JSON.stringify(tuple);
  const slash = m.indexOf("/");
  if (slash > 0) {
    const provider = m.slice(0, slash);
    const id = m.slice(slash + 1);
    if (provider && id) return JSON.stringify([provider, id]);
  }
  // Bare model name: the runtime resolves it against the default provider route.
  return JSON.stringify(["deepseek-official", m]);
}

/** Flatten a config option's (possibly grouped) entries into pick ids. */
export function collectDshModelIds(options: AcpConfigOption[]): { models: string[]; notes: string[] } {
  const modelOpt = options.find((o) => o.id === "model");
  const entries = (modelOpt as { options?: unknown } | undefined)?.options;
  const models: string[] = [];
  const notes: string[] = [];
  const seen = new Set<string>();
  const walk = (nodes: unknown): void => {
    if (!Array.isArray(nodes)) return;
    for (const node of nodes) {
      if (!node || typeof node !== "object") continue;
      const n = node as { value?: unknown; name?: unknown; group?: unknown; options?: unknown };
      if (typeof n.value === "string") {
        const id = normalizeDshModelId(n.value);
        if (!seen.has(id)) {
          seen.add(id);
          models.push(id);
        }
      } else {
        if (typeof n.group === "string") notes.push(`分组: ${n.group}${typeof n.name === "string" ? ` (${n.name})` : ""}`);
        walk(n.options);
      }
    }
  };
  walk(entries);
  return { models, notes };
}

/** Cache window for the advertised catalog (it only changes on credential/model
 *  changes, which also bump a fresh session's options). */
const SUCCESS_TTL_MS = 10 * 60 * 1000;
const FAILURE_TTL_MS = 60 * 1000;

/** Which layer produced a pick list — surfaced in the note so the user can tell
 *  a live web catalog from a stale static fallback at a glance. */
export type DshModelSource = "web" | "acp" | "static";

export interface DshModelsList extends SwitchableModels {
  source: DshModelSource;
}

interface CacheEntry {
  at: number;
  result: DshModelsList;
  /** Whether discovery itself failed (static fallback). Chooses the TTL — a
   *  non-empty curated list must not make a failure look like a success. */
  failed: boolean;
}
let cache: CacheEntry | undefined;
let inflight: Promise<DshModelsList> | undefined;

export function resetDshModelsCache(): void {
  cache = undefined;
  inflight = undefined;
}

/** Merge curated entries and discovered ids, preserving order, deduped, capped. */
export function mergeDshModelIds(...lists: string[][]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    for (const m of list) {
      const id = m.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
  }
  return out.slice(0, 50);
}

/**
 * Test seam: which layers run and what they return. Production never passes it —
 * the real `fetchDshWebModels` / ACP session do the work.
 */
export interface DshModelDeps {
  /** Layer 1 replacement. Throw to simulate failure. */
  web?: () => Promise<Pick<DshModelsList, "models" | "defaultModel" | "note" | "source">>;
  /** Launch-line endpoint recovery replacement (used when `dsh.webUrl` is unset). */
  detect?: () => Promise<DshWebEndpoint | undefined>;
  /** Layer 2 replacement: the advertised ids. Throw to simulate failure. */
  acp?: string[] | (() => Promise<string[]> | string[]);
  /** Clock, for TTL tests. */
  now?: () => number;
}

/** Layer 1 as an injectable call. */
/** Keep only the catalog entries this machine's ACP runtime will actually accept.
 *
 *  The web service advertises everything the signed-in account can reach (officially
 *  ~45 routes: `od/*`, `antigravity/*`, `deepseek-account/*` …), but the headless
 *  `dsh --profile acp` runtime CoBot spawns advertises a much smaller set. A model
 *  from the web-only tail is rejected by `session/set_model` and the turn dies with
 *  an unrelated credential error, so filtering here is what keeps `/models` honest.
 */
export function filterToAdvertised(
  catalogModels: string[],
  advertised: string[],
): { models: string[]; dropped: number } {
  const norm = (value: string) => normalizeDshModelId(value);
  const runnable = new Set(advertised.map(norm));
  if (!runnable.size) return { models: catalogModels, dropped: 0 };
  const models = catalogModels.filter((m) => runnable.has(norm(m)));
  return { models, dropped: catalogModels.length - models.length };
}

/** ACP ids for filtering, or undefined when they cannot be learned (test seams). */
async function advertisedModelIds(config: Config, deps: DshModelDeps): Promise<string[] | undefined> {
  if (deps.acp !== undefined) return await resolveAcpIds(deps.acp);
  if (deps.web !== undefined) return undefined; // a stubbed web layer has no runtime to ask
  try {
    return await acpAdvertisedModelIds(config);
  } catch (err) {
    logger.debug({ err: String(err) }, "acp catalog unavailable; keeping the unfiltered web list");
    return undefined;
  }
}

async function fromWeb(
  config: Config,
  deps: DshModelDeps,
): Promise<Pick<DshModelsList, "models" | "defaultModel" | "note" | "source"> | undefined> {
  if (deps.web) {
    // Test seam: use the stubbed catalog, but still honour the ACP intersection
    // when the test supplied advertised ids.
    const stubbed = await deps.web();
    const advertised = deps.acp !== undefined ? await resolveAcpIds(deps.acp) : [];
    if (!advertised.length) return stubbed;
    return { ...stubbed, models: filterToAdvertised(stubbed.models, advertised).models };
  }
  // Configured URL wins; otherwise recover it (and its rotating launch token)
  // from the pm2 log, so the web layer works after a restart with no config edit.
  const detected = config.dsh?.webUrl ? undefined : await (deps.detect ?? detectWebEndpoint)();
  const url = config.dsh?.webUrl ?? detected?.url;
  if (!url) return undefined;
  const catalog: DshWebCatalogResult = await fetchDshWebModels({
    url,
    token: config.dsh?.webToken,
    tokens: detected?.tokens,
    timeoutMs: config.dsh?.webTimeoutMs,
  });
  const advertised = await advertisedModelIds(config, deps);
  const filtered = advertised?.length
    ? filterToAdvertised(catalog.models, advertised)
    : { models: catalog.models, dropped: 0 };
  const models = mergeDshModelIds(config.dsh?.models ?? [], filtered.models);
  if (!models.length) return undefined; // web listed only unrunnable routes → treat as a miss
  const failureNote = catalog.failures.length ? ` · ${catalog.failures.slice(0, 2).join(" / ")}` : "";
  const dropNote = filtered.dropped ? `，已排除 ${filtered.dropped} 个仅 Web/Desktop 支持` : "";
  const autoNote = detected ? `，自动识别自 ${detected.source.replace(/.*\//, "")}` : "";
  return {
    models,
    defaultModel: catalog.defaultModel,
    source: "web",
    note:
      `本地 dsh web 提供 ${catalog.models.length} 个模型，本机可运行 ${filtered.models.length} 个` +
      `（${catalog.endpoint}，${(catalog.elapsedMs / 1000).toFixed(1)}s${autoNote}${dropNote}，缓存 10 分钟）${failureNote}`,
  };
}

/**
 * /models pick list: local dsh web → ACP-advertised catalog → curated
 * `dsh.models` static config. Never throws; `source` says which layer answered.
 */
export async function listDshModels(config: Config, deps: DshModelDeps = {}): Promise<DshModelsList> {
  const clock = deps.now ?? Date.now;
  const now = clock();
  if (cache && now - cache.at < (cache.failed ? FAILURE_TTL_MS : SUCCESS_TTL_MS)) {
    return cache.result;
  }
  if (inflight) return inflight;

  inflight = (async (): Promise<DshModelsList> => {
    // The whole chain clears `inflight` on every exit path — including the web
    // short-circuit, which used to leave it set and pin the cache forever.
    try {
      return await discoverDshModels(config, deps, clock);
    } finally {
      inflight = undefined;
    }
  })();
  return inflight;
}

async function discoverDshModels(config: Config, deps: DshModelDeps, clock: () => number): Promise<DshModelsList> {
  const staticModels = config.dsh?.models ?? [];

  // Layer 1 — local dsh web: configured `dsh.webUrl`, or the endpoint recovered
  // from the service's own launch log (which also carries its rotating token).
  let webError: string | undefined;
  try {
    const viaWeb = await fromWeb(config, deps);
    if (viaWeb && viaWeb.models.length) {
      // Log the URL and count only — never the token.
      logger.info(
        { url: config.dsh?.webUrl ?? "(auto-detected)", models: viaWeb.models.length },
        "dsh models discovered from local web service",
      );
      const result: DshModelsList = { ...viaWeb, source: "web" };
      cache = { at: clock(), result, failed: false };
      return result;
    }
    // Only surface "no models" as a web failure when we actually had an endpoint;
    // a bot that never configured one keeps the note clean.
    if (viaWeb || config.dsh?.webUrl) webError = "web 未返回模型";
  } catch (err) {
    webError = oneLine(String(err instanceof Error ? err.message : String(err)));
    logger.warn(
      { url: config.dsh?.webUrl ?? "(auto-detected)", err: webError },
      "dsh web model discovery failed; falling back to ACP",
    );
  }

  // Layer 2 — ACP advertised catalog.
  try {
    const t0 = clock();
    const models = deps.acp !== undefined ? await resolveAcpIds(deps.acp) : await acpAdvertisedModelIds(config);
    const merged = mergeDshModelIds(staticModels, models);
    const fallback = webError ? `· web 不可用（${webError}），` : "";
    const result: DshModelsList = {
      models: merged,
      source: "acp",
      note: `已从 DeepSeek Harness 获取 ${models.length} 个模型（${fallback}${((clock() - t0) / 1000).toFixed(1)}s，缓存 10 分钟）`,
    };
    cache = { at: clock(), result, failed: false };
    return result;
  } catch (err) {
    logger.warn({ err: String(err) }, "dsh acp model discovery failed");
    const acpReason = oneLine(err instanceof Error ? err.message : String(err));
    const reason = webError ? `web: ${webError}；ACP: ${acpReason}` : acpReason;
    const result: DshModelsList = {
      models: mergeDshModelIds(staticModels),
      source: "static",
      note: `⚠️ 未能获取 DeepSeek Harness 模型列表（${reason}），仅显示配置列表`,
    };
    cache = { at: clock(), result, failed: true };
    return result;
  }
}

async function resolveAcpIds(acp: NonNullable<DshModelDeps["acp"]>): Promise<string[]> {
  return typeof acp === "function" ? await acp() : acp;
}

/** Layer 2's real implementation: boot the runtime and read the advertised list. */
async function acpAdvertisedModelIds(config: Config): Promise<string[]> {
  const client = getSharedDshClient({
    executable: config.dsh?.path,
    // Same env the runs use, so the catalog comes from the same credentials
    // and the same proxy the turn will use.
    env: buildDshEnv({ permissionMode: config.dsh?.permissionMode ?? "workspace-write" }),
  });
  // A throwaway session is the cheapest way to make the runtime publish its
  // catalog; it is closed right after so it never shows up as a live session.
  const session = await client.newSession(process.cwd());
  const { models, notes } = collectDshModelIds(session.configOptions ?? client.configOptions());
  const sid = session.sessionId;
  if (sid) void client.closeSession(sid);
  if (notes.length) logger.debug({ notes }, "dsh acp catalog groups");
  return models;
}

/** Reasoning effort levels advertised by the runtime (static fallback when the
 *  catalog is unavailable). */
export const DSH_EFFORT_LEVELS = ["off", "low", "high", "max"] as const;

/** The runtime's advertised default effort, for /models' status line. */
export function dshDefaultEffort(client: DshAcpClient): string | undefined {
  const opt = client.configOptions().find((o) => o.id === "reasoning_effort") as { currentValue?: string } | undefined;
  return opt?.currentValue;
}
