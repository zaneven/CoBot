import Database from "better-sqlite3";
import { Store } from "./src/store/db.js";

const p = "/tmp/mig_test.db";
// 迁移前
const before = new Database(p, { readonly: true });
const cnt = (db: any, t: str) => (db.prepare(`SELECT COUNT(*) c FROM ${t}`).get() as any).c;
type str = string;
const b0 = { bindings: cnt(before, "bindings"), tasks: cnt(before, "running_tasks"), audit: cnt(before, "audit_logs"), cron: cnt(before, "cron_jobs"), queued: cnt(before, "queued_tasks") };
console.log("迁移前:", JSON.stringify(b0));
before.close();

// 构造 Store → 自动跑 migrate()
const store = new Store(p);
store.close?.();
const after = new Database(p, { readonly: true });
const a0 = { bindings: cnt(after, "bindings"), tasks: cnt(after, "running_tasks"), audit: cnt(after, "audit_logs"), cron: cnt(after, "cron_jobs"), queued: cnt(after, "queued_tasks") };
console.log("迁移后:", JSON.stringify(a0));
console.log("行数守恒:", JSON.stringify(b0) === JSON.stringify(a0) ? "✅" : "❌");

const cols = (t: string) => (after.prepare(`PRAGMA table_info(${t})`).all() as any[]).map((c) => c.name);
console.log("bindings 列:", cols("bindings").join(","));
const pk = (after.prepare("PRAGMA table_info(bindings)").all() as any[]).filter((c) => c.pk > 0).map((c) => `${c.name}(pk${c.pk})`).join(",");
console.log("bindings 主键:", pk);
const botIds = (after.prepare("SELECT bot_id, COUNT(*) c FROM bindings GROUP BY bot_id").all() as any[]);
console.log("bindings 的 bot_id 分布:", JSON.stringify(botIds));
console.log("bindings 原数据:", JSON.stringify(after.prepare("SELECT bot_id, chat_id, project_path FROM bindings").all()));
console.log("running_tasks 的 bot_id 分布:", JSON.stringify(after.prepare("SELECT bot_id, COUNT(*) c FROM running_tasks GROUP BY bot_id").all()));

// 幂等：再开一次
after.close();
const store2 = new Store(p);
store2.close?.();
const again = new Database(p, { readonly: true });
console.log("二次 migrate 后 bindings 行数:", cnt(again, "bindings"), "| tasks:", cnt(again, "running_tasks"));
again.close();
process.exit(0);
