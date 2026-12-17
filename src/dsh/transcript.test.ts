import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import zlib from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readDshTranscript } from "./transcript.js";

const zstdCompressSync: ((buf: Buffer) => Buffer) | undefined = (
  zlib as unknown as { zstdCompressSync?: (buf: Buffer) => Buffer }
).zstdCompressSync;

const SID = "1c72060b-1076-41a2-b6d7-48a578ccb1d3";
const OPTS = { maxTurns: 8, maxReplyChars: 1500 };

/** A temporary dsh sessions root: `<root>/sessions/<project>/<sessionId>/`. */
function makeRoot() {
  const tmp = mkdtempSync(join(tmpdir(), "cobot-dsh-tx-"));
  const sessionsRoot = join(tmp, "sessions");
  const sessionDir = join(sessionsRoot, "--tmp-proj--", SID);
  mkdirSync(sessionDir, { recursive: true });
  return {
    tmp,
    sessionsRoot,
    sessionDir,
    cleanup: () => rmSync(tmp, { recursive: true, force: true }),
  };
}

/** Write records to a session log: compressed when Node can, else as plain JSONL (the
 *  reader accepts both). */
function writeLog(path: string, records: unknown[], compress = true) {
  const lines = records.map((r) => JSON.stringify(r) + "\n");
  // Two frames, split at a record boundary: dsh appends one frame per batch.
  const frames = compress && zstdCompressSync
    ? [lines.slice(0, Math.ceil(lines.length / 2)).join(""), lines.slice(Math.ceil(lines.length / 2)).join("")]
        .filter((part) => part)
        .map((part) => zstdCompressSync(Buffer.from(part)))
    : [];
  writeFileSync(path, frames.length ? Buffer.concat(frames) : Buffer.from(lines.join("")));
}

const user = (text: string, time: number, seq: number, extra: Record<string, unknown> = {}) => ({
  type: "user/message",
  time,
  seq,
  data: { content: [{ type: "text", text }], source: { kind: "user" }, ...extra },
});
const synthetic = (kind: string, seq: number) => ({
  type: "user/message",
  time: 1000 + seq,
  seq,
  data: { content: [{ type: "text", text: "SYNTHETIC_" + kind }], source: { kind } },
});
const assistant = (blocks: Array<Record<string, unknown>>, time: number, seq: number) => ({
  type: "assistant/message",
  time,
  seq,
  data: { message: { content: blocks }, usage: { inputTokens: 10, outputTokens: 2 } },
});
const text = (t: string) => ({ type: "text", text: t });

test("dsh transcript: user messages start turns, assistant text fills them; other records are left out", () => {
  const root = makeRoot();
  try {
    writeLog(join(root.sessionDir, "session.v4.jsonl.zstd"), [
      { type: "session", cwd: "/tmp/proj", createdAt: 1, seq: 0 },
      user("first question", 1_700_000_000_000, 1),
      { type: "system/message", time: 5, seq: 2, data: { content: [{ type: "text", text: "SYSTEM_TEXT" }] } },
      assistant([{ type: "reasoning", text: "PRIVATE_REASONING" }, { type: "text", text: "  first answer  " }], 1_700_000_001_000, 3),
      { type: "tool/call", time: 6, seq: 4, data: { name: "Bash" } },
      { type: "tool/result", time: 7, seq: 5, data: { output: "TOOL_OUTPUT" } },
      assistant([{ type: "tool_use", id: "t1", name: "Read", input: { p: "TOOL_INPUT" } }], 8, 6),
      assistant([text("second step")], 9, 7),
      // A string time is parsed as a date (a bare number string is not one: → 0).
      { ...user("second question", 0, 8), time: "2023-11-14T22:13:22.000Z" },
      assistant([text("second answer")], 10, 9),
      { type: "step/start", seq: 10 },
      { type: "turn/end", seq: 11 },
    ]);
    const turns = readDshTranscript(SID, { ...OPTS, sessionsRoot: root.sessionsRoot });
    assert.deepEqual(turns, [
      { prompt: "first question", reply: "first answer\n\nsecond step", startedAt: 1_700_000_000_000, truncated: false },
      { prompt: "second question", reply: "second answer", startedAt: Date.parse("2023-11-14T22:13:22.000Z"), truncated: false },
    ]);
    // The `session-<uuid>` id form is a directory of its own name (dsh uses both forms).
    const prefixedDir = join(root.sessionsRoot, "--tmp-proj--", "session-" + SID);
    mkdirSync(prefixedDir, { recursive: true });
    assert.equal(readDshTranscript("session-" + SID, { ...OPTS, sessionsRoot: root.sessionsRoot }), null, "no log yet");
    writeLog(join(prefixedDir, "session.v4.jsonl.zstd"), [user("prefixed", 5, 1)]);
    assert.deepEqual(readDshTranscript("session-" + SID, { ...OPTS, sessionsRoot: root.sessionsRoot })!.map((t) => t.prompt), ["prefixed"]);
    assert.equal(readDshTranscript(SID, { ...OPTS, sessionsRoot: root.sessionsRoot })!.length, 2, "the bare id is not affected");
    // Text the user typed is kept as is: only the record types are filtered.
    assert.ok(!JSON.stringify(turns).includes("PRIVATE_REASONING"));
  } finally {
    root.cleanup();
  }
});

