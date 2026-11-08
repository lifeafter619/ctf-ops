# CTF OPS —— zcode 调度台

拿到 CTF 题目后，用最快的路径把题目信息分发给 zcode Agent 开跑，并在同一个页面里实时指挥。

```
浏览器（console.html · 原生 JS 单页）
   │  REST(JSON) + 单条 SSE 流
   ▼
console.js（Node ≥ 24，零 npm 依赖，监听 0.0.0.0:7891）
   ├─ zcclient：常驻子进程 node zcode.cjs app-server（stdio 行 JSON）
   ├─ indexer：node:sqlite 直写桌面端任务索引（tasks-index.sqlite）
   ├─ upload：附件流式落盘 tasks/<题名>/
   └─ zcode 远程项目：SSH 桥接远端 zcode 原生会话与项目身份
```

## 快速开始

```bash
node console.js        # 或双击仓库根的「启动控制台.cmd」
```

1. **启动**：无需 `npm install`（零依赖）。启动日志会打印带 token 的访问地址（本机 + 局域网），浏览器打开即用。
2. **前置**：`D:/Zcode/resources/glm/zcode.cjs` 存在且 zcode 桌面版已登录（路径可在设置页改）。
3. **用起来**：首页录入题目（题名/描述/URL/靶机 + 附件拖拽）→ 点派发 → 卡片终端实时看输出 → Agent 验旗后输出 `FLAG: <内容>`，卡片自动标 solved。

当前以本机 zcode 为默认，保留 zcode 原生 remote 项目。自建 SSH Claude/Codex 的选择入口、派发、续喂、后台调度和探活已暂停；代码、旧配置和历史记录保留，保存设置不会删除它们。更新代码后重启控制台生效。

完整操作说明（配置项、批量录入、靶机受限工作流、故障排查）见 **[操作手册](docs/usage.md)**。

⚠ 两条最重要的使用红线：

- **不要把 7891 暴露到公网**（无 HTTPS，token 是唯一防线，仅供内网）。
- **图片附件模型看不到像素**（协议限制，Agent 只能慢速 OCR 降级）——flag 与关键信息务必直接贴进描述文本。

## 功能一览

- **板块** = 题型（Web/Misc/Pwn/Crypto/Reverse/Forensics，可增删改 + 自定义表单字段 + 0–8 个快速录入卡）。
- **录入**：单题 / 连续录入 / 批量粘贴（`题名 | 描述 | URL` 每行一题）；附件拖拽、点击选择、`Ctrl+V` 粘贴截图，流式落盘。
- **派发**：一键建 zcode 会话，模型连通性预检；并发闸（默认 4）FIFO 排队；板块列头「▶▶」批量派发草稿；**单题单会话**，桌面端同权可见可接手。
- **逐题选项目**：单题、快速录入和批量导入均可选择 `local-ctf` / `remote-ctf`；卡片始终显示归属与题目录。远端 zcode 会话归属真实远程项目，支持同会话续喂；新题放在所选项目的 `tasks/` 下。
- **实时指挥**：SSE 推流进卡片终端，随时续喂一句话（idle/solved 同会话继续，不受闸限制）；「动态」面板看事件时间线；断线自动重连并按偏移补回输出。
- **flag 双通道**：`FLAG: <内容>` 独占一行 = Agent 已验旗 → 自动 solved（金色横幅 + 提示音）；`CANDIDATE:` 仅提示疑似；裸 `flag{...}` 正则命中金色标记。
- **自动收尾**：验旗回合自然结束后可自动向同一会话续喂 WP 指令（默认开启，可关），WP 落题目录、不重扫不搬动已有工件。
- **靶机受限工作流**：「仅本地分析」变体先离线解题，靶机上线后续喂地址，同会话接着打。
- **查找与整理**：`Ctrl+K` 全字段搜索 + 状态筛选；题目转移板块保留目录/附件/会话/字段；改名、删除（默认保留解题现场目录）。
- **自愈**：重启对账（活会话恢复跟踪，死会话标 interrupted）；app-server 崩溃自动重启，队列自动续派。
- **zcode 远程项目**：附件自动推送、产物回收至 `artifacts/remote-<执行器>/`，通过 `session/resume` 延续远端原生会话。独立并发池与探活只服务启用的 zcode 项目。见 **[远程项目与保留的旧实现](docs/remote-executors.md)**。
- **Agent 大脑**：仓库根 `AGENTS.md`（路由大脑，派发会话自动加载）+ `brain/`（决策协议/分类深水区/技术类比记忆/工具脚本），见 `docs/agent-brain.md`。

状态机速查：`draft → queued → running ⇄ idle → solved`，任意时刻可 `failed` / `interrupted`。

## 目录

