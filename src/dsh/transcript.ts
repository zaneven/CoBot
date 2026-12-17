import { readFileSync, readdirSync, statSync } from "node:fs";
import type { Dirent } from "node:fs";
import { join } from "node:path";
import type { ReadTranscriptOptions, TranscriptTurn } from "../claude/transcript.js";
import { decodeSessionLog, newestLog, resolveDshHome } from "./sessions.js";

/**
 * Reads the conversation of a dsh (DeepSeek Harness) session from its local log
 * (`$DSH_HOME/sessions/<cwd-encoded-dir>/<sessionId>/session.vN.jsonl.zstd`).
 *
 * Only two kinds of record carry a conversation: a `user/message` whose source is the
 * user (that starts a turn) and an `assistant/message`, whose text blocks are appended to
 * the open turn. Reasoning blocks, tool calls and every other record type are left out.
 *
 * dsh writes many `user/message` records the user never typed (runtime context, the time,
 * the skill catalog, agent messages …), told apart by `data.source.kind`: only `"user"`
 * starts a turn. The assistant text that answers any other kind joins the previous turn.
 */

/** A log larger than this is not read at all. A zstd frame cannot be decoded from its
 *  tail, so there is no partial read as for Claude Code's plain-text transcripts. */
const MAX_FILE_BYTES = 32 * 1024 * 1024;

/** A bare UUID, or the `session-<uuid>` form dsh hands out over ACP. Anything else is
 *  refused: the id becomes a path segment. */
const SESSION_ID_RE = /^(session-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SYSTEM_REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/g;

interface DshRecord {
  type?: unknown;
  seq?: unknown;
  time?: unknown;
  data?: { source?: { kind?: unknown }; content?: unknown; message?: { content?: unknown } };
}

/** The text blocks of a `content` array, trimmed and joined by a blank line. Empty when
 *  there is no text block (reasoning, tool calls, images). */
function textOf(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    const text = (block as { type?: unknown; text?: unknown } | null)?.text;
    if ((block as { type?: unknown } | null)?.type === "text" && typeof text === "string") {
      const trimmed = text.trim();
      if (trimmed) parts.push(trimmed);
    }
  }
  return parts.join("\n\n");
}

/** The record time in ms since the epoch; 0 when it is missing or not a date. */
function timeMs(value: unknown): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  return 0;
}

/** Whether a buffer starts with a zstd frame (magic `28 b5 2f fd`). */
function isZstd(buf: Buffer): boolean {
  return buf.length >= 4 && buf[0] === 0x28 && buf[1] === 0xb5 && buf[2] === 0x2f && buf[3] === 0xfd;
}

/** The records in order of their `seq`. A record without a (numeric) `seq` keeps its place
 *  next to the record before it, which is the file order dsh appends in. */
function sortBySeq(records: DshRecord[]): DshRecord[] {
  const keyed = records.map((record, index) => ({
    record,
    index,
    seq: typeof record.seq === "number" ? record.seq : null,
  }));
  let previous: number | null = null;
  for (const entry of keyed) {
    if (entry.seq === null) entry.seq = previous ?? -Infinity;
    else previous = entry.seq;
  }
  return keyed.sort((a, b) => (a.seq as number) - (b.seq as number) || a.index - b.index).map((entry) => entry.record);
}

/** The newest log of this session, searched in every project directory. */
function findLog(sessionId: string, sessionsRoot: string): string | null {
  let entries: Dirent[];
  try {
    entries = readdirSync(sessionsRoot, { withFileTypes: true });
  } catch {
    return null; // no sessions directory at all
  }
  let best: { path: string; mtime: number } | null = null;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const log = newestLog(join(sessionsRoot, entry.name, sessionId));
    if (!log) continue;
    try {
      const mtime = statSync(log).mtimeMs;
      if (!best || mtime > best.mtime) best = { path: log, mtime };
    } catch { /* unreadable entry — skip */ }
  }
  return best?.path ?? null;
}

/**
 * Reads the newest turns of a dsh session from its local log.
 *
 * Returns `null` when there is no such log (unknown session id, no sessions directory, a
 * log too large to read, or one that cannot be decoded, e.g. zstd is unavailable), and
 * `[]` when the log holds records but no conversation text.
 *
 * @param opts.sessionsRoot Where to look for the log; defaults to `$DSH_HOME/sessions`.
 */
export function readDshTranscript(
  sessionId: string,
  opts: ReadTranscriptOptions & { sessionsRoot?: string },
): TranscriptTurn[] | null {
  if (!SESSION_ID_RE.test(sessionId)) return null;
  try {
    const log = findLog(sessionId, opts.sessionsRoot ?? join(resolveDshHome(), "sessions"));
    if (!log) return null;
    const buf = readFileSync(log);
    if (buf.length > MAX_FILE_BYTES) return null;

    const records = decodeSessionLog(buf).map((record) => record as DshRecord);
    // A compressed log that yielded nothing could not be decoded (damaged frames, or a Node
    // without zstd): that is a log we cannot read, not an empty conversation.
    if (records.length === 0 && isZstd(buf)) return null;

    const turns: TranscriptTurn[] = [];
    let current: TranscriptTurn | null = null;
    for (const record of sortBySeq(records)) {
      if (record.type === "user/message") {
        if (record.data?.source?.kind !== "user") continue; // not typed by the user
        const prompt = textOf(record.data.content).replace(SYSTEM_REMINDER_RE, "").trim();
        if (!prompt) continue;
        current = { prompt, reply: "", startedAt: timeMs(record.time), truncated: false };
        turns.push(current);
      } else if (record.type === "assistant/message" && current) {
        const text = textOf(record.data?.message?.content);
        if (!text) continue; // reasoning and tool calls only
        current.reply = current.reply ? current.reply + "\n\n" + text : text;
      }
    }

    const newest = opts.maxTurns > 0 ? turns.slice(-opts.maxTurns) : [];
    for (const turn of newest) {
      turn.reply = turn.reply.trim();
      if (turn.reply.length > opts.maxReplyChars) {
        turn.reply = turn.reply.slice(0, opts.maxReplyChars) + "…";
        turn.truncated = true;
      }
    }
    return newest;
  } catch {
    return null; // unreadable log: the caller falls back to its own records
  }
}