test("dsh transcript: assistant text before any user message is dropped", () => {
  const root = makeRoot();
  try {
    writeLog(join(root.sessionDir, "session.v4.jsonl"), [
      assistant([text("ORPHAN_REPLY")], 1, 1),
      user("a question", 2, 2),
      assistant([text("an answer")], 3, 3),
    ]);
    assert.deepEqual(readDshTranscript(SID, { ...OPTS, sessionsRoot: root.sessionsRoot }), [
      { prompt: "a question", reply: "an answer", startedAt: 2, truncated: false },
    ]);
  } finally {
    root.cleanup();
  }
});

test("dsh transcript: synthetic user messages start no turn; their answers join the previous turn", () => {
  const root = makeRoot();
  try {
    writeLog(join(root.sessionDir, "session.v4.jsonl.zstd"), [
      synthetic("agent-instructions", 1),
      assistant([text("ORPHAN_ANSWER")], 2, 2),
      user("real question", 3, 3),
      synthetic("runtime-context", 4),
      assistant([text("answer part 1")], 5, 5),
      synthetic("time-context", 6),
      synthetic("tool-jobs", 7),
      assistant([text("answer part 2")], 8, 8),
      { type: "user/message", time: 9, seq: 9, data: { content: [{ type: "text", text: "NO_SOURCE" }] } },
      assistant([text("answer part 3")], 10, 10),
      // A user message whose only text is a reminder is empty and starts no turn either.
      user("<system-reminder>only a reminder</system-reminder>", 11, 11),
      assistant([text("answer part 4")], 12, 12),
    ]);
    const turns = readDshTranscript(SID, { ...OPTS, sessionsRoot: root.sessionsRoot })!;
    assert.equal(turns.length, 1);
    assert.equal(turns[0]!.prompt, "real question");
    assert.equal(turns[0]!.reply, "answer part 1\n\nanswer part 2\n\nanswer part 3\n\nanswer part 4");
    assert.ok(!JSON.stringify(turns).includes("SYNTHETIC_"));
    assert.ok(!JSON.stringify(turns).includes("ORPHAN_"));
  } finally {
    root.cleanup();
  }
});

test("dsh transcript: <system-reminder> blocks are stripped from the prompt", () => {
  const root = makeRoot();
  try {
    writeLog(join(root.sessionDir, "session.v4.jsonl.zstd"), [
      {
        type: "user/message", time: 1, seq: 1,
        data: {
          content: [
            { type: "text", text: "<system-reminder>a reminder\nspanning lines</system-reminder>" },
            { type: "text", text: "actual question" },
            { type: "text", text: "still the user" },
            { type: "image", source: { kind: "file" } },
          ],
          source: { kind: "user" },
        },
      },
      assistant([text("an answer")], 2, 2),
    ]);
    const turns = readDshTranscript(SID, { ...OPTS, sessionsRoot: root.sessionsRoot })!;
    assert.equal(turns.length, 1);
    assert.equal(turns[0]!.prompt, "actual question\n\nstill the user");
    assert.equal(turns[0]!.startedAt, 1);
  } finally {
    root.cleanup();
  }
});

