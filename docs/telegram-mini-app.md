# CoBot Telegram Mini App 方案（调研 + 功能规划）

> 状态：**方案评审中（未动代码）** · 2026-12-16
> 结论先行：**可行，且底座已经现成**。CoBot 现在的形态（单进程 grammY + 本机 HTTP 服务
> `127.0.0.1:8085` + SQLite 状态 + 无构建的单文件前端）只差三样东西：initData 鉴权、一层
> `/miniapp/*` JSON API、一个移动端页面。业务能力（切引擎 / 切模型 / 切项目 / 切会话 / 运行任务 /
> 队列 / 审批 / 统计）在 store、registry、driver 里都已经存在，直接复用。

---

## 1. Telegram Mini App 事实核查（官方文档，2026-12 抓取）

| 项 | 结论 | 对 CoBot 的意义 |
|---|---|---|
| 启动方式（官方 7 种） | Menu Button、inline 按钮（`web_app`）、reply keyboard 按钮、Main Mini App 直链 `t.me/<bot>?startapp`、直链 `t.me/<bot>/<app>`、inline mode、attachment menu | 我们用 **Menu Button**（常驻入口）+ **inline 按钮**（`/app` 命令）+ 可选 BotFather 的 Main Mini App 直链 |
| `web_app` 按钮限制 | inline / keyboard 的 `web_app` 按钮**只在私聊生效** | CoBot 是 DM 场景，无影响；将来做群机器人要走直链/菜单按钮 |
| 数据回传 | `sendData()`（service message，≤4096 字节，发完关闭 App）或 `answerWebAppQuery()` | 我们走自有 HTTP（`/miniapp/api/*`），`sendData` 只当兜底 |
| 用户身份 | `Telegram.WebApp.initData`（query string），**必须在服务端校验**，`initDataUnsafe` 不可信 | 新的 `src/miniapp/auth.ts` |
| 签名算法 | `secret = HMAC_SHA256(key="WebAppData", msg=bot_token)`；`data_check_string` = 去掉 `hash` 后所有字段按 key 字母序 `key=value` 用 `\n` 连接；比对 `hex(HMAC_SHA256(data_check_string, secret))` | 顺序反了是全网第一高频 bug，单测里要钉死 |
| 时效 | 官方建议校验 `auth_date` 防重放 | 取 24h（Mini App 会被长时间挂着，同一次 initData 反复用）；过期给出「重开 Mini App」提示 |
| 第三方验签（Bot API 8.0+） | Ed25519，可在不知道 token 的情况下验证 | 不需要，我们自己是 token 持有方 |
| 前端 SDK | `<script src="https://telegram.org/js/telegram-web-app.js">` → `window.Telegram.WebApp`：`themeParams`、`BackButton`、`BottomButton(MainButton)`、`HapticFeedback`、`CloudStorage`、`openTelegramLink`、`showConfirm`、`requestFullscreen`、`safeAreaInset`、`addToHomeScreen` | 主题色直接吃 `themeParams`（`--tg-theme-bg-color` 等），深/浅色免维护 |
| 入口配置 API | `setChatMenuButton`（Bot API 6.0+，可全局或按用户）；BotFather `/setmenubutton` | 启动时对每个 bot 调一次，失败只 warn |
| 版本/库 | 文档当前 Bot API 10.1（2026-06）；本仓库 grammY 1.30 的 `InlineKeyboard.webApp` / `Keyboard.webApp` / `api.setChatMenuButton` 均已存在（已在 `node_modules/grammy` 声明里核对） | 无需升级依赖 |
| 硬前提 | **必须是公网 HTTPS**，无自签名 | 本机已有 `cloudflared` + `zaneven.com`，加一条 ingress 即可 |

---

## 2. CoBot 现有可复用资产（映射表）

