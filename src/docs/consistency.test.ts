import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { getVersion } from "../version.js";

/**
 * Documentation-consistency gate.
 *
 * Nothing else stops "code changed, docs didn't" from landing on main: the
 * command list, the config reference and the changelog all drift silently.
 * These assertions turn that drift into a red test. Everything is parsed from
 * the real sources — no hard-coded copy of the command list — so a new command
 * or config key is covered automatically.
 *
 * The repo root is resolved from THIS file's location, not process.cwd(), so
 * the gate behaves identically whether `npm test` runs at the repo root, from
 * a subdirectory, or on a CI runner.
 */
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");

const read = (rel: string): string => readFileSync(resolve(ROOT, rel), "utf8");

/** All `command: "xxx"` literals declared in the BOT_COMMANDS table. This is
 *  the same table that drives setMyCommands and /help, so it is authoritative. */
function readCommands(): string[] {
  const src = read("src/bot/commands.ts");
  const names = [...src.matchAll(/\bcommand:\s*"([^"]+)"/g)].map((m) => m[1]!);
  // De-dupe while keeping declaration order for readable failure messages.
  return [...new Set(names)];
}

/** Whether `doc` mentions `/${name}` as a whole command token. The lookahead
 *  prevents `/new` from being satisfied by `/newproj`, and `/stop` by
 *  `/stop_task`; a second lookbehind keeps `/version` from matching
 *  `x/version`. */
function docMentionsCommand(doc: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\w/])/${escaped}(?![\\w-])`, "m").test(doc);
}

// ── 1) every registered command is documented ──────────────────────────────

test("docs gate: every command in BOT_COMMANDS appears in README.md and docs/commands.md", () => {
  const commands = readCommands();
  assert.ok(commands.length > 0, "parsed zero commands from src/bot/commands.ts — parser is broken");

  const targets = ["README.md", "docs/commands.md"];
  const failures: string[] = [];
  for (const file of targets) {
    const doc = read(file);
    const missing = commands.filter((c) => !docMentionsCommand(doc, c));
    if (missing.length) {
      failures.push(
        `  • ${file} is missing: ${missing.map((c) => `/${c}`).join(", ")}\n` +
          `    add a row to the command table in ${file} (e.g. | \`/${missing[0]}\` | <description> |)`,
      );
    }
  }
  assert.equal(
    failures.length,
    0,
    `Documentation drift — every command must be listed in BOTH docs.\n${failures.join("\n")}`,
  );
});

// ── 2) CHANGELOG has a section for the current version ─────────────────────

test("docs gate: CHANGELOG.md has a `## [<package version>]` section", () => {
  const version = getVersion();
  assert.notEqual(version, "unknown", "could not read version from package.json");
  const changelog = read("CHANGELOG.md");
  // Accept an optional trailing date: `## [0.2.0] - 2026-12-05` or `## [0.2.0]`.
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^##\\s*\\[${escaped}\\](?:\\s*[-–—].*)?\\s*$`, "m");
  assert.ok(
    re.test(changelog),
    `CHANGELOG.md has no section for the current version (${version}).\n` +
      `Add a heading like:  ## [${version}] - YYYY-MM-DD\n` +
      `(and file the pending entries under it).`,
  );
});

// ── 3) every top-level config key is documented in README ──────────────────

/**
 * Keys that legitimately live only in config.example.yaml. Keep this list as
 * short as possible — documenting the key in README.md is always preferred.
 * (Currently empty: all top-level keys have a README section.)
 */
const CONFIG_KEY_EXEMPT: readonly string[] = [];

test("docs gate: every top-level key in config.example.yaml appears in README.md", () => {
  const example = parseYaml(read("config.example.yaml")) as Record<string, unknown>;
  const keys = Object.keys(example ?? {});
  assert.ok(keys.length > 0, "parsed zero top-level keys from config.example.yaml — parser is broken");

  const readme = read("README.md");
  const missing = keys.filter((key) => {
    if (CONFIG_KEY_EXEMPT.includes(key)) return false;
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return !new RegExp(`\\b${escaped}\\b`).test(readme);
  });
  assert.deepEqual(
    missing,
    [],
    `config.example.yaml declares top-level keys missing from README.md: ${missing.join(", ")}.\n` +
      `Document each in the "Configuration" section of README.md (and mention env overrides if any),\n` +
      `or add it to CONFIG_KEY_EXEMPT in this file with a comment explaining why it is internal-only.`,
  );
});

// ── version single-source-of-truth ─────────────────────────────────────────

test("getVersion() matches package.json", () => {
  const pkg = JSON.parse(read("package.json")) as { version?: string };
  assert.equal(getVersion(), pkg.version);
});
