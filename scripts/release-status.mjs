#!/usr/bin/env node
//
// Release status — a non-blocking "time to release?" hint for the pre-push
// hook. Read-only: it never writes to the repo, the index or git.
//
// Prints one line when there is something unreleased:
//
//   [release] v0.3.0 之后有 3 个未发布 commit，Unreleased 里有 5 条 —— 记得发版：npm run release -- minor
//
// Prints nothing and exits 0 when everything is released, when git cannot
// answer (no tag yet is handled separately; not a repo / git missing → silent),
// or when CHANGELOG.md is unreadable.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Trimmed stdout of a read-only git command at the repo root. Throws when git
 *  cannot answer; the caller treats that as "nothing to report". */
function git(...args) {
  return execFileSync("git", ["-C", ROOT, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/** The `## [Unreleased]` section of the changelog, up to the next `## [`
 *  heading ("" when the section is missing). Tolerates CRLF and an optional
 *  trailing date on the heading. */
function unreleasedSection(changelog) {
  const lines = changelog.replace(/\r\n/g, "\n").split("\n");
  const start = lines.findIndex((l) => /^##\s*\[Unreleased\](?:\s*[-–—].*)?\s*$/.test(l));
  if (start < 0) return "";
  const body = [];
  for (const line of lines.slice(start + 1)) {
    if (/^##\s*\[/.test(line)) break;
    body.push(line);
  }
  return body.join("\n");
}

/** `- item` lines under the `### ` sub-headings of [Unreleased]. */
function countUnreleasedEntries(changelog) {
  return unreleasedSection(changelog)
    .split("\n")
    .filter((l) => /^\s*-\s+\S/.test(l)).length;
}

/** Bump level implied by the conventional-commit subjects since `tag`:
 *  breaking change → major, a `feat` → minor, otherwise patch. */
function suggestedBump(range) {
  const lines = git("log", "--format=%s%n%b", `${range}`).split("\n");
  if (lines.some((s) => /^\w+(\(.+\))?!:/.test(s) || /^BREAKING[- ]CHANGE/.test(s))) return "major";
  if (lines.some((s) => /^feat(\(.+\))?!?:/.test(s))) return "minor";
  return "patch";
}

function main() {
  let tag;
  try {
    tag = git("describe", "--tags", "--abbrev=0", "--match", "v*");
  } catch {
    tag = null; // no `v*` tag yet (or not a git repo — then the next call throws too)
  }

  let changelog;
  try {
    changelog = readFileSync(resolve(ROOT, "CHANGELOG.md"), "utf8");
  } catch {
    return; // nothing to report without a changelog
  }

  try {
    const entries = countUnreleasedEntries(changelog);
    if (tag === null) {
      // Only "released" once there is a tag, so any HEAD commit is unreleased.
      const commits = Number(git("rev-list", "--count", "HEAD"));
      if (commits > 0 || entries > 0) {
        const bump = commits > 0 ? suggestedBump("HEAD") : "patch";
        console.log(
          `[release] 还没有发过版：HEAD 上有 ${commits} 个 commit，Unreleased 里有 ${entries} 条 —— 记得发版：npm run release -- ${bump}`,
        );
      }
      return;
    }
    const commits = Number(git("rev-list", "--count", `${tag}..HEAD`));
    if (commits > 0 || entries > 0) {
      const bump = commits > 0 ? suggestedBump(`${tag}..HEAD`) : "patch";
      console.log(
        `[release] ${tag} 之后有 ${commits} 个未发布 commit，Unreleased 里有 ${entries} 条 —— 记得发版：npm run release -- ${bump}`,
      );
    }
  } catch {
    // not a git repo / shallow clone without history / git missing → stay silent
  }
}

main();
