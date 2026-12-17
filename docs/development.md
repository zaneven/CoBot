# Development Guide

面向贡献者的开发指南：环境搭建、源码结构、架构约束、测试与门禁、发布流程、服务控制。产品能力与配置项请先看 [`README.zh-CN.md`](../README.zh-CN.md)，架构强约束的完整版见 [`AGENTS.md`](../AGENTS.md)。

## Setup

```bash
cp .env.example .env           # Claude Code + 日志/代理/DB 环境变量
cp config.example.yaml config.yaml   # bot token、项目白名单、审批、管理台
# 编辑 config.yaml：填入 bot token 与白名单项目路径
npm install
npm run rebuild:native         # Node 版本变更时重编 better-sqlite3
```

CoBot 是 **yaml 优先**的：`config.yaml` 是主配置。`.env` 主要承载 Claude Code SDK 选项、日志、DB 路径和代理设置。少数键（`COBOT_APPROVAL_*`、`COBOT_ADMIN_*`、`COBOT_DAILY_*`、`COBOT_MAX_PARALLEL_TASKS`、`COBOT_PROJECT_LOCK`）会**先读环境变量**，所以设了 env 就会覆盖同名 yaml 值。其余（bot token、allowed users、流式参数、`showTraceText`）是 yaml-only 或 yaml 优先。

> 交互式安装（`./scripts/cobot.sh install`）会自动调用 `npx tsx scripts/setup.ts` 写入这三个必填项，不需要手工拷模板。

## Running

```bash
npm run dev          # tsx watch —— 保存即热重载
npm start            # 单次运行，不监听
```

Telegram 里的 `/bot restart` 或 `/restart` 会通过 `scripts/cobot.sh` 重新拉起进程，并保持当前启动模式（`--watch` 会保留）。

## Testing

```bash
npm test             # 全部测试套件（node --test）
npm run typecheck    # tsc --noEmit 类型检查
```

跑单个套件：

```bash
node --import tsx --test src/bot/streaming.test.ts
node --import tsx --test src/config.test.ts
```

测试框架：Node.js 内置 `node:test` + `node:assert/strict`，转换器是 `tsx`。禁止引入 vitest/jest 等外部框架。

### 现有测试清单

目前 `npm test` 注册了 **32 个测试文件、472 个用例**（截至写作时；这个数字会随功能增长，以 `npm test` 的实际输出为准）。

| 领域 | 测试文件 |
| :--- | :--- |
| 工具层 | `src/util/tgfmt.test.ts`、`send.test.ts`、`logger.test.ts`、`mediaStore.test.ts` |
| Bot 层 | `src/bot/commands.test.ts`、`ctl.test.ts`、`nextActions.test.ts`、`streaming.test.ts`、`dashboard.test.ts`、`todoPanel.test.ts`、`media.test.ts`、`runs.test.ts`、`approval.test.ts` |
| Registry / 并发 | `src/registry/registry.test.ts`、`concurrency.test.ts` |
| 引擎 | `src/claude/driver.test.ts`、`models.test.ts`、`src/opencode/{driver,models,sessions}.test.ts`、`src/agy/{driver,sessions}.test.ts`、`src/dsh/{driver,sessions,webmodels}.test.ts`、`src/driver/index.test.ts` |
| 存储 / 配置 | `src/store/db.test.ts`、`src/config.test.ts` |
| 管理台 | `src/admin/{server,config_api,analytics_api,log_control_api}.test.ts` |

### 写新测试

- 只 import 你要测的东西。需要 `Store` 或 `Api` 依赖的类，传一个满足接口的 stub，再用 `as unknown as Store` / `as any` 断言。
- 碰 SQLite 的测试用 `:memory:` 模式 —— `new Store(":memory:")`，并在 `beforeEach` 里清表。
- 跟着现有风格写：`test("descriptive name", () => { … })`。
- 新测试文件要**同时**加进 `package.json` 的 `test` 脚本，否则不会被执行。

