#!/usr/bin/env bash
#
# CoBot release helper — bumps package.json and cuts an annotated tag.
#
# Usage: bash scripts/release.sh <patch|minor|major>
#        npm run release -- <patch|minor|major>
#
# The release contract is "three things agree": package.json's version, a
# `## [X.Y.Z]` section in CHANGELOG.md, and the git tag `vX.Y.Z`. This script
# enforces it instead of trusting memory:
#   1. refuses to run on a dirty tree or off main
#   2. bumps `version` in package.json (that field only)
#   3. refuses to tag unless CHANGELOG.md already has `## [X.Y.Z]` — you write
#      the notes BEFORE releasing; an empty auto-generated section is useless
#   4. uses that CHANGELOG section as the annotated tag message
#   5. never commits or pushes — it prints the exact commands for you to run

set -euo pipefail

ROOT_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PKG_FILE="${ROOT_DIR}/package.json"
CHANGELOG_FILE="${ROOT_DIR}/CHANGELOG.md"

die() {
  echo "release: $*" >&2
  exit 1
}

# ── argument validation ─────────────────────────────────────────────────────
PART="${1:-}"
case "${PART}" in
  patch|minor|major) ;;
  *)
    die "usage: bash scripts/release.sh <patch|minor|major>"
    ;;
esac

command -v git >/dev/null 2>&1 || die "git is required"
command -v node >/dev/null 2>&1 || die "node is required"
[ -f "${PKG_FILE}" ] || die "package.json not found at ${PKG_FILE}"
[ -f "${CHANGELOG_FILE}" ] || die "CHANGELOG.md not found at ${CHANGELOG_FILE}"

# ── 1) clean tree + main branch ────────────────────────────────────────────
cd "${ROOT_DIR}"

BRANCH="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo "?")"
[ "${BRANCH}" = "main" ] || die "must run on 'main' (currently on '${BRANCH}')"

if [ -n "$(git status --porcelain)" ]; then
  echo "release: working tree is not clean — commit or stash first:" >&2
  git status --short >&2
  exit 1
fi

# ── 2) bump the version in package.json (only that field) ──────────────────
# Node does the semver arithmetic and the JSON round-trip; no jq / sed needed.
# `node -e` treats this script as CommonJS (cobot's package.json sets
# "type": "module", but -e does not inherit that), so `require` is available.
NEW_VERSION="$(node -e '
  const fs = require("node:fs");
  const [file, part] = process.argv.slice(1);
  const raw = fs.readFileSync(file, "utf8");
  const pkg = JSON.parse(raw);
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(pkg.version || ""));
  if (!m) {
    console.error(`release: unsupported current version "${pkg.version}" (expected X.Y.Z)`);
    process.exit(1);
  }
  let [major, minor, patch] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (part === "major") { major += 1; minor = 0; patch = 0; }
  else if (part === "minor") { minor += 1; patch = 0; }
  else { patch += 1; }
  pkg.version = `${major}.${minor}.${patch}`;
  // Preserve the file 2-space style and trailing newline.
  fs.writeFileSync(file, JSON.stringify(pkg, null, 2) + "\n");
  process.stdout.write(pkg.version);
' "${PKG_FILE}" "${PART}")"

[ -n "${NEW_VERSION}" ] || die "failed to compute the new version"

# ── 3) CHANGELOG must already document the new version ─────────────────────
if ! grep -Eq "^##[[:space:]]*\[${NEW_VERSION//./\\.}\]([[:space:]]|$)" "${CHANGELOG_FILE}"; then
  # Undo the bump so the tree stays clean and re-running is possible.
  git checkout -- "${PKG_FILE}" 2>/dev/null || true
  echo "release: CHANGELOG.md has no '## [${NEW_VERSION}]' section — refusing to release on version ${NEW_VERSION}." >&2
  echo "" >&2
  echo "先在 CHANGELOG.md 补 '## [${NEW_VERSION}]' 小节再重跑 / add a '## [${NEW_VERSION}]' section to CHANGELOG.md, then re-run:" >&2
  echo "  npm run release -- ${PART}" >&2
  exit 1
fi

# ── 4) tag message = the CHANGELOG section for this version ────────────────
TAG_NAME="v${NEW_VERSION}"
TAG_MSG="$(node -e '
  const fs = require("fs");
  const [file, version] = process.argv.slice(1);
  const lines = fs.readFileSync(file, "utf8").split("\n");
  const esc = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const head = new RegExp(`^##\\s*\\[${esc}\\]`);
  const out = [];
  let inSection = false;
  for (const line of lines) {
    if (head.test(line)) { inSection = true; continue; }
    // Stop at the next version heading, or the link-ref block at EOF.
    if (inSection && /^##\s+\[/.test(line)) break;
    if (inSection && /^\[[^\]]+\]:\s*http/.test(line)) break;
    if (inSection) out.push(line);
  }
  process.stdout.write(out.join("\n").trim());
' "${CHANGELOG_FILE}" "${NEW_VERSION}")"

[ -n "${TAG_MSG}" ] || TAG_MSG="CoBot ${TAG_NAME}"

if git rev-parse -q --verify "refs/tags/${TAG_NAME}" >/dev/null; then
  git checkout -- "${PKG_FILE}" 2>/dev/null || true
  die "tag ${TAG_NAME} already exists"
fi

# ── 5) tag (never commit, never push) ──────────────────────────────────────
git tag -a "${TAG_NAME}" -m "${TAG_MSG}"

echo ""
echo "✅ package.json → ${NEW_VERSION}; annotated tag ${TAG_NAME} created."
echo "   (Nothing was committed or pushed — this script never pushes.)"
echo ""
echo "Next steps:"
echo "  git add package.json && git commit -m \"chore(release): ${TAG_NAME}\""
echo "  git tag -f ${TAG_NAME}                 # re-point at the commit that carries the bump"
echo "  git push && git push --tags --force    # --force only because the tag moved"
