import { getSharedDshClient } from "./src/dsh/client.js";
import { buildDshEnv } from "./src/dsh/env.js";
import { collectDshModelIds, resetDshModelsCache } from "./src/dsh/models.js";
import { runDsh } from "./src/dsh/driver.js";

const client = getSharedDshClient({ env: buildDshEnv({ permissionMode: "workspace-write" }) });
await client.init();
const s = await client.newSession(process.cwd());
const opts = s.configOptions ?? client.configOptions();
const { models } = collectDshModelIds(opts);
console.log("ACP 广告模型数:", models.length);
console.log("provider 分组:", [...new Set(models.map((m) => m.split("/")[0]))].join(" "));
console.log("含 od:", models.filter((m) => m.startsWith("od/")).join(" "));
void client.closeSession(s.sessionId);

// 真跑一轮 od 模型
let init = "", finalText = "", err = "";
for await (const ev of runDsh({ prompt: { text: "只回复两个字：正常" }, cwd: process.cwd(), model: "od/deepseek-v4.1-flash", timeoutMs: 90_000 })) {
  if (ev.kind === "init") init = ev.model;
  else if (ev.kind === "done") finalText = ev.text;
  else if (ev.kind === "error") err = ev.message;
}
console.log("\ninit:", init);
console.log("错误:", err || "无");
console.log("回复:", (finalText || "(空)").slice(0, 100));
process.exit(0);
