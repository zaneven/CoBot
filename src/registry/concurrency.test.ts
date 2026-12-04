import { test } from "node:test";
import assert from "node:assert/strict";
import { decideStart, describeWaitReason, parseWaitReason } from "./concurrency.js";

const P = "/Users/a1/Develop/CoBot";
const Q = "/Users/a1/Develop/Other";

// ── project lock wins over capacity ─────────────────────────────────────────

test("decideStart: project_busy wins over at_capacity when both apply", () => {
  // Same project is running AND the process is at its cap: the project reason
  // is the more specific one and must be reported.
  const d = decideStart({
    projectPath: P,
    botId: "default",
    active: [{ botId: "default", projectPath: P }],
    globalMax: 1,
  });
  assert.deepEqual(d, { ok: false, reason: "project_busy" });
});

test("decideStart: project_busy across different bots", () => {
  const d = decideStart({
    projectPath: P,
    botId: "bot2",
    active: [{ botId: "default", projectPath: P }],
    globalMax: 3,
  });
  assert.deepEqual(d, { ok: false, reason: "project_busy" });
});

test("decideStart: project comparison tolerates a trailing slash", () => {
  const d = decideStart({
    projectPath: P + "/",
    botId: "default",
    active: [{ botId: "default", projectPath: P }],
    globalMax: 3,
  });
  assert.deepEqual(d, { ok: false, reason: "project_busy" });
});

// ── capacity boundaries ─────────────────────────────────────────────────────

test("decideStart: ok below the global cap", () => {
  const d = decideStart({
    projectPath: P,
    botId: "default",
    active: [
      { botId: "default", projectPath: "/a" },
      { botId: "default", projectPath: "/b" },
    ],
    globalMax: 3,
  });
  assert.deepEqual(d, { ok: true });
});

test("decideStart: at_capacity when running count EQUALS the cap", () => {
  // Exactly at the limit already consumes every slot.
  const d = decideStart({
    projectPath: P,
    botId: "default",
    active: [
      { botId: "default", projectPath: "/a" },
      { botId: "default", projectPath: "/b" },
      { botId: "default", projectPath: "/c" },
    ],
    globalMax: 3,
  });
  assert.deepEqual(d, { ok: false, reason: "at_capacity" });
});

test("decideStart: other bots' runs count toward the global cap", () => {
  const d = decideStart({
    projectPath: P,
    botId: "bot2",
    active: [
      { botId: "default", projectPath: "/a" },
      { botId: "default", projectPath: "/b" },
      { botId: "bot2", projectPath: "/c" },
    ],
    globalMax: 3,
  });
  assert.deepEqual(d, { ok: false, reason: "at_capacity" });
});

test("decideStart: empty active set is ok", () => {
  const d = decideStart({ projectPath: P, botId: "default", active: [], globalMax: 3 });
  assert.deepEqual(d, { ok: true });
});

// ── per-bot override ────────────────────────────────────────────────────────

test("decideStart: botMax caps a single bot below the global limit", () => {
  const d = decideStart({
    projectPath: P,
    botId: "default",
    active: [{ botId: "default", projectPath: "/a" }],
    globalMax: 3,
    botMax: 1,
  });
  assert.deepEqual(d, { ok: false, reason: "at_capacity" });
});

test("decideStart: another bot's runs do NOT count against this bot's botMax", () => {
  const d = decideStart({
    projectPath: P,
    botId: "bot2",
    active: [
      { botId: "default", projectPath: "/a" },
      { botId: "default", projectPath: "/b" },
    ],
    globalMax: 3,
    botMax: 1,
  });
  assert.deepEqual(d, { ok: true });
});

test("decideStart: botMax larger than globalMax still respects globalMax", () => {
  const d = decideStart({
    projectPath: P,
    botId: "default",
    active: [
      { botId: "default", projectPath: "/a" },
      { botId: "default", projectPath: "/b" },
    ],
    globalMax: 2,
    botMax: 10,
  });
  assert.deepEqual(d, { ok: false, reason: "at_capacity" });
});

// ── rendering ───────────────────────────────────────────────────────────────

test("describeWaitReason renders a Chinese line for each reason", () => {
  assert.equal(
    describeWaitReason("project_busy", { projectPath: P }),
    `同项目任务运行中（${P}）`,
  );
  assert.equal(describeWaitReason("project_busy"), "同项目任务运行中");
  assert.equal(describeWaitReason("at_capacity", { limit: 3 }), "已达并行上限（3）");
  assert.equal(describeWaitReason("at_capacity"), "已达并行上限");
});

test("parseWaitReason accepts only the two known values", () => {
  assert.equal(parseWaitReason("project_busy"), "project_busy");
  assert.equal(parseWaitReason("at_capacity"), "at_capacity");
  assert.equal(parseWaitReason(null), undefined);
  assert.equal(parseWaitReason(""), undefined);
  assert.equal(parseWaitReason("something_else"), undefined);
});
