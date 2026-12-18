# Changelog

All notable changes to CoBot are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.3.3] - 2026-12-18

### Changed

- Mini App **任务** execution trace is now a readable stream instead of raw JSON lines: only the assistant's reply text is shown (as Markdown), and everything in between — tool calls, thinking — is folded into one collapsed group per stretch with a one-line summary (`中间过程 · 12 步（工具 10 次，思考 2 次）`); the group after the last reply is open by default, so a running task still shows what it is doing. `status`, `init` and `todos` events and the content of tool results are no longer displayed.
- Mini App **项目** tab: the new-project card is first; each project in the list is a collapsible line (path and 「切换到此项目」 appear when open, the current project is open by default and the open state survives a refresh); 「按路径绑定」 is now a dropdown of the known project directories instead of a free-text path.

## [0.3.2] - 2026-12-17

### Changed

- Mini App「会话摘要」: a turn's reply is no longer cut at 1500 characters (the limit is now 50 000, `truncated` stays as the last resort), and the reply and the `text` events of a trace are shown as Markdown (headings, emphasis, lists, code blocks, tables, quotes, links) by a small renderer written into the console page — no library, the text is HTML-escaped before anything else, and only `http(s)` links become links. A long prompt in the summary is shown in full when its title is tapped.

## [0.3.1] - 2026-12-17

### Added

- Docs gate: "code changed since the last release tag → CHANGELOG `[Unreleased]` has entries". `npm run docs:check` now fails when `src/`, `scripts/` or `package.json` changed since the previous `v*` tag and the `[Unreleased]` section has no entries.

## [0.3.0] - 2026-12-17

### Added