| Mini App 要的能力 | 现有实现位置 | 复用方式 |
|---|---|---|
| 当前绑定 / 切项目 / 切引擎 / 切模型 / 切会话 | `src/store/db.ts`：`getBinding` `upsertBinding` `setEngine` `setModel` `setSessionId` `clearBinding` | 直接调用，**语义与 bot 命令一致**（切引擎/切项目会清 session，UI 要明示） |
| 引擎可用性（dsh CLI 探测） | `src/dsh/driver.ts: probeDshExecutable` | 复用 |
| 模型列表（4 引擎） | `src/driver/index.ts: listAgentModels(config, engine)`（自带缓存） | 复用 |
| 会话列表 / 查找 | `listAgentSessions` / `listAllAgentSessions` / `findAgentSession` | 复用 |
| 项目列表 | `config.ts: listDevProjects` | 复用 |
| 运行中任务 / 实时执行流 / 中止 | `Registry`：`activeRuns` `getLiveTrace` `liveNarration` `stop` `stopByTaskId` | 复用（`/admin/api/tasks/live-trace` 已有同款实现） |
| 队列 / 等待原因 / 清空 | `Registry.queuedItems` `listQueued` `dropQueue`；`registry/concurrency.ts: describeWaitReason` | 复用 |
| 历史任务 / 执行轨迹 | `store.listTasksByProject`；`store.getTraceEvents(taskId)`（`text`/`thinking`/`tool`/`toolResult`/`todos`/`status`） | 直接读 |
| 提交指令（走队列 + 并发闸门） | `src/bot/runs.ts: submitInteractive(...)` | 复用，**不允许绕过闸门** |
| 审批（工具调用拦截） | `src/bot/approval.ts: approvalManager`（pending 为内存态）+ `store.listAlwaysAllow/clearAlwaysAllow` + `binding.approvalMode` | 需给 approvalManager 补一个「列 pending / 决议」方法 |
| AskUserQuestion 交互 | `src/bot/dialog.ts: dialogManager` | 同上，补列 pending / 回答案方法 |
| 统计 / 成本 / 工具分布 | `store.getAuditStats` `getDailyAnalytics` `getToolUsageDistribution` | `/admin/api` 已封装成 JSON，照抄 |
| 实时日志 | `AdminServer` SSE `/admin/api/logs/stream`（一次性 token） | 直接沿用 |
| HTTP 服务骨架 | `src/admin/server.ts`（路由、JSON body、错误处理、限流） | 在同一个 server 上加 `/app` 与 `/miniapp/*` |

---

## 3. 关键设计决策

### 3.1 鉴权（新命名空间 `/miniapp/api/*`）

- 请求头：`X-Telegram-Init-Data: <initData 原始 query string>`（每次请求都带）。
- 服务端流程（`src/miniapp/auth.ts`，纯函数，便于单测）：
  1. 解析 query string，取出 `hash`；
  2. 对 `config.telegramBots` **逐个 token 试签**，命中即得 `botId`（命中即停，token 不进日志、不进错误信息）；
  3. 校验 `auth_date` 距今 ≤ 24h；
  4. 解析 `user.id`，必须在该 bot 的 `allowedUsers` 里（沿用现有授权语义）；
  5. `chatId = user.id`（私聊 chat_id == user_id），于是拿到 `(botId, chatId)`，与 `bindings` 主键一致。
- 不向客户端下发任何 token / apiKey。
- 管理台的 `apiKey` 鉴权**不参与** Mini App 链路。

### 3.2 暴露面（最小化）

- cloudflared 新 ingress（新 hostname，如 `cobot.zaneven.com`）：
  ```
  - hostname: cobot.zaneven.com
    path: ^/(app|miniapp/.*)$
    service: http://127.0.0.1:8085
  - service: http_status:404
  ```
  即公网只可能命中 `/app` 与 `/miniapp/*`，管理台 `/` 与 `/admin/*` 不可达。
- 再加一道进程内防线：`/` 与 `/admin/*` 只接受本机来源（`remoteAddress` 环回地址），
  任何经隧道进来的请求直接 403。
- 顺手修一个既有隐患：`getClientIp()` 现在无条件信任 `X-Forwarded-For`，放在公网后攻击者可伪造 IP
  绕过 300 req/min 限流与封禁。改为：仅当 `remoteAddress` 是环回地址（cloudflared 在本机）时才信任
  `CF-Connecting-IP` / `X-Forwarded-For`。

### 3.3 前端形态

- 新建 `src/admin/web/app.html`：单文件、无构建、vanilla JS，与现有管理台同构但**不复用** `index.html`
  （那是桌面布局，2004 行，塞进 375px 屏是自找麻烦）。
- 移动优先，颜色全部走 Telegram 主题变量（`var(--tg-theme-bg-color)` / `--tg-theme-text-color` /
  `--tg-theme-button-color` …），深色模式自动适配。
