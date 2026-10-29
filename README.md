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
- **首页录入区编排**：每板块可配 0-8 个常驻**快速录入卡**（设置页 → 板块 → 数字），直接在卡里填题名/描述/URL/靶机、拖附件，回车或点「录入」即建题并上传，卡自动清空重用；板块可一键隐藏/恢复（设置页 👁）。
- **主题**：顶栏按钮三态切换——跟随系统（默认）/ 浅色 / 深色，终端区恒为深底。
- **录入**：题名即建 `tasks/<题名>/`；描述、URL、自定义字段（如靶机地址）随手填；附件拖进卡片 / 点击选择 / 聚焦后 Ctrl+V 粘贴截图，流式落盘。支持**连续录入**（回车提交、录完不清空）与**批量粘贴导入**（每行一题 `题名 | 描述 | URL`，重名行自动保留待改）。
- **模板**：全局约定 + 每题型多变体（如「默认解题 / 仅本地分析」），`{{题名}} {{描述}} {{附件清单}} {{target}}` 等占位符合成完整提示词，设置页可编辑。
- **派发**：一键建 zcode 会话（create → subscribe → setModel → setMode → send），并发闸（running 占槽 FIFO 排队），模型/模式按卡片可覆盖。桌面端任务列表实时出现该会话（indexer 直写）。
- **实时指挥**：SSE 推送文本增量进卡片终端（环形缓冲 + session.log 全量落盘，回合中即时落盘）；flag 双通道检测——`FLAG: <内容>` 专用行自动判定 solved（金色横幅 + 终端整行金色 + 提示音），裸 `flag{...}` 正则命中终端内金色 mark 提示；随时续喂一句话（idle/solved 卡片同会话继续）。卡片「动态」面板展示最近事件时间线。
- **靶机受限工作流**：先用「仅本地分析」变体离线解题，靶机上线后续喂地址，同会话带着上下文接着打。
- **自愈**：重启对账（活会话恢复跟踪，死会话标记 interrupted）；app-server 崩溃自动重启，队列自动续派。

## 状态机

`draft → queued → running ⇄ idle → solved`；任意时刻可 `failed`（手动停止）/ `interrupted`（会话消亡）。
running 占并发槽；idle/solved/failed/interrupted 不占；续喂不受闸限制。

## 安全红线

- ⚠ **不要把 7891 暴露到公网**。无 HTTPS，token 是唯一防线，仅供内网 CTF 场景。
- indexer 只允许触碰自己创建的 `sess_` 前缀行；写前备份到 `data/index-backups/`。
- ⚠ SQLite 的 `LIKE 'sess_%'` 中 `_` 是通配符，会连 `session_` 原生行一起命中——前缀过滤必须用 `substr(task_id,1,5)='sess_'`（2026-10-29 事故教训，已写进 console.js 注释）。

## 目录

```
console.js        服务端全部逻辑（单文件零依赖）
console.html      前端页面（原生 JS，无构建）
data/             运行时状态 + 索引备份（勿提交 git）
tasks/<题名>/      附件 + meta.json + session.log（Agent 的解题现场）
docs/             设计文档 console-design.md + 协议实测 zcode-integration.md
probe/            已验证探针（事件捕获/SQLite 写库/API 冒烟/E2E/重启恢复）
```

## probe 说明（可执行验证脚本）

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
- 派发后模型真正开始输出有 ~14s 延迟（建连+排队），属正常。
- 反向请求自动应答：`session/requestRuntimePreferences` 回 `{nativeSearchEnhancementsEnabled:false}`，其余回 `{}`。
