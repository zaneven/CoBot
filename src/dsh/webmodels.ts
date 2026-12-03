import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import type { Agent } from "node:https";
import { HttpsProxyAgent } from "https-proxy-agent";
import { SocksProxyAgent } from "socks-proxy-agent";
import { detectProxyUrl } from "../util/proxy.js";

/**
 * Model catalog from the local `dsh --profile web` service.
 *
 * ## Why not a REST endpoint
 *
 * dsh's web API is not REST. Every model operation is a Typert Remote method
 * multiplexed over a single RPC envelope, served from `/api/<namespace>/<method>`
 * by `dsh-client-connection` (package `@deepseek-ai/dsh-client-connection`,
 * `rpcFetchHandler`) and dispatched by `@deepseek-ai/dsh-api-gateway`. The web
 * UI's own model picker reads `session/modelCatalog` (see
 * `dsh-client-ui-model-selection/lib/client.js` → `ctx.remote.session.modelCatalog()`),
 * which returns exactly what the running service considers routable:
 *
 *     { default: { provider, model }, groups: [{ id, name, models: [{ id, name }] }], failures: [] }
 *
 * So `GET /api/models` 404s by design — that path is not an endpoint. This
 * module speaks the real envelope:
 *
 *     POST /api/session/modelCatalog
 *     { "type": "client-request", "rpcId": "<uuid>",
 *       "method": "session/modelCatalog", "payload": { "args": {} } }
 *     → { "type": "server-response", "rpcId": "<uuid>",
 *         "result": { "ok": true, "value": <ModelCatalog> } }
 *
 * ## Authentication
 *
 * dsh web never serves anonymous API calls. `BrowserAuth` (`dsh-client-connection`)
 * mints a per-process random launch token and prints it as `?token=` in the
 * `dsh web: <url>` line. That token is held only in memory (a `WeakMap` keyed by
 * the app context) — it is not written to `~/.dsh`, so it cannot be discovered
 * from disk; the operator has to copy it into `dsh.webToken` (or put the whole
 * printed URL in `dsh.webUrl`, whose `?token=` is picked up automatically).
 *
 * Exchange: `GET /connect?token=<token>&interactions=none` → `302` with
 * `Set-Cookie: dsh-auth-<sha256(authority)>=v2.…` (signed, HttpOnly, host-bound).
 * The cookie is host-bound, so it is only ever sent back to the same authority.
 *
 * ## Proxy
 *
 * AGENTS.md §6 requires a proxy agent on outbound HTTP. The dsh web service is
 * normally a loopback / LAN / tailnet address, where a local proxy cannot route
 * correctly — so local targets go direct, and everything else uses the same
 * `HttpsProxyAgent` / `SocksProxyAgent` injection as the rest of `src/util`.
 * `DSH_WEB_PROXY` forces a proxy for any target.
 */

/** Result of one catalog fetch: ids in the bot's `provider/model` spelling. */
export interface DshWebCatalogResult {
  /** `provider/model` ids, deduped, in catalog order. */
  models: string[];
  /** The service's own default selection (`provider/model`), when advertised. */
  defaultModel?: string;
  /** Providers whose catalog lookup failed inside dsh, as one-line strings. */
  failures: string[];
  /** Wall-clock duration of the fetch, for the /models note. */
  elapsedMs: number;
  /** Endpoint the catalog came from (host only; never carries the token). */
  endpoint: string;
}

export interface DshWebFetchOptions {
  /** Base URL, e.g. `http://100.66.91.89:3080` (a `?token=` here is honoured). */
  url: string;
  /** Launch token from `dsh web: <url>`. Already-redacted in every log line. */
  token?: string;
  /** Extra candidate tokens, most-recent first — used when the token rotated
   *  (every `dsh web` restart mints a new one). Tried in order after `token`. */
  tokens?: string[];
  timeoutMs?: number;
  /** Test seam: replace the HTTP layer entirely. */
  request?: typeof rawRequest;
  /** Test seam: clock. */
  now?: () => number;
}

