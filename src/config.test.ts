import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { writeFileSync, unlinkSync, existsSync } from "node:fs";
import { clampTurns, MAX_TURNS, loadConfig } from "./config.js";

test("clampTurns: undefined / 0 / negative -> undefined (SDK default)", () => {
  assert.equal(clampTurns(undefined), undefined);
  assert.equal(clampTurns(0), undefined);
  assert.equal(clampTurns(-5), undefined);
});

test("clampTurns: positive non-integer -> floored", () => {
  assert.equal(clampTurns(12.9), 12);
});

test("clampTurns: values over cap -> clamped to MAX_TURNS", () => {
  assert.equal(clampTurns(100000), MAX_TURNS);
});

test("clampTurns: within range -> unchanged", () => {
  assert.equal(clampTurns(50), 50);
});

test("loadConfig: parses botToken and allowedUsers directly from yaml", () => {
  const tmpPath = resolve(process.cwd(), "config.test.token.yaml");
  writeFileSync(
    tmpPath,
    "telegram:\n  botToken: 'yaml-token-123'\n  allowedUsers: [999111, 888222]\n",
    "utf8",
  );

  try {
    const config = loadConfig(tmpPath);
    assert.equal(config.telegramToken, "yaml-token-123");
    assert.ok(config.allowedUsers.has(999111));
    assert.ok(config.allowedUsers.has(888222));
  } finally {
    if (existsSync(tmpPath)) unlinkSync(tmpPath);
  }
});

test("loadConfig: reads defaults.showTraceText (default false)", () => {
  const tmpPath = resolve(process.cwd(), "config.test.trace.yaml");
  writeFileSync(
    tmpPath,
    "telegram:\n  botToken: 'yaml-token-123'\ndevRoots: ['/dev']\ndefaults:\n  showTraceText: true\n",
    "utf8",
  );

  try {
    const config = loadConfig(tmpPath);
    assert.equal(config.claude.showTraceText, true);
  } finally {
    if (existsSync(tmpPath)) unlinkSync(tmpPath);
  }

  // Unset -> defaults to false.
  const tmpPath2 = resolve(process.cwd(), "config.test.trace2.yaml");
  writeFileSync(tmpPath2, "telegram:\n  botToken: 'yaml-token-123'\n", "utf8");
  try {
    assert.equal(loadConfig(tmpPath2).claude.showTraceText, false);
  } finally {
    if (existsSync(tmpPath2)) unlinkSync(tmpPath2);
  }
});

test("loadConfig: default admin config has host 127.0.0.1 and empty apiKey", () => {
  const tmpPath = resolve(process.cwd(), "config.test.admin.yaml");
  writeFileSync(
    tmpPath,
    "telegram:\n  botToken: 'yaml-token-123'\n  allowedUsers: [999111]\nadmin:\n  enabled: true\n",
    "utf8",
  );

  try {
    const config = loadConfig(tmpPath);
    assert.equal(config.admin.host, "127.0.0.1");
    assert.equal(config.admin.apiKey, "");
  } finally {
    if (existsSync(tmpPath)) unlinkSync(tmpPath);
  }
});

// ── multi-bot (telegram.bots[]) ─────────────────────────────────────────

/** Write a temp yaml, run `fn`, always clean up. */
function withYaml(name: string, body: string, fn: (path: string) => void): void {
  const tmpPath = resolve(process.cwd(), name);
  writeFileSync(tmpPath, body, "utf8");
  try {
    fn(tmpPath);
  } finally {
    if (existsSync(tmpPath)) unlinkSync(tmpPath);
  }
}

