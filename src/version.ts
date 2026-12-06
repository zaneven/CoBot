import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * CoBot version — single source of truth is the repo's `package.json`.
 *
 * Why walk up the directory tree instead of a fixed `../package.json`?
 * This module is loaded in two different shapes:
 *   - `tsx src/version.ts`        → file lives at `<repo>/src/version.ts`
 *   - a `tsc` build (`npm run build`) → file lives at `<repo>/dist/version.js`
 *                                   (or `<repo>/dist/src/version.js` with a
 *                                   different `rootDir`/`outDir` layout)
 * A hard-coded relative depth would only work for one of them. Walking upward
 * until we find a `package.json` that carries a `version` handles every layout
 * and is also immune to an `outDir` rename. The walk is bounded and every
 * failure is swallowed: callers (startup logging, `/version`, the docs gate)
 * must never crash because of an unusual packaging path — a missing version
 * degrades to "unknown".
 */
export function getVersion(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  // 8 levels is far deeper than any plausible repo layout; the bound also
  // prevents a pathological symlink loop from spinning forever.
  for (let i = 0; i < 8; i++) {
    const candidate = join(dir, "package.json");
    if (existsSync(candidate)) {
      try {
        const pkg = JSON.parse(readFileSync(candidate, "utf8")) as { version?: unknown };
        if (typeof pkg.version === "string" && pkg.version.trim()) return pkg.version.trim();
      } catch {
        // Malformed package.json (or unreadable) — keep walking upward.
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return "unknown";
}
