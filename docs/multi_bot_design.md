# 多 Bot 接入 + 并行任务执行 · 设计草案

状态：**草案，待拍板**（2026-12-03）
范围：一个 CoBot 进程承载 N 个 Telegram Bot，任务并行执行且同项目不互相踩。

## 1. 目标

1. **多 Bot**：一个服务实例接 N 个 Telegram Bot，各自独立 token / allowedUsers / 默认项目 / 默认引擎与模型。
2. **并行**：不同 bot、不同会话的任务真正同时执行，互不阻塞。
3. **不打架**：同一项目目录上的任务不会同时改同一批文件。
4. **可观测**：管理台与 `/tasks` 能看出「哪个 bot、哪个项目、哪个任务」。

## 2. 现状（代码事实，不是猜测）

| 维度 | 现状 | 位置 |
|---|---|---|
| Bot 身份 | 单值 `config.telegramToken`，`createBot()` 造一个 grammY Bot | `src/config.ts:94,429`、`src/bot/bot.ts:52` |
| 活跃任务 | `active: Map<number, ActiveRun>`，key = **chatId**，同一 chat 串行、其余入队 | `src/registry/registry.ts:62-68,217` |
| 队列表 | SQLite `queued_tasks`，进程重启后恢复 | `src/registry/registry.ts:217`、`Store.enqueueTask` |
| 相关表 | `bindings(chat_id PK)`、`running_tasks(chat_id)`、`cron_jobs(chat_id)`、`audit_logs` | `src/store/db.ts:111-143` |
| 迁移 | `migrate()` 里一串 `ALTER TABLE ... ADD COLUMN` | `src/store/db.ts:204+` |
| 定时任务 | `CronManager` 在 `createBot()` 里构造，依赖该 bot 的 `bot.api` | `src/index.ts:45`、`src/scheduler/cron.ts` |
| 媒体下载 | URL 里直接拼 `config.telegramToken` | `src/bot/media.ts:57,101` |
| 审批 | **进程级单例**（跨 chat 一张表） | `src/bot/approval.ts:250` |
| 管理台 | 单实例 `127.0.0.1:8085`，apiKey 鉴权 | `src/admin/server.ts` |

**关键结论**：并行能力今天就已经有（不同 chat 天然并行，同 chat 才排队）。缺的是两件：

- 多 bot **身份维度**（现在所有状态都用 `chatId` 当主键 —— 同一个用户在 bot A 和 bot B 里的 chatId 是同一个数，会撞）；
- 同一项目**并发写保护**（现在没有任何锁，两个 chat 同时改一个仓库会互相覆盖）。

## 3. 方案矩阵

### A. 单进程多 Bot 实例（推荐）

一个进程，一个 `Store` / `Registry` / `AdminServer`，N 个 `Bot` 实例。

- 配置：`telegram.bots: [{ id, token, allowedUsers, defaultProject?, engine?, model? }]`，`telegram.bots` 为空时回退到现在的单 token 写法（向后兼容）。
- 标识：引入 `ChatKey = "${botId}:${chatId}"`，`Registry.active`、队列、bindings、cron 全换成这个 key。
- DB：`bot_id TEXT NOT NULL DEFAULT 'default'` 加到 `bindings` / `running_tasks` / `queued_tasks` / `cron_jobs` / `audit_logs`，`bindings` 主键从 `chat_id` 改成 `(bot_id, chat_id)`（沿用 `migrate()` 的 ALTER 链，老数据默认为 `default`）。
- 定时任务：`cron_jobs` 存 `bot_id`，触发时用对应 bot 的 `api` 发消息（`CronManager` 由多个 api 组成，按 job 路由）。
- 媒体：下载 URL 用绑定 chat 对应的 bot token。
- 启动校验：同一 token 出现两次直接拒绝启动（避免自己和自己抢 409）。
- 成本：中，约 8–12 个文件、600–900 行（含测试）。

### B. 每 Bot 一进程（launchd 多实例）