- 数据拉取：P0 用 2s 轮询（比 SSE 省事、也不会被移动网络掐断误判），实时日志/trace 流式留 P2。
- **已实测**：`touch src/admin/web/index.html`（等价改前端文件）**不会**触发 `tsx watch` 重启
  （`CoBot bot started` 计数不变）—— 因为 HTML 不在 import 图里、`serveStaticHtml` 每次请求现读盘。
  所以迭代前端不会打断正在跑的任务。

### 3.4 业务代码放哪（避免和 bot 命令漂移）

- `src/miniapp/auth.ts`：initData 验签（纯函数 + 单测）。
- `src/miniapp/api.ts`：路由 `GET/POST /miniapp/api/*`，只做「解析 → 调 store/registry/driver → 回 JSON」，
  不复制 `commands.ts` 的 Telegram 文案。
- **避免语义漂移**：把「切引擎 / 切模型 / 切项目 / 切会话」抽成 4 个共享函数（例如 `src/ops/state.ts`），
  `commands.ts` 与 `miniapp/api.ts` 两边都调它。P0 就做这步抽提，否则「切引擎顺手清 session」这类
  约定迟早有一边漏。

### 3.5 入口

- 启动时对每个 bot `setChatMenuButton({ menu_button: { type: "web_app", text: "控制台", web_app:
  { url } } })`（失败只 warn，不阻塞启动）。
- 新增 `/app` 命令：回一条带 `web_app` inline 按钮的消息（私聊可用）。
- （可选，手动）BotFather → Main Mini App：得到 `t.me/<bot>?startapp` 直链与资料页「Launch app」按钮。
- 新增命令必须同步 `README.md`、`README.zh-CN.md`、`docs/commands.md`，否则 `npm run docs:check` 变红。

---

## 4. 功能规划

### P0 — MVP（一个能替代 80% 命令行操作的移动控制台）

| # | 功能 | 数据源 | 对应命令 |
|---|---|---|---|
| 1 | **状态总览**：当前项目/引擎/模型/session/审批模式/auto、运行中任务（含实时 narration）、队列长度、context 使用率、今日成本/token、版本+运行时长 | `getBinding` + `Registry.activeRuns/getContextUsage` + `getAuditStats` + `getVersion` | `/tasks` `/queue` `/context` `/version` |
| 2 | **引擎切换**（4 引擎 + 跟随默认；选 dsh 时做 CLI 探测并提示） | `store.setEngine` + `probeDshExecutable` | `/engine` |
| 3 | **模型切换**（当前引擎的模型列表 + 「默认」清除项 + 生效规则说明） | `listAgentModels` + `store.setModel` | `/models` |
| 4 | **项目**：列表/切换/新建（mkdir + git init）/bind/unbind | `listDevProjects` + `upsertBinding` | `/projects` `/project` `/bind` `/unbind` |
| 5 | **会话**：本项目的会话列表 + 全局会话 + 切换 + 新建（清 session） | `listAgentSessions` / `listAllAgentSessions` + `findAgentSession` | `/sessions` `/switch` `/new` |
| 6 | **运行中任务**：实时执行流（`live-topics`：text/tool/thinking 增量）+ 中止按钮 | `Registry.getLiveTrace` / `stop` | `/tasks` `/stop` |
| 7 | **队列**：列表 + 等待原因（全局并发上限 / 同项目串行）+ 单项移除、清空 | `Registry.queuedItems` + `describeWaitReason` | `/queue` `/drop` |
| 8 | **历史任务 + 单任务执行轨迹**：分页列表 + 点开看 trace（text/thinking/tool/toolResult/todos/status） | `store.listTasksByProject` + `store.getTraceEvents` | `/tasks` |

### P1 — 让它真的「能用」而不只是「能看」

