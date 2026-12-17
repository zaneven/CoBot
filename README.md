<p align="center">
  <b>English</b> &nbsp;|&nbsp; <a href="./README.zh-CN.md">中文</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/zaneven/CoBot/main/docs/assets/logo.svg">
    <img alt="CoBot" width="120" src="https://raw.githubusercontent.com/zaneven/CoBot/main/docs/assets/logo.svg">
  </picture>
</p>

<h1 align="center">CoBot</h1>

<p align="center">
  Drive your local <strong>Claude Code</strong> from Telegram.<br/>
  A self-hosted TypeScript bot that bridges Telegram chats to locally-active coding agents — Claude Code, OpenCode, Antigravity CLI or DeepSeek Harness — with streaming replies, scheduled tasks, multimodal input, parallel multi-bot execution, and a built-in admin console.
</p>

<p align="center">
  <a href="https://zaneven.github.io/CoBot/">Landing page</a>&nbsp;&nbsp;·&nbsp;&nbsp;
  <a href="./docs/">Docs</a>&nbsp;&nbsp;·&nbsp;&nbsp;
  <a href="#license">License</a>
</p>

<p align="center">
  <img alt="License" src="https://img.shields.io/badge/license-MIT-E8A33D?style=flat-square">
  <img alt="Node" src="https://img.shields.io/badge/node-%3E%3D20-5FD38A?style=flat-square">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white">
  <img alt="Claude Agent SDK" src="https://img.shields.io/badge/Claude%20Agent%20SDK-D97757?style=flat-square">
  <img alt="Telegram" src="https://img.shields.io/badge/Telegram-grammY-26A5E4?style=flat-square&logo=telegram&logoColor=white">
  <img alt="Tests" title="at the time of writing" src="https://img.shields.io/badge/tests-472%20passing-5FD38A?style=flat-square">
</p>

---

## ✨ Why CoBot

Claude Code is a powerful agentic coding tool — but it lives in your terminal. **CoBot puts it in your pocket:** from any phone, send a message to Telegram and Claude Code starts (or resumes) a session in your project directory, streaming its work back to the chat. It is fully self-hosted, your code never leaves your machine, and it ships with the guardrails an autonomous code-executing agent needs.

**Highlights**

- 📱 **Talk to Claude Code from Telegram** — any device, anywhere
- 🌊 **Streaming Markdown** replies (tables, code blocks, LaTeX) via progressive Rich Message edits
- 🗂️ **Multi-project sessions** — switch projects and resume sessions right from chat
- 🤖 **Multi-bot** — one process serves several Telegram bots, each with its own bindings, engine, model and parallelism cap
- ⚡ **Bounded parallelism** — a process-wide cap plus one-task-per-project serialization; extra work queues instead of failing
- 🔌 **Four engines** — Claude Code, OpenCode, Antigravity CLI (`agy`) and DeepSeek Harness (`dsh`)
- ⏰ **Cron-scheduled prompts** — "every morning, run the test suite and report back"
- 🖼️ **Multimodal input** — send photos, PDFs, log files alongside your prompt
- 🛡️ **Guardrails** — per-task turn cap, daily cost/token quotas, audit log, interactive tool approval
- 🖥️ **Built-in Web Admin console** — live tasks, costs, tool usage, logs, config, per-bot breakdown
- 🔒 **Self-hosted** — your code stays on your machine; a user allowlist gates access

---

## 📋 Table of contents