test("loadConfig: telegram.bots[] parses per-bot token / allowedUsers / defaults", () => {
  withYaml(
    "config.test.bots.yaml",
    [
      "telegram:",
      "  botToken: 'legacy-ignored'",
      "  allowedUsers: [1]",
      "  bots:",
      "    - id: alpha",
      "      token: 'test:token:a'",
      "      allowedUsers: [11, '22']",
      "      defaultProject: '/tmp/proj-a'",
      "      engine: claude",
      "      model: m-a",
      "    - id: beta",
      "      token: 'test:token:b'",
      "",
    ].join("\n"),
    (p) => {
      const config = loadConfig(p);
      assert.equal(config.telegramBots.length, 2);
      assert.deepEqual(config.telegramBots.map((b) => b.id), ["alpha", "beta"]);

      const a = config.telegramBots[0]!;
      assert.equal(a.token, "test:token:a");
      assert.deepEqual([...a.allowedUsers], [11, 22]);
      assert.equal(a.defaultProject, resolve("/tmp/proj-a"));
      assert.equal(a.engine, "claude");
      assert.equal(a.model, "m-a");

      // beta inherits the top-level allowedUsers (no per-bot list).
      const b = config.telegramBots[1]!;
      assert.equal(b.token, "test:token:b");
      assert.deepEqual([...b.allowedUsers], [1]);
      assert.equal(b.defaultProject, undefined);

      // Legacy field points at the first bot; the legacy token is ignored.
      assert.equal(config.telegramToken, "test:token:a");
    },
  );
});

test("loadConfig: a missing bot id gets a stable index-based bot<N>", () => {
  withYaml(
    "config.test.bots-noid.yaml",
    [
      "telegram:",
      "  bots:",
      "    - token: 'test:token:a'",
      "    - id: named",
      "      token: 'test:token:b'",
      "    - token: 'test:token:c'",
      "",
    ].join("\n"),
    (p) => {
      const ids = loadConfig(p).telegramBots.map((b) => b.id);
      assert.deepEqual(ids, ["bot1", "named", "bot3"]);
    },
  );
});

test("loadConfig: without telegram.bots it falls back to a single 'default' bot", () => {
  withYaml(
    "config.test.nobots.yaml",
    "telegram:\n  botToken: 'yaml-token-123'\n  allowedUsers: [999111, 888222]\n",
    (p) => {
      const config = loadConfig(p);
      assert.equal(config.telegramBots.length, 1);
      assert.equal(config.telegramBots[0]!.id, "default");
      assert.equal(config.telegramBots[0]!.token, "yaml-token-123");
      assert.deepEqual([...config.telegramBots[0]!.allowedUsers], [999111, 888222]);
      assert.equal(config.telegramToken, "yaml-token-123");
    },
  );
});

test("loadConfig: duplicate bot token throws and never leaks the full token", () => {
  const shared = "test:token:shared-secret-value";
  withYaml(
    "config.test.dup.yaml",
    [
      "telegram:",
      "  bots:",
      "    - id: alpha",
      `      token: '${shared}'`,
      "    - id: beta",
      `      token: '${shared}'`,
      "",
    ].join("\n"),
    (p) => {
      let err: unknown;
      try {
        loadConfig(p);
      } catch (e) {
        err = e;
      }
      assert.ok(err instanceof Error, "expected a thrown Error");
      const msg = (err as Error).message;
      assert.ok(!msg.includes(shared), "error must not contain the full token");
      assert.ok(msg.includes("alpha") && msg.includes("beta"), "error names both bot ids");
      // Token fingerprint (first 6 hex chars of its sha256) is allowed.
      assert.match(msg, /[0-9a-f]{6}/);
    },
  );
});

test("loadConfig: duplicate bot id throws", () => {
  withYaml(
    "config.test.dupid.yaml",
    [
      "telegram:",
      "  bots:",
      "    - id: same",
      "      token: 'test:token:a'",
      "    - id: same",
      "      token: 'test:token:b'",
      "",
    ].join("\n"),
    (p) => {
      assert.throws(() => loadConfig(p), /duplicate telegram bot id 'same'/);
    },
  );
});

test("loadConfig: a bot entry without a token throws without echoing anything", () => {
  withYaml(
    "config.test.notoken.yaml",
    "telegram:\n  bots:\n    - id: empty\n",
    (p) => {
      assert.throws(() => loadConfig(p), /no token/);
    },
  );
});