test("dsh transcript: records are ordered by seq; a record without one follows its predecessor", () => {
  const root = makeRoot();
  try {
    writeLog(join(root.sessionDir, "session.v4.jsonl.zstd"), [
      // Written out of order, as a multi-frame log can be. A record without a seq follows
      // the nearest record before it that has one; with none before it, it comes first.
      assistant([text("answer two")], 12, 5),
      user("question two", 10, 4),
      { ...assistant([text("orphan tail")], 13, 0), seq: undefined },
      assistant([text("answer one")], 3, 2),
      user("question one", 1, 1),
      user("question three", 20, 0),
    ]);
    const turns = readDshTranscript(SID, { ...OPTS, sessionsRoot: root.sessionsRoot })!;
    // "orphan tail" takes the seq of the record before it in the file (5); equal seq keeps
    // the file order, so it comes before "answer two".
    assert.deepEqual(turns.map((t) => t.prompt), ["question three", "question one", "question two"]);
    assert.deepEqual(turns.map((t) => t.reply), ["", "answer one", "orphan tail\n\nanswer two"]);

    // A record without a seq placed after one that has it is read right after it.
    writeLog(join(root.sessionDir, "session.v4.jsonl.zstd"), [
      user("question two", 10, 4),
      { ...assistant([text("tail two")], 13, 0), seq: undefined },
      assistant([text("answer one")], 3, 2),
      user("question one", 1, 1),
    ]);
    const after = readDshTranscript(SID, { ...OPTS, sessionsRoot: root.sessionsRoot })!;
    assert.deepEqual(after.map((t) => t.reply), ["answer one", "tail two"]);
    // Equal seq keeps the file order.
    writeLog(join(root.sessionDir, "session.v4.jsonl.zstd"), [
      user("question", 1, 7),
      assistant([text("a")], 2, 7),
      assistant([text("b")], 3, 7),
    ]);
    assert.equal(readDshTranscript(SID, { ...OPTS, sessionsRoot: root.sessionsRoot })![0]!.reply, "a\n\nb");
  } finally {
    root.cleanup();
  }
});

test("dsh transcript: maxTurns keeps the newest turns; long replies are cut and flagged", () => {
  const root = makeRoot();
  try {
    const records = [];
    for (let i = 1; i <= 5; i++) {
      records.push(user("question " + i, i, i * 2), assistant([text("answer " + i)], i, i * 2 + 1));
    }
    writeLog(join(root.sessionDir, "session.v4.jsonl.zstd"), records);
    const turns = readDshTranscript(SID, { ...OPTS, sessionsRoot: root.sessionsRoot })!;
    assert.deepEqual(turns.map((t) => t.prompt), ["question 1", "question 2", "question 3", "question 4", "question 5"]);

    const two = readDshTranscript(SID, { ...OPTS, maxTurns: 2, sessionsRoot: root.sessionsRoot })!;
    assert.deepEqual(two.map((t) => [t.prompt, t.startedAt]), [["question 4", 4], ["question 5", 5]]);
    assert.deepEqual(readDshTranscript(SID, { ...OPTS, maxTurns: 0, sessionsRoot: root.sessionsRoot }), []);

    writeLog(join(root.sessionDir, "session.v4.jsonl.zstd"), [
      user("question", 1, 1),
      assistant([text("x".repeat(9))], 2, 2),
      assistant([text("y".repeat(9))], 3, 3),
    ]);
    const full = readDshTranscript(SID, { ...OPTS, maxReplyChars: 20, sessionsRoot: root.sessionsRoot })!;
    assert.equal(full[0]!.reply.length, 20);
    assert.equal(full[0]!.truncated, false);
    // The cut is at the character count, as in the Claude Code reader, wherever it falls
    // (here right after the blank line between the two blocks).
    const mid = readDshTranscript(SID, { ...OPTS, maxReplyChars: 15, sessionsRoot: root.sessionsRoot })!;
    assert.equal(mid[0]!.reply, "xxxxxxxxx\n\nyyyy…");
    assert.equal(mid[0]!.truncated, true);
    // Exactly the limit is not cut; one character more is.
    writeLog(join(root.sessionDir, "session.v4.jsonl.zstd"), [user("question", 1, 1), assistant([text("x".repeat(10))], 2, 2)]);
    const atLimit = readDshTranscript(SID, { ...OPTS, maxReplyChars: 10, sessionsRoot: root.sessionsRoot })![0]!;
    assert.deepEqual([atLimit.reply, atLimit.truncated], ["xxxxxxxxxx", false]);
    writeLog(join(root.sessionDir, "session.v4.jsonl.zstd"), [user("question", 1, 1), assistant([text("x".repeat(11))], 2, 2)]);
    const cut = readDshTranscript(SID, { ...OPTS, maxReplyChars: 10, sessionsRoot: root.sessionsRoot })![0]!;
    assert.deepEqual([cut.reply, cut.truncated], ["xxxxxxxxxx…", true]);
  } finally {
    root.cleanup();
  }
});