- [Quick start](#quick-start)
- [How it works](#how-it-works)
- [Features](#features)
- [Commands](#commands)
- [Configuration](#configuration)
- [Safety & guardrails](#safety--guardrails)
- [Web admin console](#web-admin-console)
- [Development](#development)
- [Operations & troubleshooting](#operations--troubleshooting)
- [FAQ](#faq)
- [Uninstall](#uninstall)
- [Roadmap](#roadmap)
- [Contributing](#contributing)
- [License](#license)

---

## Quick start

### Prerequisites

| Need | How to get it |
| :--- | :--- |
| **Node.js ≥ 20** | <https://nodejs.org> |
| **Claude Code** installed & authenticated locally | `claude` CLI must run on this machine — CoBot drives it via the Agent SDK |
| **Telegram bot token** | create a bot with [@BotFather](https://t.me/BotFather) |
| **Your Telegram user ID** | [@userinfobot](https://t.me/userinfobot) prints it |

> ℹ️ CoBot talks to the machine's **local** Claude Code. It does not call the Anthropic API directly — Claude Code must be installed and logged in on the host.

### 1 · Install

```bash
git clone https://github.com/zaneven/CoBot.git
cd CoBot
./scripts/cobot.sh install
# copies config templates · installs deps · interactive setup · links the global `cobot` CLI · starts the bot
```

Install drops into an interactive setup — **fill in just three fields** to run, everything else stays at its default:

| Field | What it is | Where to get it |
|-------|------------|-----------------|
| **Telegram bot token** | the bot's token (required) | create a bot with [@BotFather](https://t.me/BotFather) |
| **Your Telegram user ID** | who may control the bot (required; comma-separated for several) | query [@userinfobot](https://t.me/userinfobot) |
| **Dev root directory** | whose subdirectories `/bind` can attach (defaults to this dir's parent — your projects folder) | press Enter to accept the default |

When done, `.env` and `config.yaml` are written, the admin panel URL + key are printed, and the bot is started automatically. To start it again later:

```bash
cobot start
```

> 💡 Re-run `npx tsx scripts/setup.ts` any time to change just those three; every other option lives in [Configuration](#configuration).

<details>
<summary>Manual alternative (skip the prompts)</summary>

```bash
cp .env.example .env
cp config.example.yaml config.yaml
npm install
npm rebuild better-sqlite3   # only if your Node version changed
```

Then fill in `config.yaml` (the bot token & allowed users live here, not `.env` — `setup` writes them here):

```yaml
telegram:
  botToken: "123456789:ABCdefGhi..."   # from @BotFather (ignored if `bots` is set)
  allowedUsers: [100123456]            # your Telegram user ID (comma-separated)

devRoots:
  - /Users/YOU/Develop          # immediate subdirectories become switchable projects

admin:
  enabled: true                # built-in Web Admin console
  port: 8085
  apiKey: "choose-a-secret"    # bearer token for the admin API
```
</details>

### 2 · Configure

The interactive install already fills in the three fields needed to start. To tune the model, quotas, approval mode, proxy and more, edit `.env` and `config.yaml` directly (env vars win) or use the built-in Web admin console — see [Configuration](#configuration) for the full reference.

### 3 · Run

```bash
cobot start     # background service, auto-detects proxy
cobot status    # process, proxy, recent logs
```

Foreground/dev mode: `npm run dev` (auto-reload on save).

### 4 · Send your first message

1. Open Telegram, message your bot.
2. `/projects` → tap a project.
3. Just send text — Claude Code answers, **streaming** into the chat.

> 🖼️ **Screenshot wanted:** a screenshot/GIF of a streamed reply here sells the project. Drop it at `docs/assets/demo.png` and replace this note.

> 🤖 Running several bots? Add a `telegram.bots` list — see [Multiple bots](#multiple-bots).

---

## How it works

```
                      Telegram (long-poll)
                              │
                              ▼
                 ┌────────────────────────┐
                 │   grammY bots (1…N)     │
                 │   auth gate (allowlist) │
                 └────────────┬───────────┘
                  /commands   │   plain text / photo / doc
                              ▼
                 ┌────────────────────────┐        one Registry per bot
                 │   SQLite store         │◀────── (FIFO queue,
                 │   bindings · tasks ·   │        active-run tracking)
                 │   cron · audit_logs    │
                 └────────────┬───────────┘
                              │ runTurn
                              ▼
                 ┌────────────────────────┐
                 │  concurrency gate      │  global cap + per-project lock
                 │  (decideStart)         │
                 └────────────┬───────────┘
                              ▼
                 ┌────────────────────────┐
                 │  engine driver         │── streaming events ──▶ chat
                 │  (claude/opencode/     │
                 │   agy/dsh)             │
                 └────────────┬───────────┘
                              ▼
                   local agent session
              (started or resumed in the bound dir)

   node-cron ──▶ scheduled prompts dispatched to the same pipeline
```

Each Telegram chat binds to **one whitelisted project directory**. Every prompt starts (or resumes) a session there, and the assistant's output streams back to the chat. A per-chat FIFO queue keeps tasks serial — `/stop` interrupts the running task, `/drop` clears the queue. On top of that, a **process-wide concurrency gate** caps how many tasks run at once and keeps one task per project; work beyond a limit waits in the queue rather than being rejected (see [Concurrency](#concurrency)).

---

## Features

| | Feature | What it means |
| :--: | :--- | :--- |
| 🌊 | **Streaming replies** | Claude's output streams in via progressive Rich Message edits with full Markdown (tables, code, LaTeX), with HTML→plain fallback. |
| 🗂️ | **Session management** | List, resume, and switch between agent sessions across all your projects. |
| 📋 | **Task queue** | FIFO per-chat queue. `/stop` interrupts the running task, `/drop` clears waiting ones. |
| 🤖 | **Multi-bot** | One process serves N Telegram bots. Each has its own token, allowlist, default project/engine/model and optional parallelism cap; bindings, queue, cron and audit rows are scoped by `(bot, chat)` so the same chat id in two bots never collides. |
| ⚡ | **Concurrency gate** | Process-wide `maxParallelTasks` cap, one task per project at a time, per-bot overrides. Excess work queues (never rejected) and `/queue` / `/tasks` show why it is waiting. |
| 🔌 | **Multi-engine** | Claude Code (Agent SDK), OpenCode, Antigravity CLI (`agy`) and DeepSeek Harness (`dsh`, via its ACP runtime). Pick per chat with `/engine`; sessions, models and audit rows follow the engine. |
| ⏰ | **Scheduled tasks** | Cron-style prompts (`/cron`) dispatched to Claude Code — list/enable/disable/manage. |
| 🖼️ | **Multimodal input** | Send photos, PDFs, or text/code/log files alongside your prompt. |
| 🧩 | **Skill browser** | `/skills` lists available Skills; tap to fill the input bar. |
| ➕ | **Project creation** | Tap `➕ 新建项目` in `/projects` to scaffold a new dir with `git init`. |
| 📊 | **Context usage** | `/context` shows the last turn's context-window % with a visual bar. |
| ⌨️ | **Typing indicator** | Telegram "typing…" while the bot works. |
| 🛡️ | **Guardrails** | Turn cap, daily cost/token caps, audit log, interactive tool approval. |
| 🖥️ | **Web admin console** | Live tasks, costs, tool usage, logs, config editing, and a per-bot dimension (BOT filter, per-bot columns and summary). |
| 🔁 | **Supervised service** | Runs as a launchd agent in the macOS Aqua session, one process chain per instance, with crash restart on by default. |

---

## Commands

| Command | Description |
| :--- | :--- |
| `/start` | Welcome + command list |
| `/app` | Open the Mini App console (needs `miniapp.baseUrl`) |
| `/engine [claude\|opencode\|agy\|dsh\|default]` | Switch the chat's engine (button picker; `default` follows `backend`) |
| `/models [<id>\|off]` | Pick the model — button picker, per chat & engine (live-discovered from the CLI + config list) |
| `/projects` | List projects (tap to switch); `➕ 新建项目` at bottom |
| `/project <name>` | Switch active project by name |
| `/bind <path>` | Bind to an explicit whitelisted path |
| `/unbind` | Unbind this chat from its project |
| `/new` | Start a fresh Claude Code session |
| `/auto [off]` | Persistent auto-session mode |
| `/sessions [all]` | List sessions (tap to switch) |
| `/switch <id>` | Switch active session by ID |
| `/stop` | Interrupt the running task |
| `/tasks` | Active + recent tasks (plus waiting prompts and their wait reason) |
| `/queue` | Show the running task + queued prompts, each with why it is waiting (`project_busy` / `at_capacity`) |
| `/drop` | Clear queued prompts |
| `/cron <schedule> \| <prompt>` | Schedule a task |
| `/cron list \| rm <id> \| enable <id> \| disable <id>` | Manage cron jobs |
| `/context` | Last turn's context-window usage (%) |
| `/skills` | Browse available Skills (tap to use) |
| `/approve auto\|interactive\|list\|clear <tool\|all>` | Tool-call approval mode |
| `/bot <start\|stop\|restart\|status\|install>` | Control the bot process (`--watch` for hot-reload) |
| `/restart` | Restart the bot, keeping the current launch mode |
| `/version` | Show the running version (`CoBot vX.Y.Z · Node vNN · started … ago`) |
| `/help` | Show this list |

The first three entries — `/start`, `/engine`, `/models` — are the top of the Telegram command menu (registered via `setMyCommands` in that order), so engine and model switching is always one tap away.

**Keyboard buttons:** `Projects` `Sessions` `New` — `Engine` `Models` `Stop` — `Queue` `Tasks`. Button labels map to the matching commands (Chinese labels such as `引擎` / `模型` work too).

**Plain text**, **photo**, or **document** → sent straight to the active engine (streaming).

---

## Configuration

CoBot reads **two layers**: environment variables (`.env`) for secrets/runtime, and `config.yaml` for structure/quotas. Env vars override the YAML where they overlap.

<details>
<summary><b>.env</b> — environment variables</summary>

```bash
# ---- Claude Code ----
CLAUDE_MODEL=                 # default model for spawned sessions (optional)
CLAUDE_PERMISSION_MODE=acceptEdits   # acceptEdits | bypassPermissions | default | plan
CLAUDE_TASK_TIMEOUT_MS=1800000        # per-task wall-clock cap (30m). 0 = off
CLAUDE_ALLOWED_TOOLS=                 # e.g. "Bash(git *),Edit,Read"
CLAUDE_ALLOW_DANGEROUS_SKIP_PERMISSIONS=false   # DANGEROUS
CLAUDE_MAX_TURNS=                     # cap agentic turns per task (default 50)

# ---- CoBot ----
# Telegram bot token & allowed users live in config.yaml (telegram.botToken /
# telegram.allowedUsers) — that's where `setup` writes them. These env vars
# still override the YAML if set, but setup no longer touches .env for them.
COBOT_DB_PATH=./data/cobot.db
COBOT_PROXY=http://127.0.0.1:10808    # outbound proxy to reach Telegram (optional)
COBOT_MAX_PARALLEL_TASKS=3            # process-wide parallel-task cap (default 3)
COBOT_PROJECT_LOCK=serialize          # serialize | worktree (not implemented yet)
LOG_LEVEL=info                          # trace | debug | info | warn | error

# ---- Hermes (optional backend, v1.5) ----
# HERMES_API_URL=http://127.0.0.1:8642
# HERMES_API_KEY=
```
</details>

<details>
<summary><b>config.yaml</b> — structure & quotas</summary>

```yaml
devRoots:                       # dirs whose immediate subdirectories are projects
  - /Users/YOU/Develop
projects:                       # extra whitelisted paths outside devRoots
  # - /Users/YOU/.hermes

telegram:
  botToken: ""                  # from @BotFather (env overrides) — ignored when `bots` is set
  allowedUsers: [12345678]
  maxEditChars: 3500           # chars before appending a new chunk message
  pollTimeout: 30              # long-poll timeout (s)
  flushMs: 900                 # ms between streamed edits

  # Multi-bot mode (optional). Each entry is one bot inside this process.
  # Leave this block out for the single-bot behaviour above.
  # bots:
  #   - id: main
  #     token: "123456789:ABCdefGhi..."
  #     allowedUsers: [12345678]
  #   - id: dsh
  #     token: "987654321:ZYXwvuts..."
  #     allowedUsers: [12345678]
  #     defaultProject: /Users/YOU/Develop/CoBot
  #     engine: dsh
  #     model: od/deepseek-v4.1-flash
  #     maxParallelTasks: 2

concurrency:                   # global task gate
  maxParallelTasks: 3          # process-wide cap; excess tasks queue
  projectLock: serialize       # serialize (default) | worktree — worktree is NOT implemented yet

approval:                      # interactive tool-call approval
  mode: auto                   # auto | interactive
  timeoutMs: 300000
  timeoutAction: allow         # allow | deny (when user doesn't respond)
  skipTools: [Read, LS, Glob, Grep, TodoWrite]   # never prompt (read-only)

defaults:
  maxTurns: 50                 # 0 = unlimited
  dailyCostCapUsd: 5.0         # per-chat daily ceiling (omit = none)
  dailyTokenCap: 200000        # per-chat daily token ceiling

admin:
  enabled: true
  host: "127.0.0.1"
  port: 8085
  apiKey: ""                   # bearer token for Admin API
```
</details>

#### Multiple bots

Configure `telegram.bots` to run several Telegram bots in one CoBot process. Each entry accepts:

| Field | Meaning |
| :--- | :--- |
| `id` | Stable bot id used in logs, the admin console and every `(bot, chat)` key. Defaults to `bot1`, `bot2`, … by position. |
| `token` | That bot's @BotFather token. **Two entries may not share a token** — startup refuses it (Telegram would 409 the two pollers against each other) and prints only a `sha256` fingerprint, never the token. |
| `allowedUsers` | Users allowed to drive this bot. Defaults to the top-level `telegram.allowedUsers`. An empty list makes the bot **ignore everyone**. |
| `defaultProject` | Project bound lazily on a new chat's first message. |
| `engine` / `model` | Default engine/model for new chats on this bot (per-chat `/engine` and `/models` still win). |
| `maxParallelTasks` | Per-bot cap; omitted = inherit `concurrency.maxParallelTasks`. |

**When `telegram.bots` is non-empty, the top-level `telegram.botToken` is ignored** — configure every token inside `bots`. With `bots` absent or empty, CoBot falls back to the single-bot layout and `telegram.botToken` is used as before; legacy rows are stored under the bot id `default`.

Rows that were created before multi-bot (`bindings`, `running_tasks`, `queued_tasks`, `cron_jobs`, `audit_logs`) are migrated with `bot_id = 'default'`, and `bindings` is keyed by `(bot_id, chat_id)` — the same numeric chat id in two bots is two separate chats.

#### Concurrency

`concurrency` controls how many tasks may run at once across the whole process:

- `maxParallelTasks` (default `3`, env `COBOT_MAX_PARALLEL_TASKS`) — process-wide cap. Tasks over the cap, or over a bot's own `maxParallelTasks`, **queue instead of being rejected**.
- `projectLock: serialize` (default) — only one task per project directory at a time, across all chats and bots.
- `projectLock: worktree` — **not implemented yet.** Setting it logs a warning and runs as `serialize`.

Waiting tasks record a `wait_reason` (`project_busy` for a busy project, `at_capacity` for a full slot), surfaced by `/queue`, `/tasks` and the admin console.

---

## Safety & guardrails

CoBot is a headless agent with **local code-execution power**, so it ships guardrails to keep autonomous use **controllable and observable**.

- **User allowlist** — `telegram.allowedUsers` in `config.yaml` gates access (env `TELEGRAM_ALLOWED_USERS` overrides); unauthorized users are ignored.
- **Path whitelist** — `/bind` only accepts paths under `devRoots` / `projects` in `config.yaml`.
- **Per-task turn cap** — `DEFAULT_MAX_TURNS = 50` (override via `CLAUDE_MAX_TURNS` or `defaults.maxTurns`; `0` = unlimited).
- **Per-chat daily quota** — `dailyCostCapUsd` / `dailyTokenCap` reject new tasks once exceeded; resets at local midnight.
- **Audit log** — every task is recorded in the `audit_logs` table (chatId, prompt, tools, costUsd, duration, tokens, contextUsagePct, status) for cost accounting and forensics.
- **Interactive tool approval** — `/approve interactive` prompts before mutating tool calls; read-only tools in `skipTools` skip the prompt; tap ✅/❌/⭐ (always-allow). Mode + "always allow" rules persist in SQLite. Cron tasks always auto-approve. Default mode is `auto` (headless); set `COBOT_APPROVAL_TIMEOUT_ACTION=deny` to fail closed.
- **Wall-clock watchdog** — `CLAUDE_TASK_TIMEOUT_MS` aborts a hung task (e.g. one waiting on a prompt) so it can't block the chat.
- **Permission mode** — defaults to `acceptEdits` (headless auto-accept of file edits). `CLAUDE_ALLOW_DANGEROUS_SKIP_PERMISSIONS` is **off** by default.

---

## Web admin console

A built-in dashboard ships with CoBot (`admin.enabled: true`) at `http://127.0.0.1:8085`. Authenticate with the `admin.apiKey` bearer token. It gives you:

> The dashboard and `/admin/api/*` accept connections from this machine only (loopback); any other origin gets `403`.

### Telegram Mini App console (mobile)

The same server also hosts a mobile console you open from inside Telegram — a **控制台** menu button next to the composer, or the `/app` command. It shows the current project / engine / model / session, running tasks with their live trace, the queue, and lets you switch project, engine, model and session. The **交互** tab also lets you send a prompt to the bound project, approve or deny a pending tool call, and answer a question the agent is asking (picking options or typing a freeform reply). The **会话** tab also lists your past **conversations** with a per-session timeline of turns and their execution trace, the **总览** tab has a **usage & cost** card (tasks, success rate, cost, tokens and a daily chart for today / 7 / 30 days — counted over the whole bot), and the **任务** tab lets you add, enable / disable and delete **scheduled (cron) jobs** for the bound project. Every request is authenticated with Telegram's signed `initData`, so only users in `allowedUsers` can reach it and each user only ever sees their own chat.

To enable it, give CoBot a **public HTTPS** address that forwards `/app` and `/miniapp/*` to the admin port (for example through `cloudflared`), then set:

```yaml
miniapp:
  enabled: true
  baseUrl: https://cobot.example.com   # no trailing slash
```

`COBOT_MINIAPP_URL` overrides both keys and implies `enabled: true`. The Mini App shares the admin port, so `admin.enabled` must stay `true` (the `apiKey` is not used by it). Forward only `/app` and `/miniapp/*` — see [docs/commands.md](docs/commands.md) for `/app`.

- **Overview** — uptime, active tasks, total tasks & success rate, cumulative cost & tokens, 7-day trend, tool-usage breakdown, engine/model split
- **Tasks & audit** — full history with cost, duration, status, prompt replay, and a Bot column
- **Cron** — list / enable / disable / delete scheduled jobs
- **Bindings** — which chat is bound to which project
- **Config** — view/edit runtime config (raw YAML)
- **Live logs** — streaming teleprinter of bot output

### Per-bot dimension

When more than one bot is configured, the console is bot-aware:

- `GET /admin/api/bots` returns non-secret metadata per bot — `id`, `username`, `allowedUsers`, live `activeTasks` / `queuedTasks`, `maxParallelTasks`, `engine`, `defaultProject`. It never returns a token.
- The read endpoints (`/admin/api/stats`, `/tasks`, `/audit`, `/cron`, `/bindings`, `/analytics/daily`, `/analytics/tools`) accept a `?bot=<id>` filter. A missing, empty or `all` value means **no filter**: every row is returned and carries its `botId`. An id this process does not serve is rejected with **HTTP 400** (`Unknown bot id: …`).
- In the UI, a **BOT** dropdown at the top selects the scope (default `全部 bot` / all bots). Task, audit and cron tables grow a Bot column, and in "all bots" mode a per-bot summary table shows each bot's active/queued counts, total tasks, cost and tokens.

> Design language: a dark "dispatch console" — amber (working), mint (healthy), violet (flagged) — with Space Grotesk + IBM Plex Mono. See [`src/admin/web/index.html`](./src/admin/web/index.html).

---

## Development

```bash
npm test                # 472 tests (at the time of writing), Node built-in runner
npm run typecheck       # tsc --noEmit
npm run rebuild:native  # rebuild better-sqlite3 after a Node version change
npm run dev             # foreground, watch reload
```

> **CI note:** `better-sqlite3` is a native module. After `npm ci`, run `npm run rebuild:native` so the binary matches the CI Node version, or Store-backed tests fail with `ERR_DLOPEN_FAILED`.

### Project structure

```
src/
├── bot/        — grammY setup, commands, runs, streaming, media, approval
├── claude/     — Agent SDK driver + types + sessions (the ONLY SDK boundary)
├── opencode/   — OpenCode engine driver, models, sessions
├── agy/        — Antigravity CLI engine driver, models, sessions
├── dsh/        — DeepSeek Harness engine: ACP client, driver, model discovery, sessions
├── driver/     — engine dispatch (claude / opencode / agy / dsh) + shared listing
├── registry/   — per-chat active-run tracking, FIFO queue, concurrency gate
├── store/      — SQLite (better-sqlite3): bindings, tasks, cron, audit
├── scheduler/  — node-cron manager
├── admin/      — Web Admin HTTP server + static console
├── util/       — proxy, http, Telegram HTML formatting, logger
└── index.ts    — entry point (one Bot + Registry per configured bot)
```

### Architecture constraints (for contributors)

- **SDK isolation** — `src/claude/driver.ts` is the *only* place that imports `@anthropic-ai/claude-agent-sdk`. Bot/registry layers talk to it solely via the `DriverEvent` union in `src/claude/types.ts`. Other engines live behind `src/driver/index.ts` and must not leak their private types into `src/bot/`.
- **Non-blocking** — never `await` a long-running task inside a grammY update handler (it would block `/stop`). Use `void runOne(...)` / `submitInteractive`.
- **Streaming** — `TelegramStreamer` has two length controls: `maxEditChars` (new-message threshold, default 3500) and `TG_HARD_LIMIT = 32000` (Telegram's per-message cap). All sends are serialized to avoid edit rate-limits.

See [`AGENTS.md`](./AGENTS.md) for the full developer/agent guide, [`docs/multi_bot_design.md`](./docs/multi_bot_design.md) for the multi-bot/concurrency design, and [`docs/dsh_engine.md`](./docs/dsh_engine.md) for the dsh engine.

---

## Operations & troubleshooting

CoBot normally runs as a **launchd LaunchAgent** (`com.cobot.agent`) in the macOS **Aqua** (GUI) session. The Aqua session is required: macOS only releases login-keychain secrets to it, so a bot running in the Background session (SSH login, or a `Background` job) cannot read gh/git credentials and `git push` fails with `could not read Username for 'https://github.com'`. `cobot status` prints a `[Session]` line reporting which session the running instance landed in.

### One process chain

`cobot start` bootstraps the agent, whose program executes `scripts/cobot.sh __run`. `__run` ends with `exec npx tsx watch src/index.ts`, so **launchd's PID is the chain root** — there is no bash shim and no second `npm exec`. A single long-poll owner per token is what avoids Telegram's `409 Conflict`.

`__run` also carries a **single-instance guard**: if another CoBot chain is already alive, it logs a `WARN` naming the rival PIDs, waits briefly in case a `kickstart -k` is mid-teardown, then **exits 0** — standing down. The exit code 0 is deliberate: a running instance is the desired end state, and a non-zero exit would make launchd's crash supervision respawn it in a loop.

`cobot status` reports the number of live process chains explicitly (`[Chains]: N process chain(s) — root PID(s): …`). A count above 1 means two trees are polling the same token and will fight over the long-poll slot; run `cobot stop` then `cobot start`.

### Crash supervision

Crash restart is **on by default**: the generated plist sets `KeepAlive` = `SuccessfulExit=false` with `ThrottleInterval 10`. launchd restarts the job only on a non-zero exit or a signal — a clean exit 0 (including the guard standing down and a normal `cobot stop`) is respected. Set `COBOT_KEEPALIVE=0` to opt out (the plist then omits `KeepAlive`). `cobot status` shows whether the loaded plist has crash supervision on.

### Startup failures

If the bot does not come up, check `bot.log` first:

1. **`fatal startup error`** — the process died during bootstrap. The line above it names the failing step (config parse, token validation, duplicate token, store open, etc.).
2. **`bot failed to initialize` / `Telegram init timed out`** — the bot cannot reach `api.telegram.org`; check the proxy (`COBOT_PROXY`, or macOS auto-detection via `scutil --proxy`).
3. **`one or more bots have no token — refusing to start`** — a `telegram.bots[]` entry is missing its `token`.
4. **`duplicate telegram bot token (sha256:…)`** — two entries share a token; the fingerprint identifies the pair without printing the secret.

`cobot status` also shows the PID file, admin URL, proxy, launchd agent state, crash-supervision state and the last log lines.

### Sweeping interrupted tasks

On startup, `Store.sweepStaleRunning()` marks any row left `running` by a crashed process as `aborted` and stamps `ended_at`, so the admin UI and duration queries do not read them as still running. `cobot stop` performs the same sweep via `sqlite3` (only when `ended_at` is still NULL). The owning chat is notified that its task was interrupted.

---

## FAQ

<details>
<summary><b>The bot starts but never responds / "Telegram init timed out"</b></summary>

Your network can't reach `api.telegram.org`. Set `COBOT_PROXY` (or `HTTPS_PROXY`) in `.env`. On macOS, CoBot auto-detects the system proxy via `scutil --proxy`.
</details>

<details>
<summary><b>Tests fail with <code>ERR_DLOPEN_FAILED</code></b></summary>

The `better-sqlite3` native binary doesn't match your Node version. Run `npm run rebuild:native`.
</details>

<details>
<summary><b>409 Conflict on start</b></summary>

A previous bot instance is still polling. CoBot retries automatically; if it persists, `cobot stop` then `cobot start`.
</details>

<details>
<summary><b>How do I limit what Claude Code can do?</b></summary>

`CLAUDE_ALLOWED_TOOLS` restricts tools; `/approve interactive` prompts before mutating calls; `CLAUDE_MAX_TURNS` and the daily caps bound runaway spend. For the strictest posture, set `COBOT_APPROVAL_TIMEOUT_ACTION=deny`.
</details>

<details>
<summary><b>Does my code leave my machine?</b></summary>

No. CoBot drives your **local** Claude Code via the Agent SDK. Source files, prompts, and session state stay on the host. Only the chat traffic to Telegram traverses the network.
</details>

---

## Uninstall

```bash
cobot uninstall          # interactive confirm
cobot uninstall --yes    # skip the prompt (CI / scripts)
```

Removes the global `cobot` CLI, `node_modules`, `dist`, `data/`, logs, `config.yaml`, and `.env`. The source repo is kept — delete it with `rm -rf` if you want it gone too.

---

## Roadmap

- [ ] Docker image & docker-compose for one-command deploy
- [ ] Multi-user / team mode with per-user quotas
- [ ] Webhook transport alongside long-poll
- [ ] Plugin API for custom commands
- [ ] More providers (Cursor / local LLMs) behind the same driver boundary

> Have an idea? Open a [discussion](https://github.com/zaneven/CoBot/discussions) or an [issue](https://github.com/zaneven/CoBot/issues).

---

## Contributing

Contributions are welcome! Please read [`AGENTS.md`](./AGENTS.md) first — it documents the architecture constraints (SDK isolation, non-blocking handlers, streaming invariants) that every change must respect.

1. Fork & branch (`git checkout -b feat/my-feature`)
2. `npm test && npm run typecheck` before committing
3. Open a PR describing the change and linking any issue

By contributing, you agree that your contributions are licensed under the project's [MIT license](#license).

---

## License

[MIT](./LICENSE) © [zaneven](https://github.com/zaneven)

Claude Code and the Claude Agent SDK are products of Anthropic. CoBot is an independent, community project and is not affiliated with or endorsed by Anthropic.