| # | 功能 | 需要的新东西 |
|---|---|---|
| 9 | **对话视图**：以 session 为轴聚合的历史对话时间线（提示词 → 执行过程 → 结果 → 成本/耗时） | `store` 新查询：`listAuditBySession(botId, chatId, sessionId, limit)` |
| 10 | **Composer**：Mini App 里直接发指令（走 `submitInteractive`，进同一条队列 + 并发闸门）；可选图片附件（body 上传 → `util/mediaStore` 落盘，同 `media.ts` 逻辑） | 需要把 `submitInteractive` 从 `bot/runs.ts` 抽出可注入 api 的入口（它已收 `api`，只需传当前 bot 的 `api`） |
| 11 | **审批中心**：pending 工具调用（允许 / 拒绝 / 始终允许）+ 审批模式切换 + always-allow 规则清理 | `approvalManager` 补 `listPending()` / `resolve(id, action)`（现在只暴露 `handleCallback`） |
| 12 | **AskUserQuestion 面板**：pending 问题 + 选项按钮 + 自由文本回答 | `dialogManager` 补 `listPending()` / `answer(id, text)` |
| 13 | **用量与成本**：今日/7 天/30 天曲线、按引擎/模型拆分、工具分布 | `getAuditStats` / `getDailyAnalytics` / `getToolUsageDistribution` |
| 14 | **定时任务管理**：列表 / 启停 / 删除 / 新建（schedule + prompt 表单） | `CronManager`（已有 `list/add/remove/enable/disable`） |

### P2 — 锦上添花

| # | 功能 |
|---|---|
| 15 | **SSE 实时日志**（`/admin/api/logs/stream` 那套，加 level/filter） |
| 16 | **引擎原生会话原文**：claude 的 `~/.claude/projects/<encoded-cwd>/<session>.jsonl` 解析成对话气泡（opencode / dsh 各自存储另算） |
| 17 | **运维操作**：重启 bot、改日志级别、看 `/version` —— 必须二次确认（`WebApp.showConfirm`），且仅 owner |
| 18 | **原生体验**：`BottomButton` 做提交、`BackButton` 做子页面返回、`HapticFeedback` 反馈、`CloudStorage` 记住上次 tab、`addToHomeScreen` 加主屏、`shareMessage` 把统计图分享到群 |
| 19 | **多 bot**：不做切换（一个 bot 一个 Mini App 入口，initData 已天然区分 bot 身份） |

---

## 5. 风险与坑（逐条，动手前先看）

1. **initData HMAC 顺序**：`HMAC_SHA256(key="WebAppData", msg=bot_token)` → 再用它当 key 签
   `data_check_string`。key/message 反了是对称错误，永远验不过。
2. **initData 过期**：Telegram 只在打开 Mini App 时刷新 initData。挂久了 → 401。前端遇 401 给
   「请关闭并重新打开控制台」提示，不要静默失败。
3. **多 bot 试签**：两个 bot 有各自的 token；循环试签、命中即停，错误信息里绝不能带 token。
4. **公网暴露**：只放 `/app` + `/miniapp/*`；`/` 与 `/admin/*` 加本机来源限制；修 XFF 伪造。
5. **改绑定的副作用**：切引擎 / 切项目会 **清 session**，切引擎还会重置模型语境 —— UI 必须显式提示
   「切换后当前会话将重置」。
6. **不能绕闸门**：Mini App 提交的指令必须走 `submitInteractive`（`maxParallelTasks=3`
   + 同项目串行），否则并发上限失效。
7. **`tsx watch` 不会因前端文件重启**（已实测），但**后端 `.ts` 一改就重启**，重启会把所有
   `running` 任务扫成 `aborted`。要在 Mini App 上线期间改后端，先看 `running_tasks` 有没有 `running`。
8. **文档门禁**：新增 `/app` 命令 → `README.md`、`README.zh-CN.md`、`docs/commands.md` 都要有一行，
   否则 `npm run docs:check` 红。
9. **测试清单**：新增 `src/miniapp/*.test.ts` 必须追加进 `package.json` 的 `test` 脚本，否则不会被执行。

---

## 5.5 实施状态（2026-12-17 已交付 P0）

落地文件：

| 文件 | 说明 |
|---|---|
| `src/miniapp/auth.ts` | initData 验签（纯函数）+ 多 bot 试签 + `allowedUsers` 闸门 |
| `src/miniapp/api.ts` | `/miniapp/api/*` 路由（P0 全部端点） |
| `src/admin/web/app.html` | 移动端 SPA（5 个 tab，单文件无构建） |
| `src/admin/server.ts` | `/app` 静态页、`/miniapp/*` 路由、`/` 与 `/admin/*` 的**环回限制**、`resolveClientIp` 修掉 XFF 伪造 |
| `src/bot/commands.ts` / `bot.ts` | `/app` 命令（inline `web_app` 按钮） |
| `src/index.ts` | 启动时为每个 bot 调 `setChatMenuButton`（`控制台`） |
| `src/config.ts` / `config.example.yaml` | `miniapp: { enabled, baseUrl }` + `COBOT_MINIAPP_URL` |
| `src/miniapp/auth.test.ts` / `api.test.ts` | 21 个新用例，已并入 `npm test` |

