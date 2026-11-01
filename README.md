# CTF OPS —— zcode 调度台

拿到 CTF 题目后，用最快的路径把题目信息分发给 zcode Agent 开跑，并在同一个页面里实时指挥。

```
浏览器（console.html · 原生 JS 单页）
   │  REST(JSON) + 单条 SSE 流
   ▼
console.js（Node ≥ 24，零 npm 依赖，监听 0.0.0.0:7891）
   ├─ zcclient：常驻子进程 node zcode.cjs app-server（stdio 行 JSON）
   ├─ indexer：node:sqlite 直写桌面端任务索引（tasks-index.sqlite）
   └─ upload：附件流式落盘 tasks/<题名>/
```

## 快速开始

```bash
node console.js
```

启动日志会打印带 token 的访问地址（本机 + 局域网），浏览器打开即用。首次访问输入 token。

- 前置要求：`D:/Zcode/resources/glm/zcode.cjs` 存在且桌面版已登录（路径可在设置页改）。
- 运行时状态在 `data/`（config/boards/challenges/templates 首启自动生成），题目现场在 `tasks/<题名>/`。

## 功能

- **板块** = 题型（Web/Misc/Pwn/Crypto/Reverse/Forensics，可在设置页增删改 + 自定义表单字段）。
- **查找题目**：按题名、描述、地址、自定义字段、附件名或 flag 搜索，可叠加状态筛选；`Ctrl+K` 聚焦搜索，清除后恢复全部卡片。筛选期间仍接收并保留实时输出，手动隐藏的板块保持隐藏。
- **整理题目**：在题目详情的「所属板块」中转移，保留目录、附件、会话和已有字段值，模板切换到目标板块默认变体。目标板块缺少必填值时提示补填；回合、排队、派发或上传进行中暂不可转移。设置页可用「上移 / 下移」调整板块顺序。
- **首页录入区编排**：每板块可配 0-8 个常驻**快速录入卡**（设置页 → 板块 → 数字），直接在卡里填题名/描述/URL/靶机、拖附件，回车或点「录入」即建题并上传，卡自动清空重用；板块可一键隐藏/恢复（设置页 👁）。
- **主题**：顶栏按钮三态切换——跟随系统（默认）/ 浅色 / 深色，终端区恒为深底。
- **布局**：板块按窗口宽度自动分列，窄屏纵向排列；顶栏操作自动换行。按钮、输入框和设置抽屉统一尺寸与主题颜色，支持键盘焦点和减少动画。
- **录入**：题名即建 `tasks/<题名>/`；描述、URL、自定义字段（如靶机地址）随手填；附件拖进卡片 / 点击选择 / 聚焦后 Ctrl+V 粘贴截图，流式落盘。支持**连续录入**（回车提交、录完不清空）与**批量粘贴导入**（每行一题 `题名 | 描述 | URL`，重名行自动保留待改）。
- **模板**：全局约定 + 每题型多变体（如「默认解题 / 仅本地分析」），`{{题名}} {{描述}} {{附件清单}} {{target}}` 等占位符合成完整提示词，设置页可编辑。
- **Agent 大脑**：仓库根 `AGENTS.md`（路由大脑，派发会话自动加载）+ `brain/`（决策协议/分类深水区/技术类比记忆/工具脚本），自旧 CTF Agent 框架移植，见 `docs/agent-brain.md`；工具环境盘点见 `docs/tool-inventory.md`。
- **派发**：一键建 zcode 会话（create → subscribe / setModel / setMode 三路并行 → send），并发闸（running 占槽 FIFO 排队），模型/模式按卡片可覆盖；模型连通性预检结果 60 秒缓存，批量逐题派发不重复等待。板块列头「▶▶」一键派发该板块全部草稿（闸自动排队）。**单题单会话**：每道题同一时刻只有一个活跃会话，便于桌面版管理。
- **会话内工作流**（出厂全局模板，可编辑）：初步分析（≤5 分钟）→ Agent 用子 Agent 并行两路——情报检索路查 writeup 原型题（要点落 `tasks/<题名>/intel.md`，绝不检索 flag 原文）+ 解题主路直接开打 → flag 一出现立即单独一行 `FLAG: <内容>` 输出（控制台实时检测，立刻通知提交）→ 回合结束前整理产物。
- **flag 后自动收尾**：flag 确认且回合自然结束后，自动向同一会话续喂收尾指令——写 `tasks/<题名>/writeup.md`（思路/关键步骤/flag）+ 整理 exp/payload 脚本，防重复、重新派发自动重置。桌面端任务列表实时出现该会话（indexer 直写）。
- **实时指挥**：SSE 推送文本增量进卡片终端（环形缓冲 + session.log 全量落盘，回合中即时落盘）；flag 双通道检测——`FLAG: <内容>` 专用行自动判定 solved（金色横幅 + 终端整行金色 + 提示音），裸 `flag{...}` 正则命中终端内金色 mark 提示；随时续喂一句话（idle/solved 卡片同会话继续）。卡片「动态」面板展示最近事件时间线。
- **日志与附件**：重启后从磁盘恢复最近的日志；终端栏可下载完整日志，点击附件名可下载原文件。下载由浏览器直接流式保存，校验当前令牌和实际文件路径。单题日志读取异常会显示提示，并在修复后恢复，其他题目与队列继续工作。
- **靶机受限工作流**：先用「仅本地分析」变体离线解题，靶机上线后续喂地址，同会话带着上下文接着打。
- **自愈**：重启对账（活会话恢复跟踪，死会话标记 interrupted）；app-server 崩溃自动重启，队列自动续派。

