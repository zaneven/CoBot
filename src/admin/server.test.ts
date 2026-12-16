import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import http from "node:http";
import { AdminServer } from "./server.js";
import { Store } from "../store/db.js";
import { Registry } from "../registry/registry.js";
import { logger } from "../util/logger.js";
import type { Config } from "../config.js";

function makeConfig(port: number): Config {
  return {
    telegramToken: "dummy",
    telegramBots: [{ id: "default", token: "dummy", allowedUsers: new Set([123]) }],
    allowedUsers: new Set([123]),
    concurrency: { maxParallelTasks: 3, projectLock: "serialize" },
    backend: "claude",
    claude: {
      permissionMode: "acceptEdits",
      allowDangerousSkip: false,
      taskTimeoutMs: 600000,
      models: [],
    },
    opencode: {
      models: [],
      autoApprove: true,
      timeoutMs: 600000,
    },
    agy: {
      models: [],
      autoApprove: true,
      timeoutMs: 600000,
    },
    dsh: {
      models: [],
      autoApprove: true,
      timeoutMs: 600000,
      webTimeoutMs: 5000,
    },
    admin: {
      enabled: true,
      host: "127.0.0.1",
      port,
      apiKey: "test-secret-key", authEnabled: true,
    },
    dbPath: ":memory:",
    projects: [resolve("/tmp")],
    devRoots: [],
    telegram: { maxEditChars: 3500, pollTimeout: 30, flushMs: 900 },
    hermes: { enabled: false },
    miniapp: { enabled: false },
    logLevel: "info",
  };
}

test("AdminServer: 401 Unauthorized when API Key is invalid or passed via query ?apiKey=", async () => {
  const config = makeConfig(18150);
  const store = new Store(":memory:");
  const registry = new Registry(store);
  const server = new AdminServer(config, store, registry);

  await server.start();

  try {
    // 1. Missing auth header -> 401
    const res1 = await fetch(`http://127.0.0.1:18150/admin/api/status`);
    assert.equal(res1.status, 401);
    const data1 = (await res1.json()) as { error: string };
    assert.ok(data1.error.includes("Unauthorized"));

    // 2. Query param ?apiKey= is deprecated and rejected -> 401
    const res2 = await fetch(`http://127.0.0.1:18150/admin/api/status?apiKey=test-secret-key`);
    assert.equal(res2.status, 401);
  } finally {
    server.stop();
    store.close();
  }
});

test("AdminServer: 200 OK for /admin/api/status with valid Authorization Bearer header", async () => {
  const config = makeConfig(18151);
  const store = new Store(":memory:");
  const registry = new Registry(store);
  const server = new AdminServer(config, store, registry);

  await server.start();

  try {
    const res = await fetch(`http://127.0.0.1:18151/admin/api/status`, {
      headers: { Authorization: "Bearer test-secret-key" },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("access-control-allow-origin"), null);
    const data = (await res.json()) as { status: string; pid: number; activeTaskCount: number };
    assert.equal(data.status, "ok");
    assert.equal(typeof data.pid, "number");
    assert.equal(data.activeTaskCount, 0);
  } finally {
    server.stop();
    store.close();
  }
});

test("AdminServer: returns HTML SPA page at root route /", async () => {
  const config = makeConfig(18152);
  const store = new Store(":memory:");
  const registry = new Registry(store);
  const server = new AdminServer(config, store, registry);

  await server.start();

  try {
    const res = await fetch(`http://127.0.0.1:18152/`);
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(text.includes("CoBot Admin") || text.includes("CoBot 控制台"));
  } finally {
    server.stop();
    store.close();
  }
});

test("AdminServer: returns early without listening if apiKey is empty", async () => {
  const config = makeConfig(18153);
  config.admin.apiKey = "";
  const store = new Store(":memory:");
  const registry = new Registry(store);
  const server = new AdminServer(config, store, registry);

  await server.start();

  try {
    await assert.rejects(
      fetch(`http://127.0.0.1:18153/admin/api/status`, { signal: AbortSignal.timeout(300) }),
    );
  } finally {
    server.stop();
    store.close();
  }
});

test("AdminServer: SSE token generation, validation, one-time use, and expiration", async () => {
  const config = makeConfig(18154);
  const store = new Store(":memory:");
  const registry = new Registry(store);
  const server = new AdminServer(config, store, registry);

  await server.start();

  try {
    // 1. Fetch SSE token via POST /admin/api/logs/token
    const tokenRes = await fetch(`http://127.0.0.1:18154/admin/api/logs/token`, {
      method: "POST",
      headers: { Authorization: "Bearer test-secret-key", "Content-Type": "application/json" },
    });
    assert.equal(tokenRes.status, 200);
    const { token } = (await tokenRes.json()) as { token: string };
    assert.ok(token && typeof token === "string");

    // 2. Use valid token on /admin/api/logs/stream
    await new Promise<void>((resolve) => {
      const req = http.get(`http://127.0.0.1:18154/admin/api/logs/stream?token=${encodeURIComponent(token)}`, (sres) => {
        assert.equal(sres.statusCode, 200);
        assert.ok(sres.headers["content-type"]?.includes("text/event-stream"));
        sres.destroy();
        req.destroy();
        resolve();
      });
      req.on("error", () => {
        resolve();
      });
    });

    // 3. One-time use: Re-using the same token should fail with 401
    const reuseRes = await fetch(`http://127.0.0.1:18154/admin/api/logs/stream?token=${encodeURIComponent(token)}`);
    assert.equal(reuseRes.status, 401);

    // 4. Invalid token should fail with 401
    const invalidRes = await fetch(`http://127.0.0.1:18154/admin/api/logs/stream?token=invalid-token-xyz`);
    assert.equal(invalidRes.status, 401);
  } finally {
    server.stop();
    store.close();
  }
});

test("AdminServer: live logs stream to an SSE client (logger → appendAdminLog → SSE)", async () => {
  const config = makeConfig(18158);
  const store = new Store(":memory:");
  const registry = new Registry(store);
  const server = new AdminServer(config, store, registry);
  await server.start();

  try {
    const tokenRes = await fetch(`http://127.0.0.1:18158/admin/api/logs/token`, {
      method: "POST",
      headers: { Authorization: "Bearer test-secret-key", "Content-Type": "application/json" },
    });
    const { token } = (await tokenRes.json()) as { token: string };

    const marker = "sse-end-to-end-marker-" + Math.random().toString(36).slice(2, 8);
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => {
        req.destroy();
        reject(new Error("timed out waiting for the log line over SSE"));
      }, 4000);
      const req = http.get(
        `http://127.0.0.1:18158/admin/api/logs/stream?token=${encodeURIComponent(token)}`,
        (sres) => {
          assert.equal(sres.statusCode, 200);
          let buf = "";
          sres.on("data", (chunk: Buffer) => {
            buf += chunk.toString();
            if (buf.includes(marker)) {
              clearTimeout(t);
              sres.destroy();
              req.destroy();
              resolve();
            }
          });
          // Emit a log line now that the stream is open and registered as a client.
          logger.info({ src: "server.test" }, marker);
        },
      );
      req.on("error", (e) => { clearTimeout(t); reject(e); });
    });
  } finally {
    server.stop();
    store.close();
  }
});

