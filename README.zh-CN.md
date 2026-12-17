<p align="center">
  <a href="./README.md">English</a> &nbsp;|&nbsp; <b>中文</b>
</p>

<p align="center">
  <img alt="CoBot" width="120" src="https://raw.githubusercontent.com/zaneven/CoBot/main/docs/assets/logo.svg">
</p>

<h1 align="center">CoBot</h1>

<p align="center">
  在 Telegram 里驱动你本地的<strong>编程 agent</strong>。<br/>
  一个自托管的 TypeScript 机器人，把 Telegram 会话桥接到本机正在运行的编程 agent —— Claude Code、OpenCode、Antigravity CLI 或 DeepSeek Harness —— 提供流式回复、定时任务、多模态输入、多 bot 并行执行，以及一个内置管理控制台。
</p>

<p align="center">
  <a href="https://zaneven.github.io/CoBot/">落地页</a>&nbsp;&nbsp;·&nbsp;&nbsp;
  <a href="./docs/">文档</a>&nbsp;&nbsp;·&nbsp;&nbsp;
  <a href="#开源协议">开源协议</a>
</p>

<p align="center">
  <img alt="License" src="https://img.shields.io/badge/license-MIT-E8A33D?style=flat-square">
  <img alt="Node" src="https://img.shields.io/badge/node-%3E%3D20-5FD38A?style=flat-square">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white">
  <img alt="Claude Agent SDK" src="https://img.shields.io/badge/Claude%20Agent%20SDK-D97757?style=flat-square">
  <img alt="Telegram" src="https://img.shields.io/badge/Telegram-grammY-26A5E4?style=flat-square&logo=telegram&logoColor=white">
  <img alt="Tests" title="截至写作时" src="https://img.shields.io/badge/tests-472%20passing-5FD38A?style=flat-square">
</p>

---

## ✨ 为什么是 CoBot

Claude Code 是很强的 Agent 编程工具——但它活在你的终端里。**CoBot 把它装进你的口袋：** 从任何手机发一条 Telegram 消息，编程 agent 就在你指定的项目目录里启动（或恢复）会话，并把工作过程流式回传到聊天里。完全自托管，代码不离开你的机器，并自带一个拥有本地代码执行能力的 Agent 所必需的护栏。

**核心亮点**

- 📱 **在 Telegram 里和编程 agent 对话** —— 任何设备、任何地点
- 🌊 **流式 Markdown 回复**（表格、代码块、LaTeX），渐进式 Rich Message 编辑
- 🗂️ **多项目会话** —— 在聊天里切换项目、恢复会话
- 🤖 **多 bot** —— 一个进程服务多个 Telegram bot，各自的绑定、引擎、模型与并发上限
- ⚡ **有界并发** —— 进程级上限 + 同项目单任务串行；超出的任务排队而不是报错
- 🔌 **四个引擎** —— Claude Code、OpenCode、Antigravity CLI (`agy`)、DeepSeek Harness (`dsh`)
- ⏰ **定时任务** —— "每天早上跑一遍测试套件并报告"
- 🖼️ **多模态输入** —— 发图片、PDF、日志文件配合你的提示
- 🛡️ **护栏** —— 单任务轮次上限、每日成本/Token 配额、审计日志、交互式工具审批
- 🖥️ **内置 Web 管理控制台** —— 实时任务、成本、工具用量、日志、配置、按 bot 拆分的视图
- 🔒 **自托管** —— 代码留在你机器上，用户白名单管控访问

---

## 📋 目录