/** One HTTP exchange, redirects NOT followed (the connect handshake needs the 302). */
export interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/**
 * Pure parser for the `session/modelCatalog` value. Tolerates drift: unknown
 * shapes yield no models instead of throwing, so a newer dsh can never break
 * `/models` — the discovery chain just falls through to ACP.
 */
export function parseDshWebCatalog(value: unknown): { models: string[]; defaultModel?: string; failures: string[] } {
  const models: string[] = [];
  const failures: string[] = [];
  if (!isRecord(value)) return { models, failures };

  // `groups` is the documented shape; `providers` is accepted as a lenient alias.
  const groups = Array.isArray(value.groups) ? value.groups : Array.isArray(value.providers) ? value.providers : [];
  for (const group of groups) {
    if (!isRecord(group) || typeof group.id !== "string" || !group.id) continue;
    const entries = Array.isArray(group.models) ? group.models : [];
    for (const entry of entries) {
      const id = typeof entry === "string" ? entry : isRecord(entry) && typeof entry.id === "string" ? entry.id : undefined;
      if (!id) continue;
      const full = `${group.id}/${id}`;
      if (!models.includes(full)) models.push(full);
    }
  }

  if (Array.isArray(value.failures)) {
    for (const failure of value.failures) {
      if (!isRecord(failure)) continue;
      const id = typeof failure.id === "string" ? failure.id : "provider";
      const message = typeof failure.message === "string" ? failure.message : "未知错误";
      failures.push(`${id}: ${oneLine(message)}`);
    }
  }

  let defaultModel: string | undefined;
  const def = value.default;
  if (isRecord(def) && typeof def.provider === "string" && typeof def.model === "string") {
    defaultModel = `${def.provider}/${def.model}`;
  }
  return { models, defaultModel, failures };
}

/** Pull someone's `?token=` out of a pasted web URL, if they pasted the printed one. */
export function tokenFromWebUrl(rawUrl: string): { url: string; token?: string } {
  try {
    const parsed = new URL(rawUrl);
    const token = parsed.searchParams.get("token") ?? undefined;
    if (token) parsed.searchParams.delete("token");
    return { url: parsed.toString(), token };
  } catch {
    return { url: rawUrl, token: undefined };
  }
}

/** Extract the `dsh-auth-*` pair from a Set-Cookie header list. */
export function cookieFromSetCookie(headers: Record<string, string | string[] | undefined>): string | undefined {
  const raw = headers["set-cookie"];
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  for (const line of list) {
    const pair = line.split(";", 1)[0]?.trim();
    if (pair && pair.startsWith("dsh-auth-")) return pair;
  }
  return undefined;
}

/**
 * Fetch the catalog from the running web service. Throws on transport/auth/
 * protocol failure — `listDshModels` catches it and degrades to the next layer.
 */