公网侧：Cloudflare 隧道 `cobot`（ID 在 `~/.cloudflared/cobot.yml`，**`protocol: http2`** —— 本机走
Clash 时 QUIC 会被代理掐死，必须 http2），ingress 只放行 `^/(app|miniapp/.*)$`。

验收记录（真实输出，2026-12-17 00:2x）：

- 三条门禁：`typecheck` 0 错 / `npm test` 499 pass 0 fail（原 478）/ `npm run docs:check` 4 pass
- 公网：`/`、`/admin/api/status`、`/admin/api/bots` → **404**（隧道路径白名单，管理台零暴露）；`/app` → 200
- 鉴权：无头 → 401 `missing`；篡改 → 401 `bad-signature`；`auth_date` 25h 前 → 401 `expired`；
  非白名单用户 → 403 `unauthorized`；合法 → 200 且返回真实 binding；bot2 的 token 签的 initData →
  `botId: "bot2"` + 它自己的 binding
- 入口：`getChatMenuButton`（两个 bot）= `web_app → https://cobot.zaneven.com/app`，text `控制台`；
  `getMyCommands` 24 条且 `/app` 排第 2
- 前端：真浏览器（注入 WebApp stub + 合法 initData）渲染出 项目/引擎/模型/会话/今日成本/版本/运行时长 真实数据

已知未验证：真机 Telegram 客户端里的真实 initData、真机上的样式与交互（`showConfirm` 弹窗等）。

待办（本机需手工一步）：隧道目前是临时后台进程，要开机自启请在**普通终端**（网关会拦 `launchctl
bootstrap`）执行：
`launchctl bootstrap gui/501 ~/Library/LaunchAgents/com.cobot.tunnel.plist`

**已知 UX 缺陷（未修，P1 可处理）**：`/unbind` 之后 `/engine`、`/model` 会返回 400（要重新选项目），
前端此时仍可点引擎/模型按钮 —— 最好在界面里禁用并提示「先选项目」。

### 5.6 P1 交互相（2026-12-17 已交付第一批）

| 能力 | 端点 | 说明 |
|---|---|---|
| 发指令（Composer） | `POST /miniapp/api/prompt` | 走 `submitInteractive`，进同一条队列 + 并发闸门；`{text}` 上限 8000 字；未绑定 400、缺 bot api 503；返回 `{started, queued, position}` |
| 审批中心 | `GET /miniapp/api/approvals`、`POST /miniapp/api/approvals/resolve` | `ApprovalManager` 新增 `listPending(chatId)` / `resolve(chatId, shortId, action, api?)`；`always` 走 `store.addAlwaysAllow`；决议时若拿到 bot api 会同步改写 Telegram 那条审批消息 |
| AskUserQuestion | `GET /miniapp/api/dialogs`、`POST /miniapp/api/dialogs/answer` | `DialogManager` 新增 `listPending(chatId)` / `resolve(chatId, shortId, payload, api?)`；`select`/`submit`/`cancel`/`text` 四种动作 |
| 计数 | `/miniapp/api/state` 追加 `pendingApprovals` / `pendingDialogs` | 总览 tab 有待处理时出提示条，点击跳「交互」tab |
| 前端 | app.html 第 6 个 tab「⚡ 交互」 | 发指令输入框 + 待审批卡片 + 待回答卡片；另修掉上面那条 P0 缺陷（未绑定时禁用引擎/模型切换） |

验收（2026-12-17）：
- 门禁：`typecheck` 0 错 / `npm test` **521 pass 0 fail**（P0 时 499，+22）/ `docs:check` 4 pass
- 公网真实调用：`/approvals`、`/dialogs` → `{pending: []}`；未知 shortId 的 resolve/answer → 404；
  空文本 `/prompt` → 400；`state` 含新计数字段
- 端到端：`/project/new` 建临时项目 → `/prompt`「只回复 OK」→ `started: true` → 2s 后 `state.running`
  出现、`/tasks/live-trace` 有 `init`/`status` 事件 → 4s 后自然 done → 完成后 `/tasks/trace` 返回 4 条事件
  （`init/status/text/thinking`）→ 恢复原绑定（项目 CoBot / 引擎 dsh / 模型 / session 原值）、删临时目录
