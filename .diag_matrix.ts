import { listDshModels, resetDshModelsCache } from "./src/dsh/models.js";
import { runDsh } from "./src/dsh/driver.js";

const config = { dsh: { models: [] } } as unknown as Parameters<typeof listDshModels>[0];
resetDshModelsCache();
const l = await listDshModels(config, {});
console.log("模型数:", l.models.length);
for (const g of ["od", "shangtang", "workbuddy", "workbuddy-global", "deepseek-account"]) {
  console.log(`  ${g}:`, l.models.filter((m) => m.startsWith(g + "/")).join(" "));
}

async function tryRun(model: string): Promise<void> {
  let init = "", text = "", err = "";
  const t0 = Date.now();
  for await (const ev of runDsh({ prompt: { text: "只回复两个字：正常" }, cwd: process.cwd(), model, timeoutMs: 150_000 })) {
    if (ev.kind === "init") init = ev.model;
    else if (ev.kind === "done") text = ev.text;
    else if (ev.kind === "error") err = ev.message;
  }
  console.log(`\n[${model}]\n  init=${init}\n  错误=${err || "无"}\n  回复=${(text || "(空)").slice(0, 60)}\n  ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

for (const m of process.argv.slice(2)) await tryRun(m);
process.exit(0);