```
console.js        服务端全部逻辑（单文件零依赖）
console.html      前端页面（原生 JS，无构建）
AGENTS.md         派发 Agent 的路由大脑（常驻硬规则 + 标准流程）
brain/            Agent 按需知识库：prompt-modules(root+分类) / memory / tools
data/             运行时状态 + 索引备份（勿提交 git）
tasks/<题名>/      附件 + meta.json + session.log（Agent 的解题现场）
docs/             全部文档（见下表）
probe/            已验证探针（事件捕获/SQLite 写库/API 冒烟/E2E/重启恢复）
启动控制台.cmd      Windows 双击启动
```

## 文档索引

| 文档 | 内容 |
|---|---|
| [docs/usage.md](docs/usage.md) | **操作手册**：启动、配置、录入、派发、指挥、收尾、故障排查 |
| [docs/internals.md](docs/internals.md) | **实现内幕**：状态机、并发闸、日志、竞态防护、内存上限、安全边界 |
| [docs/remote-executors.md](docs/remote-executors.md) | **远程执行器**：SSH + Claude Code/Codex 接入、部署清单、协议形状、故障排查 |
| [docs/console-design.md](docs/console-design.md) | 最初设计蓝图（含实现时确认的协议细节） |
| [docs/zcode-integration.md](docs/zcode-integration.md) | app-server 协议、远程身份、桌面恢复条件与验证范围 |
| [docs/agent-brain.md](docs/agent-brain.md) | brain/ 从旧框架移植的映射与接入机制 |
| [docs/tool-inventory.md](docs/tool-inventory.md) | 本机 CTF 工具环境盘点与补装建议 |
| [docs/audit-2026-11-02.md](docs/audit-2026-11-02.md) · [11-03](docs/audit-2026-11-03.md) · [11-05](docs/audit-2026-11-05.md) · [内存专项](docs/audit-memory-2026-11-05.md) | 历轮审计与修复记录 |
| [docs/audit-2026-11-08.md](docs/audit-2026-11-08.md) | 本轮审计：远程会话恢复、标题同步、状态误判、界面竞态与实机验收 |
| [docs/audit-2026-11-08-zcode-focus.md](docs/audit-2026-11-08-zcode-focus.md) | 后续完整审计：停止/旧队列兼容、续喂配置、目录隔离、表单草稿，以及暂停自建 Claude/Codex |

## 回归验证（probe）

安全的本地回归检查（零 npm 依赖，不调用真实模型，不修改桌面端数据）：

```powershell
node --check console.js
node --test probe/regression-test.cjs probe/brain-check.cjs
node --expose-gc probe/memory-check.cjs
```

- `regression-test.cjs`：REST、调度并发、RPC 断开、状态与日志重试、流式候选/确认协议、模板升级、附件身份与路径边界、自定义字段合并、SQLite 写入范围。
- `brain-check.cjs`：模块引用、验旗工具契约、native 环境巡检。
- `memory-check.cjs`：隔离进程 + 显式 GC，检查环形缓冲、flag 窗口、日志截断/重试及 RPC 剩余行的保留内存。
- 浏览器回归：`node probe/ui-check-run.cjs`（零依赖驱动自起服务，跑 `ui-check.js` 与 `ui-audit-check.cjs`，覆盖 320–1920px 布局/主题/竞态/令牌/终端内存上限，截图写 `output/playwright/`）。

需要真实 app-server 的协议诊断（不属于自动回归）：

| 脚本 | 用途 |
|---|---|
| `capture-sub2.cjs` | 带 deliveryKind 的事件订阅与文本增量捕获 |
| `brain-load-test.cjs` | 验证会话自动加载根规则，调用一次真实模型回合 |
| `model-probe.cjs` | 捕获运行时模型及推理等级清单 |
| `resume-desktop-surface.cjs` | 用指定 sessionId 检查桌面方式恢复会话 |
| `stop-idle-probe.cjs` | 检查空闲会话停止接口的响应 |

## 实测协议要点（细节见 docs/zcode-integration.md）

- 文本增量必须先 `session/subscribe {sessionId, deliveryKind:"desktop-continuous"}`，随后 `session/event` 通知携带 `model.streaming {kind:"text_delta", delta}`；不订阅收不到任何文本。
- 回合边界三信号（任一即可，需去重）：`turn.completed` / `operation-event kind=turn-completed` / `state.updated reason=prompt_completed`。
- `FLAG:` 按完整行识别；最后一行没有换行时在回合结束时补齐检测。控制台信任 `FLAG:` 为 Agent 的验旗声明，不独立核验。
- 文本 SSE 带 `sessionId`、`streamId`、`offset`，配对用于断线恢复；偏移按 JavaScript 字符串长度计数。
- 派发后模型真正开始输出有 ~14s 延迟（建连+排队），属正常。
- 反向请求自动应答：`session/requestRuntimePreferences` 回 `{nativeSearchEnhancementsEnabled:false}`，其余回 `{}`。
- ⚠ SQLite 的 `LIKE 'sess_%'` 中 `_` 是通配符，前缀过滤必须用 `substr(task_id,1,5)='sess_'`（2026-10-29 事故教训）。
