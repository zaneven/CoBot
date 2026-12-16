import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Telegram Mini App initData verification (pure, no IO).
 *
 * Algorithm (Telegram "Validating data received via the Mini App"):
 *   secret_key = HMAC_SHA256(key = "WebAppData", msg = <bot_token>)
 *   data_check_string = every initData field except `hash`, sorted by key,
 *                       joined as `key=value` with "\n"
 *   hash = hex(HMAC_SHA256(key = secret_key, msg = data_check_string))
 * Note the key/message order of the first step: "WebAppData" is the KEY and
 * the bot token is the MESSAGE. Getting it backwards never verifies.
 */

export interface MiniAppUser {
  id: number;
  username?: string;
  firstName?: string;
}

export interface MiniAppAuthOk {
  ok: true;
  botId: string;
  chatId: number;
  user: MiniAppUser;
  authDate: number;
}

export type MiniAppAuthError = {
  ok: false;
  code: "missing" | "malformed" | "bad-signature" | "expired" | "unauthorized";
  status: 401 | 403;
};

export type MiniAppAuthResult = MiniAppAuthOk | MiniAppAuthError;

export type MiniAppVerifyResult =
  | { ok: true; user: MiniAppUser; authDate: number }
  | { ok: false; code: MiniAppAuthError["code"] };

/** initData is refreshed only when the Mini App is (re)opened, so it is
 *  accepted for a full day before the client must reopen the app. */
export const MINIAPP_DEFAULT_MAX_AGE_SEC = 86400;

export const MINIAPP_INIT_DATA_HEADER = "x-telegram-init-data";

/** Constant-time hex comparison; unequal lengths never match. */
function hashesEqual(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}

/** The signed payload: all fields but `hash`, sorted by key, `key=value\n…`. */
export function buildDataCheckString(initData: string): string {
  const params = new URLSearchParams(initData);
  return [...params.entries()]
    .filter(([key]) => key !== "hash")
    .sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
}

/** Verify one initData string against one bot token. */
export function verifyInitData(
  initData: string,
  botToken: string,
  opts: { maxAgeSec?: number; now?: number } = {},
): MiniAppVerifyResult {
  if (typeof initData !== "string" || initData.trim() === "") return { ok: false, code: "missing" };

  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash || !botToken) return { ok: false, code: "malformed" };

  // 1. Signature — checked before anything else is trusted.
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const expected = createHmac("sha256", secret).update(buildDataCheckString(initData)).digest("hex");
  if (!hashesEqual(expected, hash)) return { ok: false, code: "bad-signature" };

  // 2. Freshness (auth_date is unix seconds).
  const authDate = Number(params.get("auth_date"));
  const now = opts.now ?? Date.now();
  const maxAgeSec = opts.maxAgeSec ?? MINIAPP_DEFAULT_MAX_AGE_SEC;
  if (!Number.isFinite(authDate) || authDate <= 0) return { ok: false, code: "malformed" };
  const ageSec = Math.floor(now / 1000) - authDate;
  if (ageSec > maxAgeSec || ageSec < -maxAgeSec) return { ok: false, code: "expired" };

  // 3. The user object is a JSON string.
  const userRaw = params.get("user");
  if (!userRaw) return { ok: false, code: "malformed" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(userRaw);
  } catch {
    return { ok: false, code: "malformed" };
  }
  const id = (parsed as { id?: unknown } | null)?.id;
  if (typeof parsed !== "object" || parsed === null || typeof id !== "number" || !Number.isFinite(id)) {
    return { ok: false, code: "malformed" };
  }
  const u = parsed as { id: number; username?: unknown; first_name?: unknown };
  const user: MiniAppUser = { id };
  if (typeof u.username === "string") user.username = u.username;
  if (typeof u.first_name === "string") user.firstName = u.first_name;
  return { ok: true, user, authDate };
}

/**
 * Multi-bot authentication: try each bot's token in turn and stop at the first
 * signature match. A matched signature whose user is not on that bot's
 * allow-list is rejected outright (no falling through to the next bot).
 *
 * Error results never carry a token or anything derived from one.
 */
export function authenticateMiniApp(
  initData: string,
  bots: Array<{ id: string; token: string; allowedUsers: Set<number> }>,
  opts: { maxAgeSec?: number; now?: number } = {},
): MiniAppAuthResult {
  if (typeof initData !== "string" || initData.trim() === "") {
    return { ok: false, code: "missing", status: 401 };
  }
  for (const bot of bots) {
    if (!bot.token) continue;
    const result = verifyInitData(initData, bot.token, opts);
    if (!result.ok && result.code === "bad-signature") continue;
    if (!result.ok) {
      return { ok: false, code: result.code, status: 401 };
    }
    if (!bot.allowedUsers.has(result.user.id)) {
      return { ok: false, code: "unauthorized", status: 403 };
    }
    // Private chat: chat id == user id, which is the bindings primary key.
    return { ok: true, botId: bot.id, chatId: result.user.id, user: result.user, authDate: result.authDate };
  }
  return { ok: false, code: "bad-signature", status: 401 };
}