test("dsh transcript: unknown ids and missing logs give null; a log without text gives []", () => {
  const root = makeRoot();
  try {
    // Records, but no user message and no text: a log without a conversation.
    writeLog(join(root.sessionDir, "session.v4.jsonl.zstd"), [
      { type: "session/title", seq: 1, data: { title: "A title" } },
      assistant([{ type: "reasoning", text: "THINKING" }, { type: "tool_use", name: "Bash", input: {} }], 2, 2),
      { type: "tool/call", seq: 3, data: { name: "Bash" } },
      { type: "compaction/summary", seq: 4 },
    ]);
    const read = (id: string, sessionsRoot = root.sessionsRoot) => readDshTranscript(id, { ...OPTS, sessionsRoot });

    assert.deepEqual(read(SID), []);

    for (const bad of [
      "../../etc/passwd",
      "..",
      "session-" + SID + "/../" + SID,
      SID + "/x",
      "session-not-a-uuid",
      "",
      " " + SID,
    ]) {
      assert.equal(read(bad), null, JSON.stringify(bad));
    }
    // A well-formed id that has no directory, or a root that does not exist.
    assert.equal(read("00000000-0000-4000-8000-000000000000"), null);
    assert.equal(read(SID, join(root.tmp, "no-such-root")), null);
    // A session directory without a log file.
    mkdirSync(join(root.sessionsRoot, "--other-proj--", "00000000-0000-4000-8000-000000000001"), { recursive: true });
    assert.equal(read("00000000-0000-4000-8000-000000000001"), null);

    // A prompt that was never answered in text is still a turn, with an empty reply (as in
    // the Claude Code reader).
    writeLog(join(root.sessionDir, "session.v4.jsonl.zstd"), [
      user("unanswered", 7, 1),
      assistant([{ type: "tool_use", name: "Bash", input: {} }], 8, 2),
    ]);
    assert.deepEqual(read(SID), [{ prompt: "unanswered", reply: "", startedAt: 7, truncated: false }]);
  } finally {
    root.cleanup();
  }
});

test("dsh transcript: the log is found in any project directory, the newest of a session wins", () => {
  const root = makeRoot();
  try {
    writeLog(join(root.sessionDir, "session.v4.jsonl.zstd"), [user("old", 1, 1), assistant([text("OLD_REPLY")], 2, 2)]);
    const other = join(root.sessionsRoot, "--other-proj--", SID);
    mkdirSync(other, { recursive: true });
    writeLog(join(other, "session.v5.jsonl"), [user("new", 3, 1), assistant([text("NEW_REPLY")], 4, 2)]);
    // Written last, so it has the newer mtime.
    const turns = readDshTranscript(SID, { ...OPTS, sessionsRoot: root.sessionsRoot })!;
    assert.deepEqual(turns.map((t) => t.prompt + " → " + t.reply), ["new → NEW_REPLY"]);
  } finally {
    root.cleanup();
  }
});

