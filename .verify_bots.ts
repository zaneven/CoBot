import { normalizeTelegramBots, tokenFingerprint } from "./src/config.js";

const legacy = normalizeTelegramBots({} as any, "legacy-token-123", new Set([111]));
console.log("无 bots 字段 →", legacy.map((b) => `${b.id}:${tokenFingerprint(b.token)}`).join(" "));

const twoBots = normalizeTelegramBots(
  { telegram: { bots: [{ token: "aaa:bbb" }, { id: "dsh-bot", token: "ccc:ddd", allowedUsers: [42], engine: "dsh", model: "od/deepseek-v4.1-flash", defaultProject: "/Users/a1/Develop" }] } } as any,
  undefined,
  new Set([6713836144]),
);
for (const b of twoBots) {
  console.log(`bot id=${b.id} fp=${tokenFingerprint(b.token)} users=${[...b.allowedUsers].join("/")} engine=${b.engine ?? "-"} project=${b.defaultProject ?? "-"}`);
}

// 重复 token 必须拒绝，且报错只含指纹
try {
  normalizeTelegramBots({ telegram: { bots: [{ id: "a", token: "same:token" }, { id: "b", token: "same:token" }] } } as any, undefined, new Set());
  console.log("❌ 重复 token 未被拒绝");
} catch (e) {
  const msg = String((e as Error).message);
  console.log("重复 token 报错:", msg);
  console.log("报错里没有完整 token:", !msg.includes("same:token") ? "✅" : "❌");
}
process.exit(0);