export async function fetchDshWebModels(opts: DshWebFetchOptions): Promise<DshWebCatalogResult> {
  const now = opts.now ?? Date.now;
  const request = opts.request ?? rawRequest;
  const started = now();
  const { url: baseUrl, token: urlToken } = tokenFromWebUrl(opts.url);
  const base = baseUrl.replace(/\/+$/, "");
  const timeoutMs = opts.timeoutMs ?? 5000;
  const endpoint = hostOf(base);

  // A `dsh web` restart mints a new launch token, so a token pasted into config
  // goes stale. Walk the candidates (explicit → from the URL → recovered from
  // the launch log) and take the first one the service still accepts.
  const candidates = Array.from(
    new Set(
      [opts.token?.trim(), urlToken, ...(opts.tokens ?? [])]
        .map((t) => t?.trim())
        .filter((t): t is string => Boolean(t)),
    ),
  );
  if (!candidates.length) throw new Error("未配置 dsh.webToken（dsh web 启动时打印的 ?token=）");

  let cookie: string | undefined;
  let rejected = 0;
  for (const candidate of candidates) {
    const connect = await request(`${base}/connect?token=${encodeURIComponent(candidate)}&interactions=none`, {
      method: "GET",
      timeoutMs,
    });
    if (connect.status === 401 || connect.status === 403) {
      rejected += 1;
      continue; // stale token — try the next candidate
    }
    if (connect.status < 300 || connect.status >= 400) throw new Error(`dsh web /connect 返回 HTTP ${connect.status}`);
    cookie = cookieFromSetCookie(connect.headers);
    if (!cookie) throw new Error("dsh web /connect 未下发会话 cookie");
    break;
  }
  if (!cookie) {
    const why =
      candidates.length === 1
        ? "token 可能已过期"
        : `已尝试 ${rejected || candidates.length} 个 token 均被拒（重启过服务的话让 CoBot 从启动日志读取新 token）`;
    throw new Error(`dsh web 拒绝访问（${why}）`);
  }

  const rpcId = randomUUID();
  const body = JSON.stringify({
    type: "client-request",
    rpcId,
    method: "session/modelCatalog",
    payload: { args: {} },
  });
  const res = await request(`${base}/api/session/modelCatalog`, {
    method: "POST",
    timeoutMs,
    body,
    headers: { "content-type": "application/json", cookie },
  });
  if (res.status === 401 || res.status === 403) throw new Error(`dsh web 拒绝访问（HTTP ${res.status}，token 可能已过期）`);
  if (res.status < 200 || res.status >= 300) throw new Error(`dsh web 模型目录返回 HTTP ${res.status}`);

  let payload: unknown;
  try {
    payload = JSON.parse(res.body);
  } catch {
    throw new Error("dsh web 模型目录不是 JSON");
  }
  if (!isRecord(payload) || payload.type !== "server-response") throw new Error("dsh web 模型目录响应格式异常");
  const result = payload.result;
  if (!isRecord(result) || result.ok !== true) {
    const err = isRecord(result) && isRecord(result.error) ? result.error : undefined;
    const message = err && typeof err.message === "string" ? err.message : "未知错误";
    throw new Error(`dsh web 模型目录调用失败：${oneLine(message)}`);
  }

  const parsed = parseDshWebCatalog(result.value);
  if (!parsed.models.length) throw new Error("dsh web 返回了空的模型目录");
  return { ...parsed, elapsedMs: now() - started, endpoint };
}

// ── Launch-line recovery ───────────────────────────────────────────────────
//
// The launch token lives in memory only, and it rotates on every `dsh web`
// restart — so a token copied into config.yaml goes stale exactly when the
// machine reboots. pm2, however, keeps the printed `dsh web: <url>?token=` line
// in its out/err logs. Reading the newest accepted token from there keeps the
// web layer working across restarts with zero manual steps.

/** Log files pm2 writes the launch line to (checked in order). */
export const DEFAULT_WEB_LOG_PATHS = ["~/.dsh/logs/web/pm2-out.log", "~/.dsh/logs/web/pm2-err.log"];

/** Cap on rotated tokens carried into one handshake walk. */
const MAX_TOKEN_CANDIDATES = 32;

export interface DshWebEndpoint {
  /** Base URL without query, e.g. `http://100.66.91.89:3080`. */
  url: string;
  /** Launch tokens seen for this authority, most recent first. */
  tokens: string[];
  /** Where the endpoint was recovered from (log path). */
  source: string;
}