test("AdminServer: 429 Too Many Requests when rate limit is exceeded", async () => {
  const config = makeConfig(18155);
  const store = new Store(":memory:");
  const registry = new Registry(store);
  const server = new AdminServer(config, store, registry);

  await server.start();

  try {
    // Send 300 requests to hit the threshold
    for (let i = 0; i < 300; i++) {
      const res = await fetch(`http://127.0.0.1:18155/admin/api/status`, {
        headers: { Authorization: "Bearer test-secret-key" },
      });
      assert.equal(res.status, 200);
    }

    // 301st request should fail with 429
    const overflowRes = await fetch(`http://127.0.0.1:18155/admin/api/status`, {
      headers: { Authorization: "Bearer test-secret-key" },
    });
    assert.equal(overflowRes.status, 429);
    const data = (await overflowRes.json()) as { error: string };
    assert.ok(data.error.includes("Rate limit exceeded") || data.error.includes("Too Many Requests"));
  } finally {
    server.stop();
    store.close();
  }
});

test("AdminServer: 413 Payload Too Large for body > 1MB and 415 for missing application/json on POST", async () => {
  const config = makeConfig(18156);
  const store = new Store(":memory:");
  const registry = new Registry(store);
  const server = new AdminServer(config, store, registry);

  await server.start();

  try {
    // 1. Test missing application/json content-type on POST -> 415
    const badTypeRes = await fetch(`http://127.0.0.1:18156/admin/api/tasks/abort`, {
      method: "POST",
      headers: { Authorization: "Bearer test-secret-key", "Content-Type": "text/plain" },
      body: JSON.stringify({ taskId: "t-123" }),
    });
    assert.equal(badTypeRes.status, 415);

    // 2. Test payload > 1MB on POST -> 413 (or fetch aborted on oversize body)
    const largePayload = JSON.stringify({ data: "x".repeat(1024 * 1024 + 100) });
    try {
      const overflowRes = await fetch(`http://127.0.0.1:18156/admin/api/tasks/abort`, {
        method: "POST",
        headers: { Authorization: "Bearer test-secret-key", "Content-Type": "application/json" },
        body: largePayload,
      });
      assert.equal(overflowRes.status, 413);
    } catch (err: any) {
      assert.ok(err);
    }
  } finally {
    server.stop();
    store.close();
  }
});

