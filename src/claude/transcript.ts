import { closeSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import type { Dirent } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Reads a Claude Code session transcript (`~/.claude/projects/<slug>/<sessionId>.jsonl`).
 *
 * The file is one JSON object per line, in time order. Only two kinds of line carry a
 * conversation: a `user` line with text (that starts a turn) and an `assistant` line
 * whose text blocks are appended to the open turn. Tool calls, tool results, sub-agent
 * (`isSidechain`) lines and every other record type are left out.
 *
 * This is read directly rather than through the SDK's `getSessionMessages()`: that
 * derives the project directory from `cwd` and misses sessions whose directory name
 * was cased differently when it was created.
 *
 * Claude Code also writes `user` lines that the user never typed (a compaction summary, the
 * wrapper of a slash command, an expanded skill, the placeholder of a pasted image). Those
 * start no turn: see `isSyntheticUserMessage`.
 */

export interface TranscriptTurn {
  /** The user's text of the turn, without `<system-reminder>` blocks. */
  prompt: string;
  /** The turn's assistant text blocks, joined by a blank line. */
  reply: string;
  /** Timestamp of the user message in ms since the epoch; 0 when the line has none. */
  startedAt: number;
  /** Whether `reply` was cut to `maxReplyChars`. */
  truncated: boolean;
}

export interface ReadTranscriptOptions {
  /** How many of the newest turns to return. */
  maxTurns: number;
  /** Longest reply kept per turn, before the trailing "…". */
  maxReplyChars: number;
}

/** Sessions larger than this are read from their tail only, so a long-lived session cannot
 *  exhaust memory. Turns that fell before the tail are not returned. */
const MAX_FILE_BYTES = 32 * 1024 * 1024;

const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SYSTEM_REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/g;

const PASTED_IMAGE_RE = /^\[Image: original \d+x\d+/;

const SYNTHETIC_USER_PREFIXES = [
  // written after a compaction: a summary of the conversation so far
  "This session is being continued from a previous conversation",
  "<local-command-caveat>",
  "<command-name>",
  "<command-message>",
  "Base directory for this skill:",
];

/** Whether this `user` text was written by Claude Code rather than typed by the user. It is
 *  decided by what the text starts with, so a message that merely mentions one of these
 *  still counts as the user's. Call it on text already stripped of `<system-reminder>`. */
function isSyntheticUserMessage(text: string): boolean {
  return SYNTHETIC_USER_PREFIXES.some((prefix) => text.startsWith(prefix)) || PASTED_IMAGE_RE.test(text);
}

interface TranscriptLine {
  type?: unknown;
  isSidechain?: unknown;
  timestamp?: unknown;
  message?: { content?: unknown };
}

/** The first project directory that holds this session's file. */
function findTranscriptFile(sessionId: string, projectsRoot: string): string | null {
  let entries: Dirent[];
  try {
    entries = readdirSync(projectsRoot, { withFileTypes: true });
  } catch {
    return null; // no ~/.claude/projects on this machine
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const file = join(projectsRoot, entry.name, sessionId + ".jsonl");
    try {
      if (statSync(file).isFile()) return file;
    } catch { /* not in this project; try the next */ }
  }
  return null;
}

/** The file as text; files over `maxBytes` are read from their tail and the first, possibly
 *  cut, line is dropped. */
function readLines(file: string, size: number, maxBytes: number): string[] {
  let text: string;
  if (size <= maxBytes) {
    text = readFileSync(file, "utf8");
  } else {
    const chunk = Buffer.alloc(maxBytes);
    let filled = 0;
    const fd = openSync(file, "r");
    try {
      while (filled < maxBytes) {
        const n = readSync(fd, chunk, filled, maxBytes - filled, size - maxBytes + filled);
        if (n <= 0) break;
        filled += n;
      }
    } finally {
      closeSync(fd);
    }
    text = filled > 0 ? chunk.subarray(0, filled).toString("utf8") : "";
    const firstNewline = text.indexOf("\n");
    text = firstNewline >= 0 ? text.slice(firstNewline + 1) : "";
  }
  return text.split("\n");
}

/** The text blocks of a transcript `message.content` array, trimmed and joined by a blank
 *  line. Empty when there is no text block. */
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

function parseLine(line: string): TranscriptLine | null {
  if (!line) return null;
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === "object" && value !== null ? (value as TranscriptLine) : null;
  } catch {
    return null; // a damaged line is not worth failing the whole transcript
  }
}

/**
 * Reads the newest turns of a Claude Code session from its local transcript.
 *
 * Returns `null` when there is no such file (unknown session id, or no transcript directory at
 * all), and `[]` when the file exists but holds no conversation text.
 *
 * @param projectsRoot Where to look for the session file; defaults to `~/.claude/projects`.
 */
export function readClaudeTranscript(
  sessionId: string,
  opts: ReadTranscriptOptions,
  projectsRoot: string = join(homedir(), ".claude", "projects"),
): TranscriptTurn[] | null {
  // The id becomes a path segment: anything but a UUID is refused before it gets there.
  if (!SESSION_ID_RE.test(sessionId)) return null;
  try {
    const file = findTranscriptFile(sessionId, projectsRoot);
    if (!file) return null;
    const lines = readLines(file, statSync(file).size, MAX_FILE_BYTES);

    const turns: TranscriptTurn[] = [];
    let current: TranscriptTurn | null = null;
    for (const raw of lines) {
      const record = parseLine(raw);
      if (!record || record.isSidechain === true) continue;
      if (record.type === "user") {
        const content = record.message?.content;
        const prompt = (typeof content === "string" ? content : textOf(content)).replace(SYSTEM_REMINDER_RE, "").trim();
        // Not typed by the user: the turn stays open, so the assistant text that answers it
        // joins the previous turn, or is dropped when there is none.
        if (!prompt || isSyntheticUserMessage(prompt)) continue;
        const startedAt = Date.parse(typeof record.timestamp === "string" ? record.timestamp : "");
        current = { prompt, reply: "", startedAt: Number.isNaN(startedAt) ? 0 : startedAt, truncated: false };
        turns.push(current);
      } else if (record.type === "assistant" && current) {
        const text = textOf(record.message?.content);
        if (!text) continue; // a line that only calls tools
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
    return null; // unreadable file: the caller falls back to its own records
  }
}