- 浏览器（注入 WebApp stub）：6 个 tab 都在，「交互」tab 渲染出 发指令 + 待审批（没有待审批）+ 待回答（没有待回答的问题）

**待做（P1 第二批）**：对话时间线（按 session 聚合审计）、用量成本看板、cron CRUD。
**未验证**：真实 Telegram 客户端里的审批/提问点击（需要让一个 interactive 模式任务真的挂起等审批），
真机样式。

### 5.7 P1 第二批（2026-12-17 已交付）

| 能力 | 端点 / 位置 | 说明 |
|---|---|---|
| 对话记录 | `GET /miniapp/api/conversations`、`GET /miniapp/api/conversation?sessionId=&limit=` | 新 store 查询 `listConversationSessions(chatId, botId, limit)` / `listAuditBySession(chatId, sessionId, limit, botId)` / `countAuditWithoutSession`；会话 tab 加「引擎会话 / 对话记录」分段；时间线每轮带 engine/model/耗时/成本/tokens/ctx，可展开 `tasks/trace` |
| 用量与成本 | `GET /miniapp/api/usage?days=7` | 口径 = **整 bot**（`scope: "bot"`，同 `/admin/api/stats`）；today/range/daily/byEngine/byModel/tools；总览 tab 底部卡片，今日/7天/30天切换 + 纯 CSS 柱状图，30s 节流 |
| 定时任务 CRUD | `GET/POST /miniapp/api/cron`、`POST /miniapp/api/cron/toggle`、`POST /miniapp/api/cron/delete` | 新增 `cronFor(botId)`（接 `AdminServer.managerFor`）；add 需先绑定项目 + cron 表达式校验；toggle/delete 先做归属校验（不属于本 chat → 404）；任务 tab 底部区块（列表/启停/删除/新建） |
| 会话摘要 | `GET /miniapp/api/summary?sessionId=&limit=`（默认 8，1..20） | **两路来源**：先读本地引擎会话文件（`src/claude/transcript.ts` 遍历 `~/.claude/projects/*/<sessionId>.jsonl` 自己解析 JSONL —— 不用 SDK 的 `getSessionMessages()`，它按 `dir` 推 slug，跟本机实际目录名大小写不一致，实测常返回 0 条），命中就用 transcript（`source: "transcript"`），并继续按「prompt 归一化前缀匹配」从 audit 行补 `status/engine/model/id`（匹配不上为 null）；transcript 不存在则回退 audit（`source: "audit"`）。解析规则：忽略 `isSidechain`、忽略 `user` 里的 `tool_result` 块、剥 `<system-reminder>`、助理只取 `text` 块 `"\n\n"` 拼接；**合成 user 消息不计为新轮次**（`This session is being continued from…`、`<local-command-caveat>`、`<command-name>`/`<command-message>`、`Base directory for this skill:`、`[Image: original NxM…` ），其后的 assistant 文字并入上一轮。sessionId 必须是 UUID（防路径穿越）；>32MB 的文件只读尾部 32MB；单轮上限 50 000 字并给 `truncated`（只在极端长的回复上触发，正常回复完整返回）。摘要里的回复与执行流的 `text` 事件按 Markdown 渲染（标题 / 加粗 / 列表 / 代码块 / 行内代码 / 表格 / 引用 / 链接；由控制台页面自带的 `mdToHtml` 完成，无第三方库，先整体 HTML 转义再做替换，只有 `http(s)` 链接会变成可点击链接），`text` 事件也不再按 2000 字截断；摘要标题里的 prompt 过长时点一下可在「截断 ↔ 完整」间切换。会话 tab 的两个列表每行右侧 44×44 图标按钮 → 摘要视图（`#seSummary`，新→旧 + 「内容来自本地会话文件」note），无 status 的轮次不渲染徽标；返回按钮与 `tg.BackButton` 回到来源分段；摘要打开时列表轮询暂停 |

