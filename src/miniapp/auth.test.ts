import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { authenticateMiniApp, buildDataCheckString, verifyInitData } from "./auth.js";

// The only place a token literal is allowed in tests: an obvious fake value.
const TOKEN = "dummy-test-token";
const NOW_MS = 1_760_000_000_000;
const NOW_SEC = Math.floor(NOW_MS / 1000);

/** Build a genuinely signed initData the way Telegram does (key = "WebAppData"). */
function sign(fields: Record<string, string>, token = TOKEN, orderReversed = false): string {
  const dataCheckString = Object.entries(fields)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
  const secret = orderReversed
    ? createHmac("sha256", token).update("WebAppData").digest()
    : createHmac("sha256", "WebAppData").update(token).digest();
  const hash = createHmac("sha256", secret).update(dataCheckString).digest("hex");
  const params = new URLSearchParams({ ...fields, hash });
  return params.toString();
}

function makeInitData(overrides: Record<string, string> = {}, token = TOKEN, orderReversed = false): string {
  return sign(
    {
      query_id: "AAHdF6IQAAAAAN0XohDhrOrc",
      user: JSON.stringify({ id: 123, first_name: "Alice", username: "alice" }),
      auth_date: String(NOW_SEC),
      signature: "XXY",
      chat_instance: "8428209589180549439",
      ...overrides,
    },
    token,
    orderReversed,
  );
}

test("miniapp auth: data_check_string drops hash and sorts keys alphabetically", () => {
  const data = buildDataCheckString("user=%7B%7D&hash=abc&auth_date=1&query_id=q&signature=s");
  assert.equal(data, "auth_date=1\nquery_id=q\nsignature=s\nuser={}");
});

test("miniapp auth: a validly signed initData verifies and yields the user", () => {
  const result = verifyInitData(makeInitData(), TOKEN, { now: NOW_MS });
  assert.deepEqual(result, {
    ok: true,
    user: { id: 123, username: "alice", firstName: "Alice" },
    authDate: NOW_SEC,
  });
});

test("miniapp auth: the secret's key/message order is pinned (wrong order → bad-signature)", () => {
  // Signed the wrong way round (token as key, "WebAppData" as message).
  assert.deepEqual(verifyInitData(makeInitData({}, TOKEN, true), TOKEN, { now: NOW_MS }), { ok: false, code: "bad-signature" });
  // The real order verifies.
  assert.equal(verifyInitData(makeInitData(), TOKEN, { now: NOW_MS }).ok, true);
});

test("miniapp auth: any tampered field → bad-signature", () => {
  const good = new URLSearchParams(makeInitData());
  for (const key of ["user", "auth_date", "query_id", "signature"]) {
    const tampered = new URLSearchParams(good);
    tampered.set(key, tampered.get(key) + "x");
    assert.deepEqual(verifyInitData(tampered.toString(), TOKEN, { now: NOW_MS }), { ok: false, code: "bad-signature" }, key);
  }
  // A forged (not signed) user object must not pass either.
  const forged = new URLSearchParams(makeInitData());
  forged.set("user", JSON.stringify({ id: 999, first_name: "Mallory" }));
  assert.deepEqual(verifyInitData(forged.toString(), TOKEN, { now: NOW_MS }), { ok: false, code: "bad-signature" });
  // Wrong token → bad-signature.
  assert.deepEqual(verifyInitData(makeInitData(), "another-dummy-token", { now: NOW_MS }), { ok: false, code: "bad-signature" });
});

test("miniapp auth: auth_date older than 24h → expired; a custom maxAgeSec is honoured", () => {
  const stale = makeInitData({ auth_date: String(NOW_SEC - 86401) });
  assert.deepEqual(verifyInitData(stale, TOKEN, { now: NOW_MS }), { ok: false, code: "expired" });
  const fresh = makeInitData({ auth_date: String(NOW_SEC - 86399) });
  assert.equal(verifyInitData(fresh, TOKEN, { now: NOW_MS }).ok, true);
  assert.deepEqual(verifyInitData(fresh, TOKEN, { now: NOW_MS, maxAgeSec: 60 }), { ok: false, code: "expired" });
});

test("miniapp auth: missing initData → missing; non-JSON user → malformed", () => {
  assert.deepEqual(verifyInitData("", TOKEN), { ok: false, code: "missing" });
  assert.deepEqual(verifyInitData("   ", TOKEN), { ok: false, code: "missing" });
  // A correctly signed payload whose `user` is not JSON.
  const notJson = makeInitData({ user: "not-json" });
  assert.deepEqual(verifyInitData(notJson, TOKEN, { now: NOW_MS }), { ok: false, code: "malformed" });
  const notObject = makeInitData({ user: "42" });
  assert.deepEqual(verifyInitData(notObject, TOKEN, { now: NOW_MS }), { ok: false, code: "malformed" });
  assert.deepEqual(verifyInitData("auth_date=1", TOKEN), { ok: false, code: "malformed" });
});

test("miniapp auth: authenticateMiniApp returns botId and derives chatId === user.id", () => {
  const bots = [
    { id: "default", token: "dummy-token-a", allowedUsers: new Set([123]) },
    { id: "bot2", token: "dummy-token-b", allowedUsers: new Set([123]) },
  ];
  const viaBot2 = authenticateMiniApp(makeInitData({}, "dummy-token-b"), bots, { now: NOW_MS });
  assert.equal(viaBot2.ok, true);
  if (viaBot2.ok) {
    assert.equal(viaBot2.botId, "bot2");
    assert.equal(viaBot2.chatId, viaBot2.user.id);
  }
  const viaDefault = authenticateMiniApp(makeInitData({}, "dummy-token-a"), bots, { now: NOW_MS });
  assert.equal(viaDefault.ok, true);
  if (viaDefault.ok) assert.equal(viaDefault.botId, "default");
});

test("miniapp auth: signed by a known token but user not on that bot's allow-list → unauthorized/403, no fall-through", () => {
  const bots = [
    { id: "default", token: "dummy-token-a", allowedUsers: new Set([777]) },
    { id: "bot2", token: "dummy-token-b", allowedUsers: new Set([123]) },
  ];
  // Signed with default's token; 123 is allowed on bot2 but NOT on default.
  const result = authenticateMiniApp(makeInitData({}, "dummy-token-a"), bots, { now: NOW_MS });
  assert.deepEqual(result, { ok: false, code: "unauthorized", status: 403 });
});

test("miniapp auth: failures map to 401 and never leak a token", () => {
  const bots = [{ id: "default", token: TOKEN, allowedUsers: new Set([123]) }];
  assert.deepEqual(authenticateMiniApp("", bots), { ok: false, code: "missing", status: 401 });
  const badSig = authenticateMiniApp(makeInitData({}, "unknown-dummy-token"), bots, { now: NOW_MS });
  assert.deepEqual(badSig, { ok: false, code: "bad-signature", status: 401 });
  const expired = authenticateMiniApp(makeInitData({ auth_date: "1" }), bots, { now: NOW_MS });
  assert.deepEqual(expired, { ok: false, code: "expired", status: 401 });
  const malformed = authenticateMiniApp(makeInitData({ user: "nope" }), bots, { now: NOW_MS });
  assert.deepEqual(malformed, { ok: false, code: "malformed", status: 401 });
  for (const r of [badSig, expired, malformed]) {
    assert.equal(JSON.stringify(r).includes(TOKEN), false);
    assert.equal(r.status, 401);
  }
});