- [快速开始](#快速开始)
- [工作原理](#工作原理)
- [功能特性](#功能特性)
- [命令一览](#命令一览)
- [配置](#配置)
- [安全与护栏](#安全与护栏)
- [Web 管理控制台](#web-管理控制台)
- [开发](#开发)
- [运维与排错](#运维与排错)
- [常见问题](#常见问题)
- [卸载](#卸载)
- [路线图](#路线图)
- [参与贡献](#参与贡献)
- [开源协议](#开源协议)

---

## 快速开始

### 前置条件

| 需要 | 怎么拿 |
| :--- | :--- |
| **Node.js ≥ 20** | <https://nodejs.org> |
| **本地已安装并登录的 Claude Code** | 本机必须能跑 `claude` CLI——CoBot 通过 Agent SDK 驱动它 |
| **Telegram 机器人 Token** | 用 [@BotFather](https://t.me/BotFather) 创建机器人 |
| **你的 Telegram 用户 ID** | [@userinfobot](https://t.me/userinfobot) 会告诉你 |

> ℹ️ CoBot 驱动的是机器**本地**的编程 agent，它不直接调用 Anthropic API——所以宿主机上必须已安装并登录 Claude Code。切到其他引擎（OpenCode / `agy` / `dsh`）时，对应 CLI 也要在本机可用并已登录。

### 1 · 安装

```bash
git clone https://github.com/zaneven/CoBot.git
cd CoBot
./scripts/cobot.sh install
# 复制配置模板 · 安装依赖 · 交互式配置必要项 · 注册全局 `cobot` CLI · 启动服务
```

安装过程会进入交互式配置，**只需填写三项**即可跑起来，其余保持默认：

| 配置项 | 说明 | 获取方式 |
|--------|------|---------|
| **Telegram Bot Token** | 机器人令牌（必填） | [@BotFather](https://t.me/BotFather) 创建机器人 |
| **Telegram 用户 ID** | 谁能控制机器人（必填，逗号分隔多个） | [@userinfobot](https://t.me/userinfobot) 查询 |
| **开发根目录** | 其子目录可用 `/bind` 绑定（默认取本目录的上级，即项目根目录） | 回车采用默认 |

交互完成后自动写入 `.env` 与 `config.yaml`，打印管理面板地址与密钥，**并自动启动机器人**。之后也可手动启动：

```bash
cobot start
```

> 💡 随时运行 `npx tsx scripts/setup.ts` 可重新修改这三项；其余可调项见 [配置](#配置)。

<details>
<summary>手动安装（跳过交互）</summary>

```bash
cp .env.example .env
cp config.example.yaml config.yaml
npm install
npm rebuild better-sqlite3   # 仅当 Node 版本变更时需要
```

再手动填写 `config.yaml`（Bot Token 与用户 ID 写在这里，不写 `.env`——`setup` 即写入此处）：

```yaml
telegram:
  botToken: "123456789:ABCdefGhi..."   # 从 @BotFather 获取（配了 `bots` 则忽略此项）
  allowedUsers: [100123456]            # 你的 Telegram 用户 ID（逗号分隔）

devRoots:
  - /Users/YOU/Develop          # 其直接子目录即为可切换的项目

admin:
  enabled: true                # 内置 Web 管理控制台
  port: 8085
  apiKey: "选一个密钥"          # 管理 API 的 bearer token
```
</details>

### 2 · 配置

交互式安装已填好启动所需的三项。需要调整模型、配额、审批模式、代理等更多选项时，直接编辑 `.env` 与 `config.yaml`（环境变量优先），或用内置 Web 管理面板在线修改——完整说明见 [配置](#配置) 章节。

### 3 · 启动

```bash
cobot start     # 后台服务，自动探测代理
cobot status    # 进程、代理、最近日志
```

前台/开发模式：`npm run dev`（保存即热重载）。

### 4 · 发第一条消息

1. 打开 Telegram，给机器人发消息。
2. `/projects` → 点选一个项目。
3. 直接发文本——编程 agent 就会回复，并**流式**进聊天。

> 🖼️ **征集截图：** 一张流式回复的截图/GIF 在这里最能让项目打动人。放到 `docs/assets/demo.png` 替换这段说明即可。

> 🤖 要跑多个 bot？加上 `telegram.bots` 列表即可——见 [多 bot 模式](#多-bot-模式)。

---

## 工作原理

```
                      Telegram（长轮询）
                              │
                              ▼
                 ┌────────────────────────┐
                 │   grammY bots（1…N）    │
                 │   鉴权网关（白名单）    │
                 └────────────┬───────────┘
                  /commands   │   纯文本 / 图片 / 文档
                              ▼
                 ┌────────────────────────┐        每个 bot 一个 Registry
                 │   SQLite 存储          │◀──────（FIFO 队列 +
                 │   绑定·任务·          │        活跃任务追踪）
                 │   cron·审计日志        │
                 └────────────┬───────────┘
                              │ runTurn
                              ▼
                 ┌────────────────────────┐
                 │  并发闸门              │  全局上限 + 同项目锁
                 │  (decideStart)         │
                 └────────────┬───────────┘
                              ▼
                 ┌────────────────────────┐
                 │  引擎驱动              │── 流式事件 ──▶ 聊天
                 │  (claude/opencode/     │
                 │   agy/dsh)             │
                 └────────────┬───────────┘
                              ▼
                   本地 agent 会话
              （在绑定目录里启动或恢复）

   node-cron ──▶ 定时提示进入同一条管线分发
```

每个 Telegram 会话绑定到**一个白名单项目目录**。每条提示会在该目录启动（或恢复）一个 agent 会话，助手输出流式回传聊天。单 Chat FIFO 队列保证任务串行——`/stop` 中断当前任务，`/drop` 清空队列。在此之上还有一道**进程级并发闸门**：限制同时运行的任务数，并保证同一个项目同一时刻只有一个任务；超出限额的任务在队列里等待，而不是被拒绝（见 [并发](#并发)）。

---

## 功能特性

| | 特性 | 说明 |
| :--: | :--- | :--- |
| 🌊 | **流式回复** | 渐进式 Rich Message 编辑流式输出，完整 Markdown（表格、代码、LaTeX），HTML→纯文本降级。 |
| 🗂️ | **会话管理** | 跨项目列出、恢复、切换 agent 会话。 |
| 📋 | **任务队列** | 单 Chat FIFO。`/stop` 中断运行中任务，`/drop` 清空等待中的。 |
| 🤖 | **多 bot（multi-bot）** | 一个进程服务 N 个 Telegram bot。每个 bot 有自己的 token、白名单、默认项目/引擎/模型和可选的并发上限；绑定、队列、cron、审计都按 `(bot, chat)` 隔离，同一个 chat id 在两个 bot 里互不干扰。 |
| ⚡ | **并发闸门** | 进程级 `maxParallelTasks` 上限，同项目同时只跑一个任务，支持按 bot 单独覆盖。超出的任务排队（从不拒绝），`/queue`、`/tasks` 会说明它在等什么。 |
| 🔌 | **多引擎** | Claude Code（Agent SDK）、OpenCode、Antigravity CLI（`agy`）、DeepSeek Harness（`dsh`，走它的 ACP 运行时）。用 `/engine` 按 chat 切换；会话、模型、审计记录都跟随引擎。 |
| ⏰ | **定时任务** | cron 式提示（`/cron`）分发到编程 agent，可列出/启用/禁用/删除。 |
| 🖼️ | **多模态输入** | 发图片、PDF、文本/代码/日志文件配合提示。 |
| 🧩 | **技能浏览** | `/skills` 列出可用 Skills，点击填入输入栏。 |
| ➕ | **新建项目** | `/projects` 里点 `➕ 新建项目`，`git init` 脚手架新目录。 |
| 📊 | **上下文用量** | `/context` 显示上一轮上下文窗口占比（带可视化条）。 |
| ⌨️ | **输入指示器** | 工作时显示 Telegram"正在输入…"。 |
| 🛡️ | **护栏** | 轮次上限、每日成本/Token 上限、审计日志、交互式工具审批。 |
| 🖥️ | **Web 管理控制台** | 实时任务、成本、工具用量、日志、配置编辑，以及按 bot 维度的视图（BOT 筛选、Bot 列、按 bot 汇总）。 |
| 🔁 | **受监督的服务** | 以 macOS Aqua 会话里的 launchd agent 运行，每个实例一条进程链，崩溃自动重启默认开启。 |

---

## 命令一览

| 命令 | 说明 |
| :--- | :--- |
| `/start` | 欢迎语 + 命令列表 |
| `/app` | 打开控制台（Telegram Mini App，需配置 `miniapp.baseUrl`） |
| `/engine [claude\|opencode\|agy\|dsh\|default]` | 切换本 chat 的引擎（按钮选择；`default` 跟随 `backend`） |
| `/models [<id>\|off]` | 选择模型——按钮选择，按 chat + 引擎生效（实时从 CLI 发现 + 配置列表合并） |
| `/projects` | 列出项目（点击切换）；底部 `➕ 新建项目` |
| `/project <name>` | 按名切换活跃项目 |
| `/bind <path>` | 绑定到显式白名单路径 |
| `/unbind` | 解绑当前会话的项目 |
| `/new` | 开启全新会话 |
| `/auto [off]` | 持久自动会话模式 |
| `/sessions [all]` | 列出会话（点击切换） |
| `/switch <id>` | 按 ID 切换会话 |
| `/stop` | 中断运行中任务 |
| `/tasks` | 活跃 + 近期任务（含等待中的提示及等待原因） |
| `/queue` | 查看运行中任务与排队提示，各自标出在等什么（`project_busy` / `at_capacity`） |
| `/drop` | 清空排队提示 |
| `/cron <schedule> \| <prompt>` | 定时任务 |
| `/cron list \| rm <id> \| enable <id> \| disable <id>` | 管理定时任务 |
| `/context` | 上一轮上下文窗口用量（%） |
| `/skills` | 浏览可用 Skills（点击使用） |
| `/approve auto\|interactive\|list\|clear <tool\|all>` | 工具调用审批模式 |
| `/bot <start\|stop\|restart\|status\|install>` | 控制 bot 进程（`--watch` 热重载） |
| `/restart` | 重启 bot，保持当前启动模式 |
| `/help` | 显示此列表 |

命令菜单的前三项——`/start`、`/engine`、`/models`——就是 Telegram 命令面板（`setMyCommands` 按此顺序注册）的顶部，因此切引擎、切模型永远只差一次点击。

**键盘按钮：** `Projects` `Sessions` `New` — `Engine` `Models` `Stop` — `Queue` `Tasks`。按钮对应同名命令（中文标签如 `项目` / `引擎` / `模型` / `队列` / `任务` 也同样可用）。

**纯文本**、**图片** 或 **文档** → 直接送给当前引擎（流式）。

---

## 配置

CoBot 读取**两层**配置：环境变量（`.env`）管密钥/运行时，`config.yaml` 管结构/配额。重叠处环境变量优先。

<details>
<summary><b>.env</b> —— 环境变量</summary>

```bash
# ---- Claude Code ----
CLAUDE_MODEL=                 # 派生会话默认模型（可选）
CLAUDE_PERMISSION_MODE=acceptEdits   # acceptEdits | bypassPermissions | default | plan
CLAUDE_TASK_TIMEOUT_MS=1800000        # 单任务墙钟上限（30 分钟）。0 = 关闭
CLAUDE_ALLOWED_TOOLS=                 # 如 "Bash(git *),Edit,Read"
CLAUDE_ALLOW_DANGEROUS_SKIP_PERMISSIONS=false   # 危险开关，默认关
CLAUDE_MAX_TURNS=                     # 单任务轮次上限（默认 50）

# ---- CoBot ----
# Telegram Bot Token 与用户 ID 写在 config.yaml（telegram.botToken /
# telegram.allowedUsers）——`setup` 即写入此处。环境变量仍可覆盖 YAML，
# 但 setup 不再把它们写入 .env。
COBOT_DB_PATH=./data/cobot.db
COBOT_PROXY=http://127.0.0.1:10808    # 访问 Telegram 的出站代理（可选）
COBOT_MAX_PARALLEL_TASKS=3            # 进程级并行任务上限（默认 3）
COBOT_PROJECT_LOCK=serialize          # serialize | worktree（后者尚未实现）
LOG_LEVEL=info                          # trace | debug | info | warn | error

# ---- Hermes（可选后端 v1.5）----
# HERMES_API_URL=http://127.0.0.1:8642
# HERMES_API_KEY=
```
</details>

<details>
<summary><b>config.yaml</b> —— 结构与配额</summary>

```yaml
devRoots:                       # 其直接子目录即项目的目录
  - /Users/YOU/Develop
projects:                       # devRoots 之外额外白名单路径
  # - /Users/YOU/.hermes

telegram:
  botToken: ""                  # 从 @BotFather 获取（环境变量可覆盖）——配了 `bots` 则忽略
  allowedUsers: [12345678]
  maxEditChars: 3500           # 触发新消息追加的字符阈值
  pollTimeout: 30              # 长轮询超时（秒）
  flushMs: 900                 # 流式编辑间隔（毫秒）

  # 多 bot 模式（可选）。每个条目是本进程内的一个 bot。
  # 不写这块就是上面的单 bot 行为。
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

concurrency:                   # 全局任务闸门
  maxParallelTasks: 3          # 进程级上限；超出的任务排队
  projectLock: serialize       # serialize（默认）| worktree —— worktree 尚未实现

approval:                      # 交互式工具调用审批
  mode: auto                   # auto | interactive
  timeoutMs: 300000
  timeoutAction: allow         # allow | deny（用户未响应时）
  skipTools: [Read, LS, Glob, Grep, TodoWrite]   # 永不提示（只读）

defaults:
  maxTurns: 50                 # 0 = 无限
  dailyCostCapUsd: 5.0         # 单 Chat 每日成本上限（省略 = 不限）
  dailyTokenCap: 200000        # 单 Chat 每日 Token 上限

admin:
  enabled: true
  host: "127.0.0.1"
  port: 8085
  apiKey: ""                   # 管理 API bearer token
```
</details>

### 多 bot 模式

配置 `telegram.bots` 即可在一个 CoBot 进程里跑多个 Telegram bot。每个条目接受这些字段：

| 字段 | 含义 |
| :--- | :--- |
| `id` | 稳定的 bot 标识，用于日志、管理台以及所有 `(bot, chat)` 键。缺省时按位置命名为 `bot1`、`bot2`…… |
| `token` | 该 bot 的 @BotFather token。**两个条目不能共用同一个 token**——启动时直接拒绝（否则两个轮询器会互相 409），并且日志里只打印 `sha256` 指纹，绝不打印 token 原文。 |
| `allowedUsers` | 允许驱动该 bot 的用户。缺省继承顶层 `telegram.allowedUsers`。空列表意味着这个 bot **对所有人都不理睬**。 |
| `defaultProject` | 新 chat 发第一条消息时惰性绑定的项目。 |
| `engine` / `model` | 该 bot 上新 chat 的默认引擎/模型（按 chat 的 `/engine`、`/models` 仍然优先）。 |
| `maxParallelTasks` | 该 bot 自己的并发上限；省略即继承 `concurrency.maxParallelTasks`。 |

**当 `telegram.bots` 非空时，顶层 `telegram.botToken` 会被忽略**——所有 token 都写在 `bots` 里。`bots` 缺失或为空时，CoBot 退回单 bot 布局，`telegram.botToken` 照旧生效；历史数据行归到 bot id `default` 名下。

多 bot（multi-bot）之前创建的记录（`bindings`、`running_tasks`、`queued_tasks`、`cron_jobs`、`audit_logs`）会带着 `bot_id = 'default'` 迁移过来；`bindings` 以 `(bot_id, chat_id)` 为键——同一个数字 chat id 在两个 bot 里就是两个独立的 chat。

### 并发

`concurrency` 控制整个进程同时最多跑多少任务：

- `maxParallelTasks`（默认 `3`，环境变量 `COBOT_MAX_PARALLEL_TASKS`）—— 进程级上限。超过全局上限、或超过某个 bot 自己的 `maxParallelTasks` 的任务，**进入队列而不是被拒绝**。
- `projectLock: serialize`（默认）—— 同一个项目目录同一时刻只跑一个任务，跨所有 chat 与 bot 生效。
- `projectLock: worktree` —— **尚未实现。** 配了它只会打一条 warn，然后按 `serialize` 跑。

等待中的任务会记录 `wait_reason`（项目忙是 `project_busy`，槽位满为 `at_capacity`），由 `/queue`、`/tasks` 和管理台展示。

---

## 安全与护栏

CoBot 是一个拥有**本地代码执行能力**的无值守 Agent，因此自带护栏，让自动化使用**可控且可观测**。

- **用户白名单** —— `config.yaml` 的 `telegram.allowedUsers` 管控访问（环境变量 `TELEGRAM_ALLOWED_USERS` 可覆盖），未授权用户直接忽略。多 bot 模式下每个 bot 各有一份白名单。
- **路径白名单** —— `/bind` 只接受 `config.yaml` 中 `devRoots` / `projects` 下的路径。
- **单任务轮次上限** —— `DEFAULT_MAX_TURNS = 50`（用 `CLAUDE_MAX_TURNS` 或 `defaults.maxTurns` 覆盖；`0` = 无限）。
- **单 Chat 每日配额** —— `dailyCostCapUsd` / `dailyTokenCap` 超限即拒新任务；本地午夜重置。
- **审计日志** —— 每个任务记入 `audit_logs` 表（botId、chatId、prompt、工具、costUsd、耗时、Token、contextUsagePct、状态），便于成本核算与取证。
- **交互式工具审批** —— `/approve interactive` 在写操作前提示；`skipTools` 内只读工具跳过提示；点 ✅/❌/⭐（永久允许）。模式与"永久允许"规则持久化到 SQLite。定时任务一律自动审批。默认模式为 `auto`（无值守）；设 `COBOT_APPROVAL_TIMEOUT_ACTION=deny` 即失败闭合。
- **墙钟看门狗** —— `CLAUDE_TASK_TIMEOUT_MS` 会中止卡死的任务（如等待权限提示），避免阻塞聊天。
- **权限模式** —— 默认 `acceptEdits`（无值守自动接受文件编辑）。`CLAUDE_ALLOW_DANGEROUS_SKIP_PERMISSIONS` **默认关闭**。

---

## Web 管理控制台

CoBot 自带一个仪表盘（`admin.enabled: true`），地址 `http://127.0.0.1:8085`，用 `admin.apiKey` bearer token 鉴权。提供：

> 仪表盘与 `/admin/api/*` 只接受本机（环回地址）连接，其它来源一律 `403`。

### Telegram Mini App 控制台（手机端）

同一个服务端口还承载一个在 Telegram 内打开的移动端控制台：输入框旁的 **控制台** 菜单按钮，或 `/app` 命令。它展示当前项目 / 引擎 / 模型 / 会话、运行中的任务及其实时执行流、队列，并可切换项目、引擎、模型与会话。**交互** 标签页还可以向已绑定的项目发送指令、批准或拒绝待审批的工具调用，以及回答 agent 的提问（点选选项或输入文字）。**会话** 标签页还可以查看历史 **对话记录**（按会话查看逐轮时间线及每轮的执行过程），**总览** 标签页提供 **用量与成本** 卡片（今日 / 7 天 / 30 天的任务数、成功率、成本、Token 与每日柱状图，统计范围为整个 bot），**任务** 标签页则可以为已绑定的项目添加、启用 / 停用和删除 **定时任务**。每个请求都用 Telegram 签名的 `initData` 鉴权——只有 `allowedUsers` 里的用户能访问，且每个用户只能看到自己的会话。

启用方式：给 CoBot 一个**公网 HTTPS** 地址，把 `/app` 与 `/miniapp/*` 转发到管理端口（例如经 `cloudflared`），然后配置：

```yaml
miniapp:
  enabled: true
  baseUrl: https://cobot.example.com   # 末尾不要带斜杠
```

`COBOT_MINIAPP_URL` 会覆盖以上两项并视为 `enabled: true`。Mini App 与管理台共用端口，因此 `admin.enabled` 必须保持 `true`（它不使用 `apiKey`）。公网只转发 `/app` 与 `/miniapp/*` 两个路径。

- **概览大盘** —— 在线时长、活跃任务、累计任务数与成功率、累计成本与 Token、近 7 天走势、工具用量榜、引擎/模型分布
- **任务与审计** —— 完整历史，含成本、耗时、状态、prompt 回放，以及 Bot 列
- **定时任务** —— 列出/启用/禁用/删除
- **绑定与授权** —— 哪个会话绑了哪个项目
- **系统配置** —— 查看/编辑运行时配置（原始 YAML）
- **实时日志** —— 流式电传打印机式 bot 输出

### 按 bot 维度

配置了多个 bot 后，控制台会识别 bot：

- `GET /admin/api/bots` 返回每个 bot 的非敏感元数据——`id`、`username`、`allowedUsers`、实时的 `activeTasks` / `queuedTasks`、`maxParallelTasks`、`engine`、`defaultProject`。它永远不会返回 token。
- 读接口（`/admin/api/stats`、`/tasks`、`/audit`、`/cron`、`/bindings`、`/analytics/daily`、`/analytics/tools`）都接受 `?bot=<id>` 过滤。缺省、为空或 `all` 表示**不过滤**：返回所有行，且每行带上自己的 `botId`。本进程没有服务的 id 会被 **HTTP 400** 拒绝（`Unknown bot id: …`）。
- 界面上，顶部的 **BOT** 下拉框选择作用域（默认 `全部 bot`）。任务、审计、定时任务表格多出一列 Bot；在"全部 bot"模式下还有一张按 bot 汇总的表格，列出每个 bot 的活跃/排队数、任务总数、成本与 Token。

> 设计语言：暗色"调度控制台"——琥珀色（工作中）、薄荷色（健康）、紫罗兰（待关注）——搭配 Space Grotesk + IBM Plex Mono。见 [`src/admin/web/index.html`](./src/admin/web/index.html)。

---

## 开发

```bash
npm test                # 472 个用例（截至写作时），Node 内置 runner
npm run typecheck       # tsc --noEmit
npm run rebuild:native  # Node 版本变更后重编 better-sqlite3
npm run dev             # 前台，热重载
```

> **CI 提示：** `better-sqlite3` 是原生模块。`npm ci` 之后需跑 `npm run rebuild:native`，让二进制匹配 CI 的 Node 版本，否则 Store 相关测试会 `ERR_DLOPEN_FAILED`。

### 源码结构

```
src/
├── bot/        — grammY 初始化、命令、运行、流式、媒体、审批
├── claude/     — Agent SDK 驱动 + 类型 + 会话（SDK 唯一边界）
├── opencode/   — OpenCode 引擎驱动、模型、会话
├── agy/        — Antigravity CLI 引擎驱动、模型、会话
├── dsh/        — DeepSeek Harness 引擎：ACP 客户端、驱动、模型发现、会话
├── driver/     — 引擎分发（claude / opencode / agy / dsh）+ 共享列表
├── registry/   — 单 Chat 活跃任务追踪、FIFO 队列、并发闸门
├── store/      — SQLite（better-sqlite3）：绑定、任务、cron、审计
├── scheduler/  — node-cron 管理器
├── admin/      — Web 管理 HTTP 服务 + 静态控制台
├── util/       — 代理、http、Telegram HTML 格式化、日志
└── index.ts    — 入口（每个配置的 bot 一个 Bot + Registry，共享同一 Store）
```

### 架构约束（给贡献者）

- **SDK 隔离** —— `src/claude/driver.ts` 是*唯一* import `@anthropic-ai/claude-agent-sdk` 的地方。Bot/registry 层只通过 `src/claude/types.ts` 的 `DriverEvent` 联合类型与之通信。其它引擎都排在 `src/driver/index.ts` 之后，不得把各自的私有类型泄漏进 `src/bot/`。
- **非阻塞** —— 绝不在 grammY update handler 里 `await` 长任务（会阻塞 `/stop`）。用 `void runOne(...)` / `submitInteractive`。
- **流式** —— `TelegramStreamer` 有两级长度控制：`maxEditChars`（新消息阈值，默认 3500）与 `TG_HARD_LIMIT = 32000`（Telegram 单消息硬上限）。所有发送串行化以避免 edit 限频。

完整开发者/Agent 指南见 [`AGENTS.md`](./AGENTS.md)，多 bot/并发设计见 [`docs/multi_bot_design.md`](./docs/multi_bot_design.md)，dsh 引擎见 [`docs/dsh_engine.md`](./docs/dsh_engine.md)。

---

## 运维与排错

CoBot 通常以 **launchd LaunchAgent**（`com.cobot.agent`）的形式跑在 macOS 的 **Aqua**（GUI）会话里。Aqua 会话是必须的：macOS 只向该会话释放登录钥匙串里的密文，跑在 Background 会话里的 bot（SSH 登录，或声明为 `Background` 的任务）读不到 gh/git 凭据，`git push` 会以 `could not read Username for 'https://github.com'` 失败。`cobot status` 会打印 `[Session]` 行，告诉你当前运行实例落在哪个会话。

### 单条进程链

`cobot start` 会 bootstrap 一个 agent，它的程序执行 `scripts/cobot.sh __run`。`__run` 的最后一句是 `exec npx tsx watch src/index.ts`，所以 **launchd 的 PID 就是这条链的根**——中间没有 bash shim，也没有第二次 `npm exec`。每个 token 只有一个轮询者，这正是避免 Telegram `409 Conflict` 的原因。

`__run` 还带一道**单实例守卫**：如果已经有一条 CoBot 进程链活着，它会打一条 `WARN` 列出对手 PID，短暂等待（以防 `kickstart -k` 正在拆除旧实例），然后**以 0 退出**——让位。退出码 0 是刻意的：已经有一个实例在跑就是期望的终态，非零退出会让 launchd 的崩溃监督反复重启，陷入循环。

`cobot status` 会明确报出活跃进程链的数量（`[Chains]: N process chain(s) — root PID(s): …`）。大于 1 说明有两棵进程树在抢同一个 token 的长轮询槽位——执行 `cobot stop` 再 `cobot start`。

### 崩溃自愈

崩溃重启**默认开启**：生成的 plist 里 `KeepAlive` 设为 `SuccessfulExit=false`，并带 `ThrottleInterval 10`。launchd 只在非零退出或被信号杀死时重启这个 job——干净的 0 退出（包括守卫让位和正常的 `cobot stop`）会被尊重。设 `COBOT_KEEPALIVE=0` 可关闭（plist 就不再写 `KeepAlive`）。`cobot status` 会显示已加载的 plist 是否开着崩溃监督。

### 启动失败

机器人起不来时，先看 `bot.log`：

1. **`fatal startup error`** —— 进程在 bootstrap 阶段就死了。它上面那一行会点名失败的步骤（配置解析、token 校验、重复 token、打开 store 等）。
2. **`bot failed to initialize` / `Telegram init timed out`** —— 机器人连不上 `api.telegram.org`；检查代理（`COBOT_PROXY`，或 macOS 上由 `scutil --proxy` 自动探测）。
3. **`one or more bots have no token — refusing to start`** —— 某个 `telegram.bots[]` 条目缺 `token`。
4. **`duplicate telegram bot token (sha256:…)`** —— 两个条目共用了 token；指纹足以定位是哪一对，又不泄露密文。

`cobot status` 还会显示 PID 文件、管理台地址、代理、launchd agent 状态、崩溃监督状态以及最近的日志行。

### 清扫被中断的任务

启动时 `Store.sweepStaleRunning()` 会把崩溃进程遗留为 `running` 的行标记成 `aborted` 并补上 `ended_at`，这样管理台和耗时查询不会把它们当成还在跑。`cobot stop` 通过 `sqlite3` 做同一轮清扫（只在 `ended_at` 仍为 NULL 时动手）。对应的 chat 会收到一条任务被中断的通知。

---

## 常见问题

<details>
<summary><b>机器人启动了但不响应 / "Telegram init timed out"</b></summary>

你的网络到不了 `api.telegram.org`。在 `.env` 设 `COBOT_PROXY`（或 `HTTPS_PROXY`）。macOS 上 CoBot 会通过 `scutil --proxy` 自动探测系统代理。
</details>

<details>
<summary><b>测试报 <code>ERR_DLOPEN_FAILED</code></b></summary>

`better-sqlite3` 原生二进制与你的 Node 版本不匹配。跑 `npm run rebuild:native`。
</details>

<details>
<summary><b>启动报 409 Conflict</b></summary>

上一个 bot 实例还在轮询。CoBot 会自动重试；若持续，`cobot stop` 再 `cobot start`。
</details>

<details>
<summary><b>怎么限制编程 agent 能做什么？</b></summary>

`CLAUDE_ALLOWED_TOOLS` 限制工具；`/approve interactive` 在写操作前提示；`CLAUDE_MAX_TURNS` 和每日配额约束失控花费。最严格姿势：设 `COBOT_APPROVAL_TIMEOUT_ACTION=deny`。
</details>

<details>
<summary><b>我的代码会离开我的机器吗？</b></summary>

不会。CoBot 通过 Agent SDK 驱动**本地**的编程 agent，源文件、prompt、会话状态都留在宿主机上。只有发往 Telegram 的聊天流量经过网络。
</details>

---

## 卸载

```bash
cobot uninstall          # 交互式确认
cobot uninstall --yes    # 跳过确认（CI / 脚本）
```

移除全局 `cobot` CLI、`node_modules`、`dist`、`data/`、日志、`config.yaml` 与 `.env`。源码目录会保留——如需彻底删除，再执行 `rm -rf`。

---

## 路线图

- [ ] Docker 镜像与 docker-compose，一条命令部署
- [ ] 多用户 / 团队模式，支持按用户配额
- [ ] 长轮询之外的 Webhook 传输方式
- [ ] 自定义命令的插件 API
- [ ] 同一 driver 边界下接入更多提供方（Cursor / 本地模型）

> 有想法？开一个 [discussion](https://github.com/zaneven/CoBot/discussions) 或 [issue](https://github.com/zaneven/CoBot/issues)。

---

## 参与贡献

欢迎贡献！请先读 [`AGENTS.md`](./AGENTS.md)——其中记录的架构约束（SDK 隔离、非阻塞 handler、流式不变量）是每次改动都必须遵守的。

1. Fork 后建分支（`git checkout -b feat/my-feature`）
2. 提交前 `npm test && npm run typecheck`
3. 开 PR 描述改动并关联 issue

贡献即代表你同意将其按本项目 [MIT 协议](#开源协议)授权。

---

## 开源协议

[MIT](./LICENSE) © [zaneven](https://github.com/zaneven)

Claude Code 与 Claude Agent SDK 是 Anthropic 的产品。CoBot 是独立的社区项目，与 Anthropic 无隶属关系，也未获其背书。