test("dsh transcript: damaged lines and frames are skipped, never thrown", () => {
  const root = makeRoot();
  try {
    const path = join(root.sessionDir, "session.v4.jsonl.zstd");
    // seq: 0 is dropped below to make a record without one.
    writeLog(path, [
      user("question", 1, 1),
      { type: "nonsense", seq: 2 },
      "not json at all",
      [1, 2, 3],
      assistant([text("answer"), null as unknown as Record<string, unknown>], 3, 3),
    ]);
    let turns = readDshTranscript(SID, { ...OPTS, sessionsRoot: root.sessionsRoot })!;
    assert.deepEqual(turns.map((t) => [t.prompt, t.reply]), [["question", "answer"]]);

    // A log whose content is not JSON at all.
    // Plain text that is no record at all: a log without a conversation.
    writeFileSync(path, Buffer.from("garbage {\n{broken\n"));
    assert.deepEqual(readDshTranscript(SID, { ...OPTS, sessionsRoot: root.sessionsRoot }), []);

    // A file that starts with a zstd frame but is not one: a log we cannot read.
    writeFileSync(path, Buffer.concat([Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), Buffer.from("not zstd at all".repeat(100))]));
    assert.equal(readDshTranscript(SID, { ...OPTS, sessionsRoot: root.sessionsRoot }), null);

    // A valid frame after a damaged one still decodes.
    if (zstdCompressSync) {
      const good = zstdCompressSync(Buffer.from(JSON.stringify(user("late question", 5, 1)) + "\n" + JSON.stringify(assistant([text("late answer")], 6, 2)) + "\n"));
      writeFileSync(path, Buffer.concat([Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), Buffer.alloc(64, 1), good]));
      turns = readDshTranscript(SID, { ...OPTS, sessionsRoot: root.sessionsRoot })!;
      assert.deepEqual(turns.map((t) => [t.prompt, t.reply]), [["late question", "late answer"]]);
    }

    // A missing or unusable time is 0, not an error.
    writeLog(path, [
      { ...user("no time", 0, 0), seq: undefined },
      { ...user("bad time", 0, 2), time: "not a date" },
      { ...user("unused", 0, 3), data: { content: "a plain string", source: { kind: "user" } } },
      { type: "user/message", time: Date.parse("2026-01-02T03:04:05.000Z"), seq: 4, data: { content: [{ type: "text", text: "iso time" }], source: { kind: "user" } } },
    ]);
    turns = readDshTranscript(SID, { ...OPTS, sessionsRoot: root.sessionsRoot })!;
    assert.deepEqual(turns.map((t) => [t.prompt, t.startedAt]), [["no time", 0], ["bad time", 0], ["iso time", Date.parse("2026-01-02T03:04:05.000Z")]]);
  } finally {
    root.cleanup();
  }
});

test("dsh transcript: a log over 32 MB is not read", () => {
  const root = makeRoot();
  try {
    const path = join(root.sessionDir, "session.v4.jsonl");
    const line = JSON.stringify({ type: "session", seq: 0 }) + "\n";
    writeFileSync(path, Buffer.from(line));
    assert.deepEqual(readDshTranscript(SID, { ...OPTS, sessionsRoot: root.sessionsRoot }), []);
    // Same content, padded past the limit with whitespace between records.
    writeFileSync(path, Buffer.concat([Buffer.from(line), Buffer.alloc(32 * 1024 * 1024 + 1, 0x20), Buffer.from(line)]));
    assert.equal(readDshTranscript(SID, { ...OPTS, sessionsRoot: root.sessionsRoot }), null);
  } finally {
    root.cleanup();
  }
});