## 门禁：改什么会触发什么

仓库的 CI/门禁会检查文档与代码是否同步。下表是当前约定（`npm run docs:check` 与 `npm run release` 均已落地，见 [发布流程](#发布流程)）：

| 你的改动 | 会触发的检查 | 要同步的文件 |
| :--- | :--- | :--- |
| 新增 / 重命名 `/命令` | 命令与文档一致性：`BOT_COMMANDS` 里的每条命令都要在命令文档中出现 | `src/bot/commands.ts`、`docs/commands.md`、`README.md`、`README.zh-CN.md` |
| 新增 / 重命名配置键（yaml 或 env） | 配置键一致性：`config.ts` 读取的键要与示例配置、文档对齐 | `config.example.yaml`、`README.md`、`README.zh-CN.md`、本文件 |
| 改行为（新增能力 / 修 bug） | CHANGELOG 版本对齐：`package.json` 的 `version` 要有一个同名 CHANGELOG 小节 | `CHANGELOG.md`、`package.json` |
| 改代码但没写 CHANGELOG | CHANGELOG 未记账检查：上一个 `v*` tag 之后改过 `src/`、`scripts/` 或 `package.json`，而 `## [Unreleased]` 下没有任何条目 → `npm run docs:check` FAIL（已提交和未提交的改动都算） | `CHANGELOG.md` |
| 只改文档 | `npm run docs:check` —— 命令覆盖率、CHANGELOG 版本对齐与未记账检查、配置键覆盖 | `README.md` 的命令表与配置段、`docs/commands.md` |

提交前三条命令：

```bash
npm run typecheck
npm test
npm run docs:check    # 文档与代码一致性门禁（命令/CHANGELOG/配置键）
```

**pre-push 钩子**：仓库带 `.githooks/pre-push`（agent-kit 风格），每次 `git push` 前自动跑
`npm run docs:check` → `npm test`，红着推不上去；需要临时绕过用 `git push --no-verify`。
两步都通过后，钩子还会跑 `scripts/release-status.mjs` 打印一条**发版提示**（不阻塞、不影响退出码）：上一个 `v*` tag 之后有未发布的 commit，或 `CHANGELOG.md` 的 `[Unreleased]` 里有条目时，提示「该发版了」并给出建议的 `npm run release -- <patch|minor|major>`；全部已发版则不打印。也可以随时手动跑 `node scripts/release-status.mjs` 查看状态。
钩子靠 `git config core.hooksPath .githooks` 生效 —— 新克隆的工作区要执行一次这条命令（CI 不受影响，
CI 里的 `npm test` 已经包含同一道门禁）。

## 发布流程

项目遵循 [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) 与 [语义化版本](https://semver.org/spec/v2.0.0.html)。**从 `v0.3.0` 起每次发版打 annotated tag**（`v0.2.0` 之前只有 `package.json` 与 `CHANGELOG.md` 里的版本号）。

发布时三处必须一致：**git tag 名**、**`package.json` 的 `version`**、**`CHANGELOG.md` 里的 `## [x.y.z]` 小节**。tag 不加 `v` 前缀以外的变体，一次只发一个版本。

发版命令（`scripts/release.sh`，通过 `npm run release -- <patch|minor|major>` 调用）：

```bash
npm run release -- patch|minor|major
```

脚本应当：跑完整测试与类型检查 → 提升 `package.json` 版本 → 把 CHANGELOG 的 `[Unreleased]` 收拢成新版本小节 → 提交 → 打 tag。在脚本落地之前，这些步骤手工执行；不要在没有对应 CHANGELOG 小节的情况下直接打 tag。

## Project structure

```
src/
  index.ts          — 入口：加载配置 → 打开 Store → 每个配置的 bot 建一个
                       Bot + Registry + CronManager（多 bot / multi-bot，共享
                       同一 Store）→ 并发 hook 接线 → 管理台 → Telegram 握手
                       → 长轮询
  config.ts         — yaml + env 加载（结构见 config.example.yaml）
  admin/
    server.ts       — Web 管理 HTTP 服务 + REST API；bot 维度过滤在这里
    web/index.html  — 管理台 SPA（BOT 下拉、任务/审计/cron 表、绑定、配置、日志）
  bot/
    bot.ts          — grammY Bot 构造 + 命令/callback/键盘注册
    commands.ts     — 斜杠命令与 callback 处理器；BOT_COMMANDS（菜单/帮助来源）
    runs.ts         — 任务生命周期：runOne/runTurn/submitInteractive；引擎与模型解析
    streaming.ts    — TelegramStreamer：缓冲/flush/编辑追加 + setContent + finalize
    approval.ts     — 交互式工具审批桥（canUseTool → Telegram 提示）
    dashboard.ts    — TaskDashboard（就地更新的实时任务卡）
    todoPanel.ts    — 当前 todo 列表的实时面板
    indicator.ts    — SilenceIndicator（"Still working…" 心跳）
    media.ts        — 图片 + 文档下载与分发
    nextActions.ts  — 回复下方的建议下一步按钮
    dialog.ts       — 多步对话状态辅助
    ctl.ts          — /bot start|stop|restart|status|install 进程控制
  claude/
    driver.ts       — runClaude（Agent SDK 的唯一 import 点）
    types.ts        — PromptInput、DriverEvent、MediaAttachment、RunParams
    sessions.ts     — listProjectSessions / listAllSessions / findSession
    models.ts       — Claude 模型列表
  opencode/         — OpenCode 引擎：driver.ts、models.ts、sessions.ts、types.ts
  agy/              — Antigravity CLI 引擎：driver.ts、models.ts、sessions.ts、types.ts
  dsh/
    client.ts       — 常驻的 ACP JSON-RPC stdio 客户端（单个 runtime 服务所有 chat）
    driver.ts       — runDsh：ACP 事件 → DriverEvent
    models.ts       — 三层模型发现（本地 web API → ACP 目录 → 配置静态列表）
    webmodels.ts    — 本地 dsh web 服务的目录查询与端点探测
    env.ts          — 运行时环境变量拼装
    sessions.ts     — 会话列表（日志标题）与用量回读
    types.ts        — ACP 线协议类型子集
  driver/
    index.ts        — 引擎分发：runAgent / listAgentSessions / listAllAgentSessions /
                      findAgentSession，按 backend 路由到具体引擎
  store/
    db.ts           — SQLite Store：bindings、running_tasks、queued_tasks、
                      cron_jobs、audit_logs、approval_rules、next_actions、trace_events
  registry/
    registry.ts     — 单 chat 活跃任务追踪 + FIFO 队列 + auto/context 状态
    concurrency.ts  — 并发闸门的纯函数 decideStart + 等待原因文案
  scheduler/
    cron.ts         — CronManager（node-cron 调度与触发）
  util/
    proxy.ts        — 代理自动探测 / 创建 agent
    http.ts         — 经代理下载 Buffer
    tgfmt.ts        — CommonMark → Telegram HTML（mdToTelegramHtml）
    send.ts         — sendRichText / sendRichMessage 封装 + 降级
    mediaStore.ts   — 下载媒体缓存
    duration.ts     — 时长格式化
    logger.ts       — pino 日志（开发 pino-pretty，NO_PRETTY 时输出 JSON）
```

## Architecture constraints

改代码前请确认下面几条没被破坏；`AGENTS.md` 里有更长的说明。

### SDK 严格隔离

`src/claude/driver.ts` 是**唯一** import `@anthropic-ai/claude-agent-sdk` 的地方。`src/bot/` 与 `src/registry/` 不得直接 import SDK 的任何类型或函数，只通过 `src/claude/types.ts` 里的 `DriverEvent` 联合类型通信。要加新的交互状态，就扩充 `DriverEvent` 变体，而不是把 SDK 对象透传上来。

其它引擎（`opencode` / `agy` / `dsh`）统一排在 `src/driver/index.ts` 之后：`runAgent`、会话列表、模型列表都在那里按 backend 分派。引擎的私有类型留在各自目录，**不得泄漏进 `src/bot/`**。

新增引擎时，下面三处必须同时落地，否则 `/engine`、`/models` 和实际运行会不一致：

1. `src/driver/index.ts` —— 运行与列表分派；
2. `src/bot/runs.ts` 的 `resolveEngineModel` —— 该引擎的默认模型来源；
3. `src/bot/commands.ts` 的 `engineDefaultModel` —— 菜单与提示文案。

### 非阻塞 handler

grammY 的长轮询循环必须保持流畅。**绝不要在 update handler 里 `await` 长时间运行的任务**，否则 `/stop`、`/queue` 都会被堵住。提交任务用 `void runOne(...)` 或 `submitInteractive` 非阻塞触发。Registry 的 `start()` 必须在 `await runTurn()` 之前同步调用，并且“判定能否启动 + 占用槽位”之间不能有 `await`（`decideStart` 是纯函数，就是为了保证这一点）。

### 流式渲染的两级长度控制

`TelegramStreamer` 有两级独立的长度控制，别混用：

- `maxEditChars`（默认 `3500`，配置项 `telegram.maxEditChars`）—— buffer 累计超过该值就 flush 成新消息并重置编辑目标；
- `TG_HARD_LIMIT = 32000`（`streaming.ts` 内的常量）—— Telegram 单消息 32768 字符硬上限的分片阈值。

默认 `flushMs = 900ms` 串行节流，所有发送走同一条 Promise 链，避免并发 edit 被限频。中间态文本送进 Telegram 前必须经过 `sanitizeStreamMarkdown`（在 `src/util/tgfmt.ts`，由 `send.ts` 统一调用）修补未闭合代码块与行内标点。细节见 [`markdown_rendering.md`](./markdown_rendering.md)。

### 网络与代理

本机访问 `api.telegram.org` 需要代理（`127.0.0.1:10808`）。任何新增的 HTTP/HTTPS 客户端都必须传入 `src/util/proxy.ts` 生成的 Proxy Agent——grammY 底层是 `node-fetch`，所以代理要从 `baseFetchConfig.agent` 注入，不能依赖 undici 的全局 dispatcher。

## Proxy

macOS 上配置了代理时，bot 会通过 `scutil --proxy` 自动探测。环境变量 `COBOT_PROXY` / `HTTPS_PROXY` 优先（`COBOT_PROXY` 会跳过自动探测）。

## Configuration reference

完整 yaml 结构见 [`config.example.yaml`](../config.example.yaml)。环境变量大多可选，下表给出默认值。

### Claude Code

| 环境变量 | 默认 | 用途 |
|---|---|---|
| `CLAUDE_MODEL` | （SDK 默认） | 派生 Claude Code 会话的模型覆盖 |
| `CLAUDE_PERMISSION_MODE` | `acceptEdits` | `acceptEdits` / `bypassPermissions` / `default` / `plan` |
| `CLAUDE_TASK_TIMEOUT_MS` | `600000`（10 分钟） | 单任务墙钟硬超时（毫秒）；`0` 关闭看门狗。优先用 `config.yaml` 的 `defaults.taskTimeoutMs` |
| `CLAUDE_MAX_TURNS` | （SDK 默认） | 单任务轮次上限；也可用 `config.yaml` 的 `defaults.maxTurns` |
| `CLAUDE_ALLOWED_TOOLS` | — | 逗号分隔的允许工具，如 `Bash(git *),Edit,Read` |
| `CLAUDE_ALLOW_DANGEROUS_SKIP_PERMISSIONS` | `false` | 危险：传 `--dangerously-skip-permissions` |

### 其它引擎

| 环境变量 | 默认 | 用途 |
|---|---|---|
| `COBOT_BACKEND` | `claude` | 默认引擎：`claude` / `opencode` / `agy` / `dsh` |
| `OPENCODE_PATH` / `OPENCODE_MODEL` / `OPENCODE_MODELS` / `OPENCODE_AGENT` | — | OpenCode 可执行路径、模型与 agent |
| `OPENCODE_AUTO_APPROVE` | `true` | OpenCode 自动批准工具调用 |
| `OPENCODE_TASK_TIMEOUT_MS` | 同 `CLAUDE_TASK_TIMEOUT_MS` | OpenCode 单任务超时 |
| `AGY_PATH` / `AGY_MODEL` / `AGY_MODELS` / `AGY_AGENT` / `AGY_EFFORT` | — | Antigravity CLI 配置 |
| `AGY_AUTO_APPROVE` | `true` | agy 自动批准 |
| `AGY_TASK_TIMEOUT_MS` | 同 `CLAUDE_TASK_TIMEOUT_MS` | agy 单任务超时 |
| `DSH_PATH` / `DSH_MODEL` / `DSH_MODELS` / `DSH_EFFORT` | — | DeepSeek Harness 配置 |
| `DSH_AUTO_APPROVE` | `true` | dsh 自动批准；设 `false` 会启用审批桥 |
| `DSH_PERMISSION_MODE` | — | dsh 权限模式 |
| `DSH_TASK_TIMEOUT_MS` | 同 `CLAUDE_TASK_TIMEOUT_MS` | dsh 单任务超时 |
| `DSH_WEB_URL` / `DSH_WEB_TOKEN` / `DSH_WEB_TIMEOUT_MS` | — / — / `5000` | 本地 dsh web 服务目录（`/models` 的首选来源） |

### CoBot core

| 环境变量 | 默认 | 用途 |
|---|---|---|
| `COBOT_DB_PATH` | `./data/cobot.db` | SQLite 数据库路径 |
| `COBOT_PROXY` | — | 显式代理 URL（跳过 macOS 自动探测） |
| `COBOT_MAX_PARALLEL_TASKS` | `3` | 进程级并行任务上限；非正整数忽略并回落默认 |
| `COBOT_PROJECT_LOCK` | `serialize` | `serialize` / `worktree`（后者未实现，按 `serialize` 跑） |
| `LOG_LEVEL` | `info` | pino 级别：`trace` / `debug` / `info` / `warn` / `error` |
| `NO_PRETTY` | — | 设真值则输出 JSON 日志而非 pino-pretty |
| `TELEGRAM_BOT_TOKEN` | — | 覆盖 `telegram.botToken`（yaml 是默认归属地；配了 `telegram.bots` 则整体忽略） |
| `TELEGRAM_ALLOWED_USERS` | — | 覆盖 `telegram.allowedUsers`（逗号分隔） |

### Approval（env 覆盖 yaml `approval:`）

| 环境变量 | 默认 | 用途 |
|---|---|---|
| `COBOT_APPROVAL_MODE` | `auto` | `auto`（无值守自动批准）/ `interactive`（写操作前提示） |
| `COBOT_APPROVAL_TIMEOUT_MS` | `300000` | 单次审批超时（必须小于 `taskTimeoutMs`，超出会被钳制） |
| `COBOT_APPROVAL_TIMEOUT_ACTION` | `allow` | 用户未响应时的决定：`allow` / `deny` |
| `COBOT_APPROVAL_SKIP_TOOLS` | 只读工具集 | 逗号分隔的永不提示工具 |

### Defaults（env 覆盖 yaml `defaults:`）

| 环境变量 | 默认 | 用途 |
|---|---|---|
| `COBOT_DAILY_COST_CAP_USD` | — | 单 chat 每日美元上限 |
| `COBOT_DAILY_TOKEN_CAP` | — | 单 chat 每日 Token 上限 |

### Admin（env 覆盖 yaml `admin:`）

| 环境变量 | 默认 | 用途 |
|---|---|---|
| `COBOT_ADMIN_ENABLED` | `true` | 启动时拉起 Web 管理 HTTP 服务 |
| `COBOT_ADMIN_HOST` | `127.0.0.1` | 监听地址 |
| `COBOT_ADMIN_PORT` | `8085` | 监听端口 |
| `COBOT_ADMIN_API_KEY` | — | 管理 API 的 bearer 密钥（`admin.authEnabled` 决定是否强制） |

### Hermes（可选集成）

| 环境变量 | 默认 | 用途 |
|---|---|---|
| `HERMES_API_URL` | — | Hermes `api_server` 地址（需本地启用） |
| `HERMES_API_KEY` | — | Hermes API key（也可在 yaml 里用 `${HERMES_API_KEY}` 内联） |

## Service control

`scripts/cobot.sh`（全局安装后即 `cobot`）是唯一的服务控制入口：

| 子命令 | 作用 |
| :--- | :--- |
| `install` | 拷配置模板、装依赖、跑交互式 `setup.ts`、类型检查、注册全局 `cobot` CLI，最后启动服务 |
| `start` | bootstrap `LimitLoadToSessionType=[Aqua]` 的 LaunchAgent 启动服务 |
| `stop` | 卸载 agent、平滑关闭进程，并清理 SQLite 里残留的 `running` 任务锁 |
| `restart` | 安全重启 |
| `status` | PID、`[Session]`、`[Chains]`、代理连通、崩溃监督状态、最近日志 |
| `update` | 拉取最新源码、刷新依赖、重启（`install` 自身无法自更新） |
| `uninstall [--yes]` | 停止服务并移除 CLI、agent、`node_modules`/`dist`/`data`/日志/`config.yaml`/`.env`（源码保留） |
| `__run` | 内部命令，由 launchd 调用，不对用户暴露 |

### 为什么必须在 Aqua 会话

macOS 的 `securityd` 只向 **Aqua（GUI）** 会话内的进程释放登录钥匙串密文。跑在 Background 会话（SSH 登录，或 `LimitLoadToSessionType=Background` 的任务）里的进程读钥匙串会得到 `errSecInteractionNotAllowed`，于是 `~/.gitconfig` 里的 `credential.helper = !gh auth git-credential` 静默失效，`git push` 报 `could not read Username for 'https://github.com'`。注意**写钥匙串是允许的、读才被拒**，所以这种会话里 `gh auth login` 会“成功”却毫无作用。修复方向是让 bot 跑进 Aqua，而不是把 token 挪到保护更弱的地方。

`cobot __run` 启动时会把所在会话写进 `data/session`，`cobot status` 的 `[Session]` 行即来自这里——不是 `Aqua` 就说明 git/gh 推送必然失败。

### 单链 `exec`

`__run` 的最后一句是 `exec npx tsx watch src/index.ts`，所以 launchd 的 PID 就是进程链的根，中间没有 bash shim。每个 token 只允许一个轮询者，这是避免 Telegram `409 Conflict` 的前提。`cobot status` 的 `[Chains]: N` 大于 1 说明有两棵树在抢同一个长轮询槽位，先 `cobot stop` 再 `cobot start`。

### 单实例守卫

`__run` 发现已有 CoBot 链存活时会打 `WARN`、短暂等待（等 `kickstart -k` 拆完旧实例），然后**以 0 退出让位**。退出码必须是 0：有一个实例在跑就是期望终态，非零退出会让 launchd 的崩溃监督不断重启，形成“守卫 → 重启 → 守卫”的循环。

### 崩溃自愈

生成的 plist 默认带 `KeepAlive = SuccessfulExit=false` 与 `ThrottleInterval 10`：只在非零退出或被信号杀死时重启，干净的 0 退出（守卫让位、正常 `stop`）会被尊重。`COBOT_KEEPALIVE=0` 关闭（plist 不再写 `KeepAlive`）。改这一块时注意：`KeepAlive` 不能写成 `true`，否则正常退出也会被拉起，和单实例守卫打架。