**双向同步（2026-12-17 实测）**：Bot 发起的任务本来就落进 Claude 的 transcript（`~/.claude/projects/<slug>/<sid>.jsonl`），
本地 `claude --resume` 能看到（实测 `listSessions(dir=miniapp-smoke-76568)` 里列得出 bot 起的会话 `85a8de60`，
标题「测试只回复OK指令」）；反过来本地起的会话在 App 的「引擎会话」列表 + 摘要视图也能看到。
**dsh 也读本地会话文件（2026-12-17 追加）**：`src/dsh/transcript.ts` 读 `$DSH_HOME/sessions/<编码cwd>/<sessionId>/session.vN.jsonl(.zstd)`
（复用 `decodeSessionLog` 多 frame zstd 解码），只认 `user/message` 且 `data.source.kind === "user"` 开新轮
（`runtime-context` / `time-context` / `skill-catalog` / `tool-jobs` / `agent-message` / `plugin:dsh-client-auto-continue` 等
合成来源全部忽略），assistant 只取 `assistant/message` → `data.message.content` 里 `type === "text"` 的块
（`reasoning`、`tool_use` 丢弃）；按 `seq` 排序；sessionId 允许裸 UUID 或 `session-<uuid>`（正则校验，防路径穿越）；
>32MB 的日志直接返回 null（压缩文件不能截尾解）。`/summary` 现在按「chat 绑定的引擎」挑读取器：
`dsh` → dsh reader，其余 → Claude reader（opencode / agy 没有专属 reader，找不到文件就回退 audit）。
实测：`session-1c72060b…` 读出 5 轮真实问答、`session-ccd20cc7…`（绑定切 dsh 后走 `/summary`）返回
`source: "transcript"`，测试后绑定已还原为 `claude` + 原 sessionId。
其它引擎（opencode / agy）暂未读各自的会话文件，仍走 audit。

验收（2026-12-17）：
- 门禁：`typecheck` 0 错 / `npm test` **533 pass 0 fail**（521 → +12）/ `docs:check` 4 pass
- 公网真实数据：`/usage?days=7` → `scope: bot`、今日 1 任务 $0.095、daily 1 天、byEngine/byModel、
  tools 前 5（Bash 205 / Read 128 / Edit 99…）；`/conversations` → 20 条会话（`noSessionTasks: 234`）；
  `/conversation?sessionId=…` → 该 session 的 turn（claude / od/deepseek-v4.1-flash / 29.8s / $0.095 /
  18,413 tok / ctx 2%），`tasks/trace` 3 条事件；缺 sessionId → 400
- cron CRUD 真跑：非法表达式 → 400；`0 0 29 2 *`（只在闰年 2/29 触发，安全）新建 → 列表 +1 → 停用 →
  启用 → 删除 → 回到原有 1 条（Boss 那条 disabled 的 `0 2 * * *` 未被动过）；未知 id toggle/delete → 404
- 浏览器（注入 stub）：总览用量卡、会话「对话记录」列表 → 时间线 → 展开执行过程（渲染出
  `init`/`status`/`text` 事件）、任务页定时任务区块（列表 + 输入框 + 添加）都正常

**修掉的两个前端缺陷**（浏览器验收发现，已修）：① 时间线里「展开执行过程」的内容 div 从未挂到 DOM
（点了没反应）；② 「工具 (次数)」每行挂着 `$0.0000`（给 `section()` 加了 `showCost` 参数）。

**未验证 / 注意**：用量柱状图只做了纯 CSS 高度，真机视觉未看；cron 新建的任务只验了增删改，没等到真的
触发一次（下次触发要等 `0 2 * * *` 那条）；lazy 的 `read tcp` 502 偶发（隧道日志 3 次，均与 bot 停服窗口
或页面刷新中断请求重合）。

### 5.8 界面视觉升级（2026-12-17）

按 `frontend-design` 技能重做了 `app.html` 的视觉层（只动这一个文件，362 增 / 182 删）：

- **图标体系**：emoji 全部换掉 → 25 个内联 `<symbol id="ic-…">` 的 SVG 精灵 + `<use href="#ic-…">`
  （`stroke="currentColor"` 1.8 线宽、24×24 viewBox）。覆盖 6 个 tab、刷新、返回、新建、发送、停止、删除、
  开关、展开箭头、状态徽标（done/error/aborted/running）、空态（empty/clock/folder/chat/calendar）等。
  页面里除 `telegram-web-app.js` 外零外链。
- **排版**：统一 type scale；数字（成本/tokens/耗时/条数/short id）走等宽 + `tabular-nums`；每个 tab 加
  页面标题 + 状态副标题；状态徽标统一（完成/出错/已中止/运行中）；空态/骨架屏/错误横幅统一；按钮 `:active`
  反馈 + `prefers-reduced-motion` 关动画；底部 tab 栏 sticky + `env(safe-area-inset-bottom)`。