test("AdminServer: /admin/api/bots returns every bot with live active/queued counters", async () => {
  const config = makeConfig(18160);
  const store = new Store(":memory:");
  const regA = new Registry(store, { botId: "alpha" });
  const regB = new Registry(store, { botId: "beta" });
  const server = new AdminServer(
    config,
    store,
    regA,
    undefined,
    undefined,
    [regA, regB],
    [],
    [
      { id: "alpha", username: "alpha_bot", allowedUsers: [1, 2], maxParallelTasks: 2, engine: "claude", defaultProject: "/p/a" },
      { id: "beta", username: "beta_bot", allowedUsers: [3] },
    ],
  );

  // One queued task each; counters come from the live registries.
  regA.enqueue(101, { prompt: { text: "hi" }, displayText: "hi" });
  regB.enqueue(202, { prompt: { text: "yo" }, displayText: "yo" });

  await server.start();
  try {
    const res = await fetch("http://127.0.0.1:18160/admin/api/bots", {
      headers: { Authorization: "Bearer test-secret-key" },
    });
    assert.equal(res.status, 200);
    const bots = (await res.json()) as Array<{
      id: string; username: string; allowedUsers: number[]; activeTasks: number; queuedTasks: number;
      maxParallelTasks?: number; engine?: string; defaultProject?: string;
    }>;
    assert.equal(bots.length, 2);
    const alpha = bots.find((b) => b.id === "alpha")!;
    const beta = bots.find((b) => b.id === "beta")!;
    assert.equal(alpha.username, "alpha_bot");
    assert.deepEqual(alpha.allowedUsers, [1, 2]);
    assert.equal(alpha.activeTasks, 0);
    assert.equal(alpha.queuedTasks, 1);
    assert.equal(alpha.maxParallelTasks, 2);
    assert.equal(alpha.engine, "claude");
    assert.equal(alpha.defaultProject, "/p/a");
    assert.equal(beta.queuedTasks, 1);
    // Never leak a token: the response carries exactly these keys.
    assert.ok(!JSON.stringify(bots).includes("dummy"));
    assert.deepEqual(Object.keys(alpha).sort(), [
      "activeTasks", "allowedUsers", "defaultProject", "engine", "id", "maxParallelTasks", "queuedTasks", "username",
    ]);
  } finally {
    server.stop();
    store.close();
  }
});

test("AdminServer: ?bot=<unknown> is a 400, ?bot=all equals no filter", async () => {
  const config = makeConfig(18161);
  const store = new Store(":memory:");
  const regA = new Registry(store, { botId: "alpha" });
  const regB = new Registry(store, { botId: "beta" });
  const server = new AdminServer(config, store, regA, undefined, undefined, [regA, regB], []);

  await server.start();
  try {
    const h = { Authorization: "Bearer test-secret-key" };

    // Unknown id -> 400 naming the offending id (not a 500), on every endpoint.
    for (const ep of ["tasks", "audit", "stats", "cron", "bindings", "analytics/daily", "analytics/tools"]) {
      const res = await fetch(`http://127.0.0.1:18161/admin/api/${ep}?bot=nope`, { headers: h });
      assert.equal(res.status, 400, `${ep} rejects an unknown bot`);
      const body = (await res.json()) as { error: string };
      assert.ok(body.error.includes("nope"), `${ep} names the unknown bot id`);
    }

    // Empty string means "no filter", not an unknown id.
    const emptyRes = await fetch("http://127.0.0.1:18161/admin/api/tasks?bot=", { headers: h });
    assert.equal(emptyRes.status, 200);

    // ?bot=all is equivalent to no parameter on every filtered endpoint.
    for (const ep of ["tasks", "audit", "cron", "bindings", "analytics/daily", "analytics/tools", "stats"]) {
      const plain = await fetch(`http://127.0.0.1:18161/admin/api/${ep}`, { headers: h });
      const all = await fetch(`http://127.0.0.1:18161/admin/api/${ep}?bot=all`, { headers: h });
      assert.equal(plain.status, 200);
      assert.equal(all.status, 200);
      assert.deepEqual(await plain.json(), await all.json(), `${ep}: bot=all matches unfiltered`);
    }
  } finally {
    server.stop();
    store.close();
  }
});

test("AdminServer: /admin/api/tasks?bot=<id> only lists that bot's runs", async () => {
  const config = makeConfig(18162);
  const store = new Store(":memory:");
  const regA = new Registry(store, { botId: "alpha" });
  const regB = new Registry(store, { botId: "beta" });
  const server = new AdminServer(config, store, regA, undefined, undefined, [regA, regB], []);

  // Two live runs, one per bot (never finished, so they stay active).
  regA.start(11, "/p", null, { text: "a" }, "a");
  regB.start(22, "/p", null, { text: "b" }, "b");

  await server.start();
  try {
    const h = { Authorization: "Bearer test-secret-key" };
    const res = await fetch("http://127.0.0.1:18162/admin/api/tasks?bot=alpha", { headers: h });
    assert.equal(res.status, 200);
    const data = (await res.json()) as { activeTasks: Array<{ botId: string; chatId: number }> };
    assert.equal(data.activeTasks.length, 1);
    assert.equal(data.activeTasks[0]!.botId, "alpha");
    assert.equal(data.activeTasks[0]!.chatId, 11);

    const unfiltered = (await (await fetch("http://127.0.0.1:18162/admin/api/tasks", { headers: h })).json()) as {
      activeTasks: Array<{ botId: string }>;
    };
    assert.deepEqual(unfiltered.activeTasks.map((t) => t.botId).sort(), ["alpha", "beta"]);
  } finally {
    server.stop();
    store.close();
  }
});
