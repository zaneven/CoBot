import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readClaudeTranscript, type ReadTranscriptOptions } from "./transcript.js";

const SID = "0f0e0d0c-0b0a-4908-8706-050403020100";
const OPTS: ReadTranscriptOptions = { maxTurns: 8, maxReplyChars: 1500 };
const AT = (s: string) => Date.parse(s);

let root: string;

test.beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cobot-transcript-"));
  mkdirSync(join(root, "-Users-a1-Develop-CoBOT"));
});

test.afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Writes the session's transcript; each argument is one line (an object, or raw text). */
function write(...lines: Array<Record<string, unknown> | string>): void {
  writeFileSync(join(root, "-Users-a1-Develop-CoBOT", SID + ".jsonl"), lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n");
}

const user = (content: unknown, timestamp = "2026-12-17T03:03:02.533Z", over: Record<string, unknown> = {}) =>
  ({ type: "user", isSidechain: false, message: { role: "user", content }, timestamp, uuid: "u", parentUuid: null, ...over });
const assistant = (content: unknown[], over: Record<string, unknown> = {}) =>
  ({ type: "assistant", isSidechain: false, message: { role: "assistant", content }, timestamp: "2026-12-17T03:03:10.000Z", ...over });
const text = (t: string) => ({ type: "text", text: t });

test("transcript: turns pair each user message with the assistant text that follows it", () => {
  write(
    user("first question", "2026-12-17T03:03:02.533Z"),
    assistant([{ type: "thinking", thinking: "SECRET_THINKING" }, text("  part one  "), { type: "tool_use", name: "Read", input: { file_path: "SECRET_INPUT" } }]),
    { type: "tool-started", toolName: "Read" },
    assistant([text("part two")]),
    user([{ type: "text", text: "second question" }], "2026-12-17T03:04:00.000Z"),
    assistant([text("second answer")]),
  );
  const turns = readClaudeTranscript(SID, OPTS, root);
  assert.deepEqual(turns, [
    { prompt: "first question", reply: "part one\n\npart two", startedAt: AT("2026-12-17T03:03:02.533Z"), truncated: false },
    { prompt: "second question", reply: "second answer", startedAt: AT("2026-12-17T03:04:00.000Z"), truncated: false },
  ]);
  const everything = JSON.stringify(turns);
  for (const secret of ["SECRET_", "tool_use", "tool-started"]) assert.ok(!everything.includes(secret), secret);
});

test("transcript: sub-agent (isSidechain) lines are left out", () => {
  write(
    user("main question"),
    assistant([text("main answer")]),
    user("sub-agent prompt", "2026-12-17T03:04:00.000Z", { isSidechain: true }),
    assistant([text("SIDECHAIN_ANSWER")], { isSidechain: true }),
  );
  assert.deepEqual(readClaudeTranscript(SID, OPTS, root)?.map((t) => [t.prompt, t.reply]), [["main question", "main answer"]]);
});

test("transcript: a user line that carries a tool result does not start a turn", () => {
  write(
    user("question"),
    assistant([{ type: "tool_use", name: "Bash", input: { command: "ls" } }]),
    user([{ type: "tool_result", tool_use_id: "toolu_1", content: "SECRET_TOOL_OUTPUT" }]),
    assistant([text("the answer")]),
  );
  const turns = readClaudeTranscript(SID, OPTS, root);
  assert.equal(turns?.length, 1);
  assert.deepEqual([turns?.[0]?.prompt, turns?.[0]?.reply], ["question", "the answer"]);
  assert.ok(!JSON.stringify(turns).includes("SECRET_TOOL_OUTPUT"));
  // Text next to a tool result in the same line still counts as the user's text.
  write(user("before"), user([{ type: "tool_result", content: "x" }, { type: "text", text: "and also this" }]));
  assert.deepEqual(readClaudeTranscript(SID, OPTS, root)?.map((t) => t.prompt), ["before", "and also this"]);
});

test("transcript: <system-reminder> blocks are removed from the prompt", () => {
  write(
    user("<system-reminder>This is a reminder\nthat spans lines.\n</system-reminder>\nreal question<system-reminder>tail</system-reminder>"),
    user("<system-reminder>only a reminder</system-reminder>", "2026-12-17T03:04:00.000Z"),
    user("   "),
    user(null, "2026-12-17T03:05:00.000Z"),
  );
  assert.deepEqual(readClaudeTranscript(SID, OPTS, root)?.map((t) => t.prompt), ["real question"]);
});

/** `user` texts that Claude Code writes on its own, with what produced each. */
const SYNTHETIC_USER_TEXTS: Array<[string, string]> = [
  ["compaction summary", "This session is being continued from a previous conversation that ran out of context. The conversation is summarized below."],
  ["slash command caveat", "<local-command-caveat>The /init command is running interactively…</local-command-caveat>"],
  ["slash command name", "<command-name>/init</command-name>"],
  ["slash command message", "<command-message>init</command-message>"],
  ["expanded skill", "Base directory for this skill: /Users/a1/.claude/skills/init"],
  ["pasted image", "[Image: original 2880x1800, displayed at 1440x900. Multiply coordinates by 2 to map to original image.]"],
];

test("transcript: a user line Claude Code wrote itself starts no turn; its assistant text joins the previous turn", () => {
  for (const [name, synthetic] of SYNTHETIC_USER_TEXTS) {
    write(
      user("real question", "2026-12-17T03:03:02.533Z"),
      assistant([text("first answer")]),
      user(synthetic, "2026-12-17T03:04:00.000Z"),
      assistant([text("later answer")]),
    );
    const turns = readClaudeTranscript(SID, OPTS, root);
    assert.deepEqual(turns?.map((t) => [t.prompt, t.reply]), [["real question", "first answer\n\nlater answer"]], name);
    assert.equal(turns?.[0]?.startedAt, AT("2026-12-17T03:03:02.533Z"), name);
    assert.ok(!JSON.stringify(turns).includes(synthetic), name);
  }
});

test("transcript: the assistant text after a synthetic user line is dropped when no turn is open", () => {
  for (const [name, synthetic] of SYNTHETIC_USER_TEXTS) {
    write(user(synthetic), assistant([text("ORPHAN_ANSWER")]));
    assert.deepEqual(readClaudeTranscript(SID, OPTS, root), [], name);
  }
  // A synthetic line after a turn that has no reply yet does not close that turn.
  write(user("real question"), user("<command-name>/init</command-name>"), assistant([text("late answer")]));
  assert.deepEqual(readClaudeTranscript(SID, OPTS, root)?.map((t) => [t.prompt, t.reply]), [["real question", "late answer"]]);
});

test("transcript: a synthetic user line is recognised once <system-reminder> blocks are removed", () => {
  write(
    user("<system-reminder>Be brief.\n</system-reminder>\n<command-name>/init</command-name>", "2026-12-17T03:03:02.533Z"),
    user([text("<system-reminder>x</system-reminder>"), text("Base directory for this skill: /tmp/skill")], "2026-12-17T03:04:00.000Z"),
    user("<system-reminder>only a reminder</system-reminder>This session is being continued from a previous conversation.", "2026-12-17T03:05:00.000Z"),
  );
  assert.deepEqual(readClaudeTranscript(SID, OPTS, root), []);
});

test("transcript: a user message that only mentions a synthetic marker is kept", () => {
  const kept = [
    "What does <command-name> do?",
    "Explain <local-command-caveat> tags",
    "The line Base directory for this skill: none, what now?",
    "Is this session being continued from a previous conversation?",
    "See [Image: original 2880x1800, displayed at 1440x900]",
    "[Image: attached]",
    "[Image #1] what is in this picture?",
  ];
  write(...kept.map((prompt, i) => user(prompt, `2026-12-17T03:0${i}:00.000Z`)));
  assert.deepEqual(readClaudeTranscript(SID, OPTS, root)?.map((t) => t.prompt), kept);
});

test("transcript: an assistant line that only calls tools adds no text", () => {
  write(
    // Text before any user message belongs to no turn.
    assistant([text("ORPHAN_ANSWER")]),
    user("question"),
    assistant([{ type: "tool_use", name: "Bash", input: {} }]),
    assistant([text("")]),
    { type: "assistant", isSidechain: false, message: { role: "assistant", content: "a plain string" } },
  );
  assert.deepEqual(readClaudeTranscript(SID, OPTS, root), [{ prompt: "question", reply: "", startedAt: AT("2026-12-17T03:03:02.533Z"), truncated: false }]);
});

test("transcript: only the newest maxTurns are returned and long replies are cut", () => {
  write(
    user("q1"), assistant([text("a1")]),
    user("q2", "2026-12-17T03:04:00.000Z"), assistant([text("a2")]),
    user("q3", "2026-12-17T03:05:00.000Z"), assistant([text("x".repeat(1000))]), assistant([text("y".repeat(600))]),
    user("q4", "2026-12-17T03:06:00.000Z"), assistant([text("z".repeat(1500))]),
  );
  const turns = readClaudeTranscript(SID, { maxTurns: 3, maxReplyChars: 1500 }, root)!;
  assert.deepEqual(turns.map((t) => t.prompt), ["q2", "q3", "q4"], "oldest first");
  assert.deepEqual(turns.map((t) => t.truncated), [false, true, false]);
  assert.equal(turns[1]!.reply.length, 1501);
  assert.ok(turns[1]!.reply.endsWith("…"));
  assert.equal(turns[2]!.reply.length, 1500);
  assert.deepEqual(readClaudeTranscript(SID, { maxTurns: 0, maxReplyChars: 1500 }, root), []);
});

test("transcript: a session file over 32MB is read from its tail", () => {
  const filler = JSON.stringify(user("filler " + "x".repeat(1000))) + "\n";
  // Just over the limit, so the reader cannot take the whole-file shortcut.
  const head = filler.repeat(Math.ceil((32 * 1024 * 1024) / filler.length) + 2);
  writeFileSync(join(root, "-Users-a1-Develop-CoBOT", SID + ".jsonl"), head +
    JSON.stringify(user("last question", "2026-12-17T03:09:00.000Z")) + "\n" +
    JSON.stringify(assistant([text("last answer")])) + "\n");
  const turns = readClaudeTranscript(SID, { maxTurns: 2, maxReplyChars: 1500 }, root)!;
  assert.deepEqual(turns.map((t) => [t.prompt, t.reply]), [["filler " + "x".repeat(1000), ""], ["last question", "last answer"]]);
  // Every turn that survived is whole: the line cut by the tail boundary was dropped.
  const all = readClaudeTranscript(SID, { maxTurns: 1_000_000, maxReplyChars: 1500 }, root)!;
  assert.ok(all.length > 1000);
  assert.ok(all.every((t) => t.prompt === "filler " + "x".repeat(1000) || t.prompt === "last question"));
});

test("transcript: unknown, missing and text-less sessions are told apart", () => {
  for (const bad of ["", "../../etc/passwd", SID + "/../x", SID.toUpperCase().slice(0, 8) + "-Zb0a-4908-8706-050403020100", "../" + SID, SID + ".jsonl"]) {
    assert.equal(readClaudeTranscript(bad, OPTS, root), null, JSON.stringify(bad));
  }
  // Well-formed but no file anywhere.
  assert.equal(readClaudeTranscript("00000000-0000-4000-8000-000000000000", OPTS, root), null);
  // No transcript directory at all.
  assert.equal(readClaudeTranscript(SID, OPTS, join(root, "missing")), null);
  write({ type: "system", content: "x" }, user([{ type: "tool_result", content: "x" }]));
  assert.deepEqual(readClaudeTranscript(SID, OPTS, root), []);
});

test("transcript: a damaged line is skipped, not fatal; a missing timestamp gives 0", () => {
  write("{not json", "plain text", "null", "123", user("q1", "not a date"), assistant([text("a1")]));
  assert.deepEqual(readClaudeTranscript(SID, OPTS, root), [{ prompt: "q1", reply: "a1", startedAt: 0, truncated: false }]);
});

test("transcript: the session file is found in any project directory, and non-directories are ignored", () => {
  mkdirSync(join(root, "-other-project", "nested"), { recursive: true });
  writeFileSync(join(root, "-other-project", "nested", SID + ".jsonl"), JSON.stringify(user("deep")) + "\n");
  writeFileSync(join(root, "a-file.jsonl"), "");
  write(user("in the first project"));
  assert.deepEqual(readClaudeTranscript(SID, OPTS, root)?.map((t) => t.prompt), ["in the first project"]);
});
