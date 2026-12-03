import { listDshModels, resetDshModelsCache } from "./src/dsh/models.js";
import { runDsh } from "./src/dsh/driver.js";

const config = { dsh: { models: [] } } as unknown as Parameters<typeof listDshModels>[0];
resetDshModelsCache();
const l = await listDshModels(config, {});
console.log("=== /models 最终列表 ===");
console.log("source:", l.source, "| 模型数:", l.models.length);
console.log("分组:", [...new Set(l.models.map((m) => m.split("/")[0]))].join(" "));
console.log("note:", l.note);

async function tryRun(model: string): Promise<void> {
  let init = "", text = "", err = "";
  const t0 = Date.now();
  for await (const ev of runDsh({ prompt: { text: "只回复两个字：正常" }, cwd: process.cwd(), model, timeoutMs: 60_000 })) {
    if (ev.kind === "init") init = ev.model;
    else if (ev.kind === "done") text = ev.text;
    else if (ev.kind === "error") err = ev.message;
  }
  console.log(`\n[${model}] init=${init} | 错误=${err || "无"} | 回复=${(text || "(空)").slice(0, 40)} | ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

await tryRun("workbuddy/gemini-3.8-flash");
await tryRun("shangtang/sensenova-6.8-flash-lite");
process.exit(0);