- **Session summary in the Mini App**: every row of both session lists (引擎会话 / 对话记录) gets a summary button that opens the last 8 turns of that session — the user's prompt and the agent's **text reply only** (tool calls, tool results and thinking are dropped; replies are capped at 1500 chars with a `truncated` flag). New endpoint `GET /miniapp/api/summary?sessionId=&limit=`.
- **Session summaries read the engines' local transcripts**: `src/claude/transcript.ts` reads `~/.claude/projects/*/<sessionId>.jsonl` and `src/dsh/transcript.ts` reads `$DSH_HOME/sessions/<cwd>/<sessionId>/session.vN.jsonl(.zstd)`, so conversations started in a local Claude Code / dsh CLI show up in the console too — and Bot-started sessions show up there, since both write the same transcript. Synthetic user messages (context-continuation summaries, `<local-command-caveat>`, skill preambles, pasted-image placeholders; dsh's `runtime-context` / `time-context` / `skill-catalog` / `tool-jobs` …) never start a turn. `/miniapp/api/summary` picks the reader from the chat's bound engine and falls back to the audit log (`source: "transcript" | "audit"`).
- **Telegram Mini App console (P1, second batch)**: read history, see usage and manage scheduled jobs from the console. The **会话** tab gains a **对话记录** segment — every past conversation of the chat, and a per-session timeline of turns (status, engine / model, duration, cost, tokens, context) with each turn's execution trace. The **总览** tab gets a **用量与成本** card (today / 7 days / 30 days; tasks, success rate, cost, tokens, a daily bar chart, engine / model / tool breakdowns — the figures cover the whole bot, not only this chat). The **任务** tab gets a **定时任务** section to add, enable / disable and delete cron jobs for the bound project. New endpoints: `GET /miniapp/api/conversations`, `GET /miniapp/api/conversation`, `GET /miniapp/api/usage`, `GET|POST /miniapp/api/cron`, `POST /miniapp/api/cron/toggle`, `POST /miniapp/api/cron/delete`.
- **Telegram Mini App console (P1)**: a new **交互** tab in the mobile console. Send a prompt to the bound project (it goes through the same queue and concurrency gate as a typed message, and reports *started* or *queued*), approve or deny pending tool calls, and answer AskUserQuestion prompts — including a freeform reply. The overview flags pending approvals and questions. New endpoints: `POST /miniapp/api/prompt`, `GET /miniapp/api/approvals`, `POST /miniapp/api/approvals/resolve`, `GET /miniapp/api/dialogs`, `POST /miniapp/api/dialogs/answer`; `/miniapp/api/state` reports `pendingApprovals` and `pendingDialogs`.
- **Telegram Mini App console (P0)**: a mobile console opened from a **控制台** menu button or the new `/app` command, served at `/app` on the admin port. It shows the current project / engine / model / session, running tasks with a live trace, the queue with wait reasons, recent tasks with their trace, and switches project, engine, model and session.
- `/miniapp/api/*`: the JSON API behind it. Every request is authenticated against the `X-Telegram-Init-Data` header (HMAC verified per bot token, `auth_date` limited to 24h, user must be in that bot's `allowedUsers`); all reads and writes are scoped to the caller's own `(botId, chatId)`.
- Config: `miniapp.enabled` / `miniapp.baseUrl` (env `COBOT_MINIAPP_URL` overrides both and enables the feature).

### Changed

- **Mini App console visual overhaul**: every emoji icon is now an inline SVG symbol (25-symbol sprite, `currentColor` strokes, no external assets beyond `telegram-web-app.js`), with a type scale, `tabular-nums` for all figures, per-tab page titles, unified status badges (完成 / 出错 / 已中止 / 运行中), skeleton loading, consistent empty states and a sticky tab bar with `env(safe-area-inset-bottom)`. Behaviour, ids and endpoints are unchanged.
- The admin dashboard (`/`) and `/admin/api/*` now accept loopback connections only; other origins get `403`. `/app` and `/miniapp/*` stay publicly reachable so they can be put behind a tunnel.
- Rate limiting trusts `CF-Connecting-IP` / `X-Forwarded-For` only when the direct peer is loopback, so a public client can no longer forge its IP to evade the per-IP limits.

## [0.2.0] - 2026-12-05

### Added

- **`/version` command**: replies `CoBot vX.Y.Z · Node vNN · started <uptime> ago`
  (uptime from the process clock, no file read). The startup `CoBot bot started`
  log line now carries `version`.
- **Single-source version**: `src/version.ts` reads `package.json` (walking up
  from the module location, so both `tsx src/…` and a compiled `dist/` build
  resolve the same file) and never throws — an unresolvable path yields
  `"unknown"`.
- **Documentation consistency gate**: `src/docs/consistency.test.ts` (also runnable
  alone via `npm run docs:check`) fails when a `BOT_COMMANDS` entry is missing
  from `README.md` or `docs/commands.md`, when `CHANGELOG.md` has no section for
  the current `package.json` version, or when a top-level
  `config.example.yaml` key is undocumented in `README.md`.
- **CI workflow**: `.github/workflows/ci.yml` runs install → native rebuild →
  typecheck → tests on every push/PR to `main`.
- **Release helper**: `scripts/release.sh` (`npm run release -- patch|minor|major`)
  bumps `package.json`, refuses to tag unless the matching CHANGELOG section
  exists, and never commits or pushes.

- **Multi-bot**: one CoBot process can serve several Telegram bots. Each
  `telegram.bots[]` entry carries its own `id`, `token`, `allowedUsers`,
  `defaultProject`, `engine`, `model` and optional `maxParallelTasks`. Every
  chat-scoped row (`bindings`, `running_tasks`, `queued_tasks`, `cron_jobs`,
  `audit_logs`) gains a `bot_id`; `bindings` is keyed by `(bot_id, chat_id)`.
  Pre-existing rows migrate to `bot_id = 'default'`. Two entries may not share
  a token — startup refuses it and reports only a `sha256` fingerprint.
- **Global concurrency gate**: `concurrency.maxParallelTasks` (default `3`,
  env `COBOT_MAX_PARALLEL_TASKS`) caps tasks running at once process-wide, with
  an optional per-bot override. `concurrency.projectLock: serialize` (default)
  allows one task per project directory. Tasks over a limit **queue instead of
  being rejected**, and the wait reason (`project_busy` / `at_capacity`) is
  persisted and shown by `/queue` and `/tasks`.
- **Per-bot admin dimension**: `GET /admin/api/bots` returns non-secret bot
  metadata plus live active/queued counts. Read endpoints accept `?bot=<id>`
  (unknown id → HTTP 400; `all`/empty → no filter, rows carry `botId`). The
  dashboard gains a BOT dropdown, a Bot column in the task/audit/cron tables,
  and a per-bot summary table in "all bots" mode.
- **DeepSeek Harness (`dsh`) engine**: a fourth engine, driven through the
  `dsh --profile acp` JSON-RPC stdio runtime. `/engine dsh` switches a chat;
  sessions are isolated per project, `/stop` maps to `session/cancel`. The
  runtime is a single resident child shared by all chats.
- **`dsh` model discovery**: `/models` prefers the local `dsh --profile web`
  service catalog (recovering the endpoint and its rotating launch token from
  the service's pm2 log), falls back to the ACP-advertised catalog, then to the
  curated `dsh.models` config list.
- **Engine/model at the top of the Telegram menu**: `/engine` and `/models` are
  registered second and third in `setMyCommands` (right after `/start`).
- **`Engine` / `Models` reply-keyboard buttons**, so switching engine or model
  needs no slash command.
- **OpenCode engine** and the multi-engine driver dispatch (`/engine`,
  `/models` with live CLI model discovery, per-chat model picker).
- **Antigravity CLI (`agy`) engine** with its own session listing and model
  list.
- **Engine/model usage breakdown** in the admin dashboard.
- **Aqua-session launchd supervision**: the bot runs as a GUI-session
  LaunchAgent so macOS releases login-keychain secrets to it (gh/git pushes
  work). `cobot status` reports the session it landed in.
- **Crash supervision on by default**: the generated plist uses
  `KeepAlive` = `SuccessfulExit=false` with `ThrottleInterval 10` — restart on
  a non-zero exit or signal, honour a clean exit 0. `COBOT_KEEPALIVE=0` opts
  out.
- **Live task-tracker panel** for the current todo list, auto-updating while a
  task runs.
- **`cobot update`** pulls the latest source, refreshes dependencies and
  restarts the service.
- **Interrupted-task notice**: a task left `running` when the process died is
  reported to its chat on the next start and finalized as aborted in the
  dashboard.

### Changed

- `dsh` `/models` only offers models the local ACP runtime can actually run.
  The web catalog can advertise Web/Desktop-only routes; they are filtered out
  of the pick list, and a model rejected at run time falls back to a runnable
  default instead of failing the task.
- A rejected `dsh` session resume (e.g. a session pinned to another cwd) now
  starts a fresh session instead of failing the turn.
- AGy text streams and events sanitize internal system messages and task logs
  out of user-visible output.

### Fixed

- **Single launch chain** (409 Conflict): `cobot.sh __run` now `exec`s the bot
  so launchd's PID is the chain root. A single-instance guard detects a rival
  chain, warns, and exits `0` (standing down) instead of starting a second
  poller on the same token.
- **`ended_at` on swept tasks**: tasks marked `aborted` at startup (or by
  `cobot stop`) are stamped with an end time, so they no longer read as
  "still running" in the admin UI or skew duration/overlap queries.
- **Rich Message edit failures** are retried as a fresh `sendRichMessage`
  instead of dropping the reply, and `reply_markup` is no longer nested inside
  rich payloads (which Telegram silently rejects).
- **Duplicate summary text** in execution traces was removed by filtering
  intermediate fragments and dropping the arbitrary truncation logic.
- **Task tracker panel** now keeps its elapsed-time header ticking between todo
  events via an unref'd heartbeat, and task tools (`TaskCreate`, `TaskUpdate`,
  `TaskList`, `TaskGet`) are in the default approval skip list.
- The admin server falls back to the next free port when its configured port is
  in use, instead of crashing the bot.
- The Claude driver includes `updatedInput` in auto-approve `canUseTool`
  responses, satisfying the SDK's validation schema.
- `canUseTool` permission modes are restricted to the two values usable
  headlessly (`acceptEdits`, `bypassPermissions`); the others silently deny
  writes without a TTY.

## [0.1.0] - 2026-09-02

Initial documented release.

### Added

- Telegram ↔ local Claude Code sessions via the Claude Agent SDK, with
  streaming Markdown replies (Rich Message edits with HTML/plain fallback).
- Per-chat project binding, session list/resume/switch, and a per-chat FIFO
  task queue with `/stop` and `/drop`.
- Cron-scheduled prompts (`/cron`).
- Multimodal input: photos, PDFs, and text/code/log documents.
- Guardrails: user allowlist, path whitelist, per-task turn cap, daily
  cost/token caps, audit log, and interactive tool approval.
- Built-in Web admin console (tasks, costs, tool usage, logs, config).
- Skill browser (`/skills`) and in-chat project creation.