## 状态机

`draft → queued → running ⇄ idle → solved`；任意时刻可 `failed`（手动停止）/ `interrupted`（会话消亡）。
初始化和实际运行中的回合占并发槽；输出 flag 后回合尚未结束时仍占槽。回合结束后的 idle/solved/failed/interrupted 不占；续喂不受闸限制。

附件上传完成后再派发；派发初始化或排队期间暂停上传，避免附件漏入提示词。上传中断会保留原附件。`meta.json`、`session.log` 与 Windows 保留文件名不能作为附件名。

## 安全红线

- ⚠ **不要把 7891 暴露到公网**。无 HTTPS，token 是唯一防线，仅供内网 CTF 场景。
- indexer 只允许触碰自己创建的 `sess_` 前缀行；写前备份到 `data/index-backups/`（30 秒内连续写入复用同一快照——索引行可由 challenges.json 重建，快照只作兜底，避免高并发回合切换时反复全量 VACUUM）。
- 访问令牌使用常数时间比较（先哈希定长再 `timingSafeEqual`）；SSE 单客户端写缓冲超 4MB 自动断开（半死连接不触发 close，靠此兜底）；页面响应带 `X-Frame-Options: DENY` 与 `Referrer-Policy: no-referrer`，防点击劫持与令牌经引用头外泄。
- 索引备份使用 SQLite `VACUUM INTO` 创建含已提交 WAL 数据的完整快照；备份失败时跳过索引写入。损坏的运行数据会明确报错并停止启动，避免用空状态覆盖。未捕获异常会先同步落盘全部状态再退出，防丢防抖窗口内的数据。
- ⚠ SQLite 的 `LIKE 'sess_%'` 中 `_` 是通配符，会连 `session_` 原生行一起命中——前缀过滤必须用 `substr(task_id,1,5)='sess_'`（2026-10-29 事故教训，已写进 console.js 注释）。

## 目录

```
console.js        服务端全部逻辑（单文件零依赖）
console.html      前端页面（原生 JS，无构建）
AGENTS.md         派发 Agent 的路由大脑（常驻硬规则 + 标准流程）
brain/            Agent 按需知识库：prompt-modules(root+分类) / memory / tools
data/             运行时状态 + 索引备份（勿提交 git）
tasks/<题名>/      附件 + meta.json + session.log（Agent 的解题现场）
docs/             设计文档 console-design.md + 协议实测 zcode-integration.md + agent-brain.md + tool-inventory.md
probe/            已验证探针（事件捕获/SQLite 写库/API 冒烟/E2E/重启恢复）
```

## probe 说明（可执行验证脚本）

安全的本地回归检查（零 npm 依赖，不调用真实模型，不修改桌面端数据）：

```powershell
node --check console.js
node --test probe/regression-test.cjs
```

`regression-test.cjs` 在临时目录验证 REST、任务调度、流式 flag、失败恢复、题目转移、日志恢复、下载鉴权及路径边界、附件原子替换和 SQLite 写入范围。`ui-check.js` 是 Playwright 浏览器回归函数，可通过 `browser_run_code_unsafe` 的 `filename` 参数运行；拦截所有 API，检查搜索、转移、排序、下载、320–1920px 布局、主题对比度、终端增量、焦点和设置按钮，截图写入 `output/playwright/`。

下列原有探针涉及真实会话或桌面端索引，按需单独运行：

| 脚本 | 用途 |
|---|---|
| `sqlite-write-test.cjs` | node:sqlite 直写索引库验证（备份保护下插删） |
| `capture-events.cjs` / `capture-sub2.cjs` | app-server 事件形状捕获（文本增量/回合边界/订阅机制） |
| `api-smoke.cjs` | REST API 冒烟（CRUD/上传/改名跟随） |
| `e2e-test.cjs` | 端到端：派发→SSE→flag→solved→续喂→索引标题 |
| `restart-test.cjs` | 运行中重启 console.js 的对账恢复 |

## 实测协议要点（细节见 docs/zcode-integration.md）

- ⚠ **图片附件无法被模型直读**：app-server 环境下 Read 工具对图片只返回 CDN URL，模型看不到像素。Agent 会自行降级（元数据/OCR），慢且不稳。**flag 与关键信息务必直接贴进描述文本**（UI 已有引导文案，出厂模板已含 OCR 降级约定）。

- 文本增量必须先 `session/subscribe {sessionId, deliveryKind:"desktop-continuous"}`，随后 `session/event` 通知携带 `model.streaming {kind:"text_delta", delta}`；不订阅收不到任何文本。
- 回合边界三信号（任一即可，需去重）：`turn.completed` / `operation-event kind=turn-completed` / `state.updated reason=prompt_completed`。
- `FLAG:` 按完整行识别；最后一行没有换行时，在回合结束时补齐检测，避免流式分块把 flag 截断。
- 派发后模型真正开始输出有 ~14s 延迟（建连+排队），属正常。
- 反向请求自动应答：`session/requestRuntimePreferences` 回 `{nativeSearchEnhancementsEnabled:false}`，其余回 `{}`。