// ── concurrency gate (M2) ───────────────────────────────────────────────

const CONC_ENV_KEYS = ["COBOT_MAX_PARALLEL_TASKS", "COBOT_PROJECT_LOCK"] as const;
function withoutConcEnv<T>(fn: () => T): T {
  const saved = CONC_ENV_KEYS.map((k) => [k, process.env[k]] as const);
  for (const k of CONC_ENV_KEYS) delete process.env[k];
  try {
    return fn();
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test("loadConfig: concurrency defaults to 3 tasks / serialize", () => {
  withoutConcEnv(() => {
    withYaml("config.test.conc-default.yaml", "telegram:\n  botToken: 't'\n", (p) => {
      const config = loadConfig(p);
      assert.deepEqual(config.concurrency, { maxParallelTasks: 3, projectLock: "serialize" });
    });
  });
});

test("loadConfig: concurrency.maxParallelTasks and projectLock come from yaml", () => {
  withoutConcEnv(() => {
    withYaml(
      "config.test.conc-yaml.yaml",
      "telegram:\n  botToken: 't'\nconcurrency:\n  maxParallelTasks: 5\n  projectLock: serialize\n",
      (p) => {
        const config = loadConfig(p);
        assert.equal(config.concurrency.maxParallelTasks, 5);
        assert.equal(config.concurrency.projectLock, "serialize");
      },
    );
  });
});

test("loadConfig: COBOT_MAX_PARALLEL_TASKS / COBOT_PROJECT_LOCK override yaml", () => {
  withoutConcEnv(() => {
    withYaml(
      "config.test.conc-env.yaml",
      "telegram:\n  botToken: 't'\nconcurrency:\n  maxParallelTasks: 5\n",
      (p) => {
        process.env.COBOT_MAX_PARALLEL_TASKS = "7";
        process.env.COBOT_PROJECT_LOCK = "serialize";
        const config = loadConfig(p);
        assert.equal(config.concurrency.maxParallelTasks, 7);
      },
    );
  });
});

test("loadConfig: an invalid maxParallelTasks falls back to 3 without throwing", () => {
  withoutConcEnv(() => {
    withYaml(
      "config.test.conc-invalid.yaml",
      "telegram:\n  botToken: 't'\nconcurrency:\n  maxParallelTasks: 0\n",
      (p) => {
        assert.equal(loadConfig(p).concurrency.maxParallelTasks, 3);
        process.env.COBOT_MAX_PARALLEL_TASKS = "-2";
        assert.equal(loadConfig(p).concurrency.maxParallelTasks, 3);
        process.env.COBOT_MAX_PARALLEL_TASKS = "2.5";
        assert.equal(loadConfig(p).concurrency.maxParallelTasks, 3);
      },
    );
  });
});

test("loadConfig: worktree mode is accepted but coerced to serialize (not implemented)", () => {
  withoutConcEnv(() => {
    withYaml(
      "config.test.conc-worktree.yaml",
      "telegram:\n  botToken: 't'\nconcurrency:\n  projectLock: worktree\n",
      (p) => {
        const config = loadConfig(p);
        assert.equal(config.concurrency.projectLock, "serialize");
      },
    );
  });
});

test("loadConfig: telegram.bots[].maxParallelTasks is passed through", () => {
  withoutConcEnv(() => {
    withYaml(
      "config.test.conc-botmax.yaml",
      [
        "telegram:",
        "  bots:",
        "    - id: alpha",
        "      token: 'test:token:a'",
        "      maxParallelTasks: 1",
        "    - id: beta",
        "      token: 'test:token:b'",
      ].join("\n"),
      (p) => {
        const config = loadConfig(p);
        assert.equal(config.telegramBots.find((b) => b.id === "alpha")!.maxParallelTasks, 1);
        assert.equal(config.telegramBots.find((b) => b.id === "beta")!.maxParallelTasks, undefined);
      },
    );
  });
});


