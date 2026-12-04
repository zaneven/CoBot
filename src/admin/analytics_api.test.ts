import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { AdminServer } from "./server.js";
import { Store, type AuditLog } from "../store/db.js";
import { Registry } from "../registry/registry.js";
import { loadConfig } from "../config.js";

test("Admin API Phase 2: GET /admin/api/analytics/daily and /tools and /audit/detail", async () => {
  const config = loadConfig();
  config.admin = { enabled: true, host: "127.0.0.1", port: 18095, apiKey: "analytics-key", authEnabled: true };

  const store = new Store(":memory:");
  const registry = new Registry(store);
  const server = new AdminServer(config, store, registry);

  // Insert test audit records
  const sampleLog: AuditLog = {
    id: "test-audit-123",
    chatId: 1001,
    sessionId: "sess-abc",
    prompt: "Run tests and refactor code",
    tools: JSON.stringify(["Read", "Bash", "Write"]),
    status: "done",
    costUsd: 0.1234,
    durationMs: 4500,
    inputTokens: 1000,
    outputTokens: 500,
    contextUsagePct: 25,
    startedAt: Date.now(),
    endedAt: Date.now() + 4500,
  };
  store.insertAudit(sampleLog);

  server.start();

  try {
    // 1. GET /admin/api/analytics/daily
    const dailyRes = await fetch("http://127.0.0.1:18095/admin/api/analytics/daily?days=7", {
      headers: { Authorization: "Bearer analytics-key" },
    });
    assert.equal(dailyRes.status, 200);
    const dailyData = await dailyRes.json() as { daily: Array<{ totalTasks: number }> };
    assert.ok(Array.isArray(dailyData.daily));
    assert.ok(dailyData.daily.length >= 1);
    assert.equal(dailyData.daily[0]!.totalTasks, 1);

    // 2. GET /admin/api/analytics/tools
    const toolsRes = await fetch("http://127.0.0.1:18095/admin/api/analytics/tools", {
      headers: { Authorization: "Bearer analytics-key" },
    });
    assert.equal(toolsRes.status, 200);
    const toolsData = await toolsRes.json() as { tools: Array<{ tool: string; count: number }> };
    assert.ok(Array.isArray(toolsData.tools));
    assert.ok(toolsData.tools.some((t) => t.tool === "Bash" && t.count === 1));

    // 3. GET /admin/api/audit/detail
    const detailRes = await fetch("http://127.0.0.1:18095/admin/api/audit/detail?id=test-audit-123", {
      headers: { Authorization: "Bearer analytics-key" },
    });
    assert.equal(detailRes.status, 200);
    const detailData = await detailRes.json() as { audit: AuditLog };
    assert.equal(detailData.audit.id, "test-audit-123");
    assert.equal(detailData.audit.prompt, "Run tests and refactor code");
  } finally {
    server.stop();
    store.close();
  }
});

test("Admin API: analytics can be filtered per bot, and unfiltered rows carry botId", async () => {
  const config = loadConfig();
  config.admin = { enabled: true, host: "127.0.0.1", port: 18096, apiKey: "analytics-key", authEnabled: true };

  const store = new Store(":memory:");
  const regA = new Registry(store, { botId: "A" });
  const regB = new Registry(store, { botId: "B" });
  const server = new AdminServer(config, store, regA, undefined, undefined, [regA, regB], []);

  const base: AuditLog = {
    id: "x",
    chatId: 1,
    sessionId: null,
    prompt: "p",
    tools: JSON.stringify(["Read"]),
    status: "done",
    costUsd: 1,
    durationMs: 1,
    inputTokens: 10,
    outputTokens: 10,
    contextUsagePct: null,
    startedAt: Date.now(),
    endedAt: Date.now(),
  };
  // A gets two tasks ($1 + $2), B gets one ($10).
  store.insertAudit({ ...base, id: "a-1", costUsd: 1 }, "A");
  store.insertAudit({ ...base, id: "a-2", costUsd: 2 }, "A");
  store.insertAudit({ ...base, id: "b-1", costUsd: 10 }, "B");

  await server.start();
  try {
    const h = { Authorization: "Bearer analytics-key" };

    // /analytics/daily?bot=A counts only A's rows.
    const aRes = await fetch("http://127.0.0.1:18096/admin/api/analytics/daily?days=7&bot=A", { headers: h });
    assert.equal(aRes.status, 200);
    const aDaily = (await aRes.json()) as { daily: Array<{ totalTasks: number; totalCostUsd: number }> };
    assert.equal(aDaily.daily.length, 1);
    assert.equal(aDaily.daily[0]!.totalTasks, 2);
    assert.equal(aDaily.daily[0]!.totalCostUsd, 3);

    // Unfiltered: all three tasks, per-bot cost still visible via the audit list.
    const allDaily = (await (await fetch("http://127.0.0.1:18096/admin/api/analytics/daily?days=7", { headers: h })).json()) as {
      daily: Array<{ totalTasks: number; totalCostUsd: number }>;
    };
    assert.equal(allDaily.daily[0]!.totalTasks, 3);
    assert.equal(allDaily.daily[0]!.totalCostUsd, 13);

    // /stats?bot=B sees only B.
    const bStats = (await (await fetch("http://127.0.0.1:18096/admin/api/stats?bot=B", { headers: h })).json()) as {
      totalTasks: number; totalCostUsd: number;
    };
    assert.equal(bStats.totalTasks, 1);
    assert.equal(bStats.totalCostUsd, 10);

    // Unfiltered audit rows each carry their botId.
    const audit = (await (await fetch("http://127.0.0.1:18096/admin/api/audit", { headers: h })).json()) as {
      logs: Array<{ id: string; botId: string }>;
    };
    assert.equal(audit.logs.length, 3);
    const byId = Object.fromEntries(audit.logs.map((l) => [l.id, l.botId]));
    assert.equal(byId["a-1"], "A");
    assert.equal(byId["a-2"], "A");
    assert.equal(byId["b-1"], "B");

    // /analytics/tools?bot=A counts only A's tool uses.
    const tools = (await (await fetch("http://127.0.0.1:18096/admin/api/analytics/tools?bot=A", { headers: h })).json()) as {
      tools: Array<{ tool: string; count: number }>;
    };
    assert.deepEqual(tools.tools, [{ tool: "Read", count: 2 }]);
  } finally {
    server.stop();
    store.close();
  }
});