- **行为不变**：所有元素 id / `data-tab` / 接口路径 & 请求方式、2 秒轮询、401 停轮询、`showConfirm`、
  `tg.BackButton`、`/usage` 30 秒节流、trace 展开 — 全部保留（`npm test` 533 pass 不变）。

验收（2026-12-17，真浏览器 + 手机视口 390×844 + 注入 WebApp stub）：
- 6 个 tab 全部渲染正常、无横向溢出（`scrollWidth === innerWidth`）、滚动到底部不被 tab 栏遮挡
  （最后一行 bottom 311 < nav top 405）
- 浏览器验收抓到并修掉 3 个缺陷：① `renderRecent()` 里 `details` 没 `appendChild` → 「最近任务」永远空白
  （接口返回 20 条，DOM `#tkRecent` 为空）；② `textarea` 默认 `resize:vertical` 露出一块拖拽手柄 → `resize:none`；
  ③ 「运行中」与「队列」空态共用 `ic-empty` → 改成 `ic-running` / `ic-clock`
- 门禁：typecheck 0 错 / test 533 pass 0 fail / docs:check 4 pass

**已知小瑕疵（未处理）**：引擎·模型 tab 的图标线条比其他图标略复杂；信息行行距偏紧凑；柱状图的具体数值
仍只在 `title`（悬停/长按）里；未在真机 Telegram 上看过深浅两套主题。

### 5.9 任务详情可读化 + 项目页改版（2026-12-18）

只改 `app.html`，接口不变：

- **执行过程**：`renderTrace` 不再逐条打印事件 JSON。只显示 `text`（Markdown 正文）；中间的 `thinking` / `tool` 合并成默认收起的
  「中间过程 · N 步（工具 X 次，思考 Y 次）」折叠组，`status` / `init` / `todos` 与 `toolResult` 内容不再展示。
  最后一段中间过程默认展开（实时执行流看得到正在做什么）。纯逻辑在 `traceDigest(events)`。
- **项目页**：卡片顺序改为 新建项目 → 项目 → 按目录绑定；项目列表每项可展开折叠（当前项目默认展开，
  展开状态在刷新后保持）；绑定改为下拉选择项目目录（`#selBind`，取代手输 `#inpBind`）。

验收：`node -e` 语法检查通过、`traceDigest` 实跑确认；typecheck / test / docs:check 全绿。
未在真机 Telegram 上看过实际视觉效果。

---

## 6. 实施阶段与验收口径

| 阶段 | 内容 | 验收（必须真看到） |
|---|---|---|
| 0（~0.5h） | 定 hostname；配 cloudflared 路径白名单；`/app` 先返回一行 "hello" | `curl https://<host>/admin/api/status` → 404/403；`curl https://<host>/app` → 200 |
| 1（~0.5d） | `auth.ts` + 单测；`/miniapp/api/state|engine|model|project|session` | `npm run typecheck && npm test && npm run docs:check` 全绿；伪造 initData → 401，真实 initData → 200 |
| 2（~1d） | `app.html` 骨架 + P0 的 1–5；菜单按钮 + `/app` 命令 | 手机真机：Mini App 里切引擎后，Telegram 里发 `/engine` 显示已同步（同一份 store） |
| 3（~1d） | P0 的 6–8（运行中任务 + 队列 + 历史 trace） | 启动一个长任务，Mini App 里能看到实时执行流并能中止；队列/等待原因显示正确 |
| 4（按需） | P1 的 9–14 | 逐项按上表验收 |

---

## 7. Boss 决策（2026-12-16）

1. **hostname**：`cobot.zaneven.com`（Cloudflare 托管 DNS，新建隧道 `cobot` + 路径白名单 ingress）。
2. **首版范围**：只做 **P0**（看 + 切换 + 任务/队列/实时 trace），Composer 与审批中心留给下一轮。
3. **入口**：`default` 与 `bot2` **都挂**菜单按钮（同一 URL，靠 initData 试签区分 bot 身份）。

配置项：`config.yaml` 新增
```yaml
miniapp:
  enabled: true
  baseUrl: https://cobot.zaneven.com   # 留空 = 不启用（不挂菜单按钮、/app 提示未配置）
```
env 覆盖：`COBOT_MINIAPP_URL`。