/** Every `<url>?token=` launch line in a log dump, in file order. */
export function parseLaunchLines(text: string): { url: string; token: string }[] {
  const hits: { url: string; token: string }[] = [];
  const re = /(https?:\/\/[^\s"'<>|]+?)\/?\?token=([A-Za-z0-9_%.-]+)/g;
  for (const match of text.matchAll(re)) {
    const rawUrl = match[1];
    const rawToken = match[2];
    if (!rawUrl || !rawToken) continue;
    let token = rawToken;
    try {
      token = decodeURIComponent(rawToken);
    } catch {
      /* keep the raw form */
    }
    hits.push({ url: rawUrl.replace(/\/+$/, ""), token });
  }
  return hits;
}

export interface DetectEndpointOptions {
  /** Log files to scan (defaults to {@link DEFAULT_WEB_LOG_PATHS}). */
  paths?: string[];
  /** Only accept launch lines for this authority (host[:port]). */
  host?: string;
  /** Test seam: file reader. */
  read?: (path: string) => string;
}

/**
 * Recover the running service's URL + launch tokens from its pm2 log. Returns
 * undefined when no launch line is on disk — callers then skip the web layer.
 */
export async function detectWebEndpoint(opts: DetectEndpointOptions = {}): Promise<DshWebEndpoint | undefined> {
  const read = opts.read ?? ((path: string) => readFileSync(expandHome(path), "utf8"));
  for (const path of opts.paths ?? DEFAULT_WEB_LOG_PATHS) {
    let text: string;
    try {
      text = read(path);
    } catch {
      continue; // missing/unreadable log: try the next one
    }
    const hits = parseLaunchLines(text);
    const latest = hits[hits.length - 1];
    if (!latest) continue;
    if (opts.host && hostOf(latest.url) !== opts.host) continue;
    // Most recent first: the last launch line belongs to the newest process.
    const tokens: string[] = [];
    for (let i = hits.length - 1; i >= 0 && tokens.length < MAX_TOKEN_CANDIDATES; i -= 1) {
      const token = hits[i]?.token;
      if (token && !tokens.includes(token)) tokens.push(token);
    }
    return { url: latest.url, tokens, source: path };
  }
  return undefined;
}

function expandHome(path: string): string {
  const home = process.env.HOME ?? homedir();
  return path.startsWith("~/") ? `${home}/${path.slice(2)}` : path;
}

// ── HTTP plumbing ─────────────────────────────────────────────────────────

export function rawRequest(
  urlStr: string,
  opts: { method: string; timeoutMs: number; body?: string; headers?: Record<string, string> },
): Promise<RawResponse> {
  const url = new URL(urlStr);
  const agent = agentFor(url);
  const send = url.protocol === "https:" ? httpsRequest : httpRequest;
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.body !== undefined) headers["content-length"] = String(Buffer.byteLength(opts.body));

  return new Promise<RawResponse>((resolve, reject) => {
    const req = send(url, { method: opts.method, headers, agent }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        }),
      );
      res.on("error", reject);
    });
    req.on("error", reject);
    req.setTimeout(opts.timeoutMs, () => req.destroy(new Error(`dsh web 请求超时（${opts.timeoutMs}ms）`)));
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

/**
 * Pick the agent for one target. Local/LAN/tailnet addresses go direct (a local
 * proxy would misroute them); everything else uses the shared proxy detection.
 */
export function agentFor(url: URL): Agent | undefined {
  const forced = process.env.DSH_WEB_PROXY?.trim();
  const proxy = forced || (isLocalTarget(url.hostname) ? undefined : detectProxyUrl());
  if (!proxy) return undefined;
  return proxy.startsWith("socks") ? new SocksProxyAgent(proxy) : new HttpsProxyAgent(proxy);
}

/** Loopback, RFC1918 and CGNAT (the 100.64/10 range tailscale uses). */
export function isLocalTarget(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host === "::1" || host.endsWith(".local") || host.endsWith(".internal")) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (a === 127 || a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function hostOf(rawUrl: string): string {
  try {
    return new URL(rawUrl).host;
  } catch {
    return "(invalid url)";
  }
}

/** Collapse a possibly-multiline error message to one line for the note. */
export function oneLine(text: string, max = 120): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