- 隔离最强（一个 bot 崩不影响别的），但共享 SQLite 要处理并发写与 WAL 争锁；
- 定时任务会被 N 份重复触发 → 需要按 bot 分片或选主；
- 内存 ×N，且每个引擎还会再起子进程（Claude Code / dsh 各一份）。
- 成本：高，基础设施复杂度不值。

### C. 先 A 后 B（推荐路径）

先做 A（多身份 + 并发闸门，单进程），把状态维度打干净；真需要隔离时，A 的结构让 B 变成"按 bot_id 分片起进程"的运维动作，不用再改代码。

## 4. 并行与冲突控制

1. **现有串行**：同 chat 一任务，其余排队（`Registry.enqueue`），这条保留。
2. **新增全局闸门** `concurrency.maxParallelTasks`（默认 **3**）：超出排队而非拒绝。避免一次起 10 个 Claude 子进程把 M2 Max 打满。
3. **同项目冲突**（关键新增）`concurrency.projectLock: "serialize" | "worktree"`：
   - `serialize`（默认，安全）：同一 `project_path` 同时只允许 1 个任务，其余进队列；队列上加 `project_path` 索引，drain 时按项目检查。
   - `worktree`（真并行，代价大）：每任务 `git worktree add data/worktrees/<taskId> <baseRef>`，跑完清理；要求项目是 git 仓库，产物需人工 merge。**默认关**。
4. 每个 bot 可单独覆盖 `maxParallelTasks`（比如「主 bot 不限，副 bot 最多 1」）。

## 5. 分阶段

**M1 多 Bot 身份（可交付）**
- `config.telegram.bots[]` 解析 + 循环 `createBot` + token 唯一性校验
- `ChatKey` 维度贯穿 registry / queue / bindings / cron / audit
- DB 迁移 + 老数据兼容
- 管理台按 bot 展示

**M2 并发闸门 + 项目锁**
- `maxParallelTasks` 全局闸门（排队语义）
- `projectLock=serialize` 同项目串行
- `/tasks` 与日志显示"等待原因：项目被占用 / 达到并发上限"

**M3 worktree 模式（可选）**
- `projectLock=worktree` 实现 + 清理策略
- 管理台按 bot / 项目筛选与统计

## 6. 验收标准（必须真跑出来，不看代码推断）

1. 两个 bot、两个不同 chat、同一项目并发发任务 → 日志时间重叠，两个不同 `taskId`，`running_tasks` 里两行同时 `running`。
2. 同一项目两个任务 + `serialize` → 第二个明确排队，第一个结束后自动 drain。
3. `worktree` 模式 → 两个 worktree 目录同时存在、互不修改对方文件。
4. `bot A` 的 cron 到点只从 bot A 发出（bot B 收不到）。
5. DB 迁移后老数据仍可用（`bot_id` 均为 `default`，/projects、/sessions 行为不变）。
6. `npm run typecheck` 0 错、`npm test` 全绿（新增用例覆盖 key 维度与闸门）。

## 7. 已拍板的决策（2026-12-03，Boss 确认「按推荐来」）

1. **多 bot 用途**：两种都要 —— 每个 bot 可单独配 `defaultProject` / `engine` / `model` / `allowedUsers`（`config.telegram.bots[]` 字段结构按这个定）。
2. **全局并行上限**：`concurrency.maxParallelTasks = 3`，超出**排队**不拒绝。
3. **同项目默认策略**：`projectLock = serialize`（同项目串行，安全第一）；`worktree` 作为可选模式，默认关。

实现顺序：M1 先行（多 bot 身份 + DB 迁移），M2 再上并发闸门与项目锁，M3 视需要做 worktree 与后台筛选。

## 8. 明确不做

- 跨 bot 共享会话（不同 bot 的 `session_id` 互不可见，避免串味）。
- bot 热加载（新增 bot 需重启；后续可评估 SIGHUP）。
- 多进程分布式调度（除非走到 B 方案）。
- token 落盘纪律不变：只在 `config.yaml` / `.env`，永不进仓库、永不进日志（日志只打 bot id 与 token 指纹前 6 位）。
