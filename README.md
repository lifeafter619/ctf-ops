# CTF OPS —— zcode 调度台

拿到 CTF 题目后，用最快的路径把题目信息分发给 zcode Agent 开跑，并在同一个页面里实时指挥。

```
浏览器（console.html + web/ · 原生 JS 单页）
   │  REST(JSON) + 单条 SSE 流
   ▼
console.js → server/（Node ≥ 24，零 npm 依赖，监听 0.0.0.0:7891）
   ├─ desktop-client：经本机调试端口连接 zcode 原生会话服务
   ├─ 原生会话与任务服务：保存对话、工具历史并同步标题
   ├─ upload：附件流式落盘 tasks/<题名>/
   └─ zcode 远程项目：通过桌面已打开的远程项目服务派发，SSH 同步题目文件
```

## 快速开始

```bash
powershell -NoProfile -File start-console.ps1  # 或双击「启动控制台.cmd」
```

1. **启动**：无需 `npm install`（零依赖）。启动窗口只打印带 token 的本机访问地址和必要状态，浏览器打开即用。
2. **前置**：zcode 桌面版已登录；启动器会启用仅本机的 `9231` 调试端口。若桌面版已经在运行但未启用该端口，完成当前工作并退出后重新运行启动器。
3. **用起来**：在 CTF 平台逐条复制题名、描述、提示、靶机，回到左侧录入台逐条 `Ctrl+V`（粘贴后光标自动跳下一栏），附件拖到页面任意空白处 → `Enter` 创建并开跑 → 右侧题目列表实时显示输出，人工确认候选 flag（可一键复制去平台提交）。

当前以本机 zcode 为默认，保留 zcode 原生 remote 项目。自建 SSH Claude/Codex 的选择入口、派发、续喂、后台调度和探活已暂停；代码、旧配置和历史记录保留，保存设置不会删除它们。更新代码后重启控制台生效。

完整操作说明（配置项、批量录入、靶机受限工作流、故障排查）见 **[操作手册](docs/usage.md)**。

⚠ 两条最重要的使用红线：

- **不要把 7891 暴露到公网**（无 HTTPS，token 是唯一防线，仅供内网）。
- **图片题建议同时提供关键文字**：图片读取能力取决于当前运行时；不可读时 Agent 会说明限制并使用已有 OCR。

## 功能一览

- **板块** = 题型（Web/Misc/Pwn/Crypto/Reverse/Forensics，可增删改、隐藏、排序 + 自定义表单字段）。
- **录入台 + 题目列表并排**：宽屏（≥1000px）左侧常驻单一录入台、右侧按方向分组显示已建题目，无需切换；窄屏用两个标签切换且保留草稿、附件和终端。
- **为复制粘贴优化的录入**：字段顺序 = 复制顺序（题名 → 描述 → 提示 → 靶机/自定义字段 → 附件）；空栏粘贴后自动跳下一栏，`Enter` 创建并开跑，`Ctrl+Enter` 下一栏，`Shift+Enter` 换行，`Ctrl+S` 仅保存，`Alt+数字` 切换题型。设置 → 派发支持按键录制与保存。焦点不在输入框时粘贴会填入第一个空栏；附件拖到页面任意空白处、或粘贴截图即加入。保存与上传完成即清空放行下一题，派发在后台进行；失败保留草稿，重试复用已建题目。项目、解题方式和模型保留给下一题。
- **派发**：一键建 zcode 会话，由原生模型配置和发送校验可用性，不额外生成预检回复；并发闸（默认 4）FIFO 排队；板块列头「▶▶」批量派发草稿；**单题单会话**，桌面端同权可见可接手。
- **逐题选项目**：录入台和批量导入均可选择 `local-ctf` / `remote-ctf`；卡片始终显示归属与题目录。远端 zcode 会话归属真实远程项目，支持同会话续喂；新题放在所选项目的 `tasks/` 下。
- **实时指挥**：SSE 推流进卡片终端，随时续喂一句话（idle/solved 同会话继续，受执行器并发上限约束）；已热会话的续喂与桌面输入框一样只有一次原生调用，回车即清空输入框并保持焦点，失败放回原文；「动态」面板看事件时间线；断线自动重连并按偏移补回输出。
- **免配置的 flag 识别**：任意「前缀{...}」自动识别（比赛 flag 头未知也能用，含 `DASCTF{...}`、`0xGame{...}` 这类），`FLAG:` 行兼容 markdown/全角冒号/带空格取值；设置 → 常用 里把已支持的格式全列成标签，输入样例立刻判断认不认，回车即加即存。代码片段（CSS、结构体、压缩 JS）不误报。
- **候选结果与人工判定**：支持多个 flag 格式及候选置信度排序；`FLAG:` / `CANDIDATE:` 都进入待确认（浏览器标签标题显示待确认数），候选与已确认 flag 均可一键复制（局域网 http 下自动回退），人工点正确才标 solved，点错误在原会话继续。
- **自动收尾与计时**：正确判定后按设置向同一会话发送 WP 指令；只累计实际解题时间。送达不确定时可核对原会话记录或明确重试。
- **靶机受限工作流**：「仅本地分析」变体先离线解题，靶机上线后续喂地址，同会话接着打。
- **查找与整理**：`Ctrl+K` 全字段搜索 + 状态/比赛筛选；题目可设置所属比赛，支持单题或整场比赛归档、恢复；归档从首页隐藏并保留现场和会话。题目转移板块保留目录/附件/会话/字段；改名、删除（默认保留解题现场目录）。
- **同名题与导出 WP**：不同比赛可以有同名题，题目录撞名自动加 `(2)`；同一场比赛里重名则题名也加 `(2)`。顶栏「导出 WP」把当前比赛里已确认 flag 的题目的 writeup 汇总到 `exports/<比赛名>-wp/`，可整场、按方向或逐题勾选分批导出。
- **比赛入口与 MCP**：打开页面先选择或新建比赛，之后建题默认归入；`mcp-server.cjs` 的 37 个工具与页面功能对齐——看比赛与题目全貌、推题改题（改完可顺手续喂）、随时换模型与思考强度、派发（可批量）、打断/续喂/一键续跑、读取运行状态和解题输出、预览派发提示词、判定 flag、归档删除、附件、板块/提示词/配置；上层编排 Agent 可用 `import_challenges` 把比赛平台的题目幂等同步进来（`platformId` 对账、附件可直接给下载链接），用 `wait_for_events` 等新动态。「设置 → 接入」可一键导入 Claude Code、Codex 和 cc-switch，见操作手册第 9 节。
- **理论题模式**：顶栏「CTF | 理论题」切换，两边数据互不相干。理论题不进题目列表、不占解题并发：`Ctrl+V` 粘贴题目文字或截图、可继续编辑，`Enter` 直接发给模型接口，答案回显在输入框下方；单选、多选、判断、填空、简答的题型从模型回复自动识别，不用选。按比赛分组（与 CTF 比赛各管各的）。带 API Key 的渠道直连模型接口，Start Plan 等账号渠道经已连接的 zcode 桌面作答；每个模型可选的思考档位读 zcode 的配置，默认取中档。见操作手册第 10 节。
- **恢复**：桌面连接断开后自动重连，重新订阅并核对原会话；暂停断线期间计时，明确失效才标 interrupted，连接恢复后队列续派。
- **zcode 远程项目**：附件自动推送、产物回收至 `artifacts/remote-<执行器>/`，通过 `session/resume` 延续远端原生会话。独立并发池与探活只服务启用的 zcode 项目。见 **[远程项目与保留的旧实现](docs/remote-executors.md)**。
- **Agent 大脑**：先初探，再说明搜索价值；有价值时派最多一个子 Agent 用 Exa 等已配置 MCP 搜索，主 Agent 立即继续解题。默认与自定义模板均携带该派发契约，见 `docs/agent-brain.md`。

状态机速查：`draft → queued → running ⇄ idle → review → solved`，可 `failed` / `interrupted`。

## 目录

```
console.js        服务端入口：按 server/parts.cjs 的顺序加载分片（零依赖）
server/           服务端逻辑，按职责分片（见下「代码结构」）
console.html      页面骨架；样式与脚本在 web/，发给浏览器前由 web/page.cjs 内联成一个文档（无构建）
web/              前端样式 console.css 与按功能拆开的脚本
wp-export.cjs     导出 WP（查找并复制 writeup）
desktop-client.cjs / upload-store.cjs / upload-hash.js   桌面桥接、断点续传存储、浏览器端分块校验
mcp-server.cjs    MCP 服务（stdio，零依赖）：让外部 Agent 推题、选模型、派发、打断/续喂、查状态与输出、判定 flag、同步比赛平台题目
AGENTS.md         派发 Agent 的路由大脑（常驻硬规则 + 标准流程）
brain/            Agent 按需知识库：prompt-modules(root+分类) / memory / tools
data/             运行时状态 + 索引备份（勿提交 git）
tasks/<题名>/      附件 + meta.json + session.log（Agent 的解题现场）
docs/             全部文档（见下表）
probe/            已验证探针（事件捕获/SQLite 写库/API 冒烟/E2E/重启恢复）
启动控制台.cmd      Windows 双击启动
```

## 代码结构

服务端分片共享一个顶层作用域，按顺序加载（像同一页面里的多个 `<script>`）：顶层代码只能用前面分片的声明，函数体内的引用不受顺序限制。报错栈指向具体分片的文件和行。

| 分片 | 内容 |
|---|---|
| `server/core.js` | 依赖、路径常量、出厂默认值、store（JSON 持久化） |
| `server/paths.js` | 题目录与文件路径：清洗、唯一目录名、越界与链接校验 |
| `server/zcclient.js` | 桌面原生桥接 / app-server 协议客户端 |
| `server/remote-executor.js` | 远程执行器：SSH 推拉附件与产物 |
| `server/indexer.js` | 桌面任务标题同步 |
| `server/flags.js` | flag 识别：格式、协议行、流式窗口 |
| `server/sessions.js` | 会话跟踪：判定与自动收尾、输出与日志、状态流转、回合边界 |
| `server/queue.js` | 队列与并发闸、执行器路由 |
| `server/dispatch.js` | 派发、续喂、停止 |
| `server/reconcile.js` | 启动对账、断线恢复、卡住回合校正 |
| `server/http.js` | SSE、HTTP 基础、令牌、字段校验 |
| `server/routes-challenges.js` | 页面、状态快照、题目增删改、比赛、归档、输出、导出 WP |
| `server/routes-uploads.js` | 附件上传、派发 / 停止 / 续喂路由 |
| `server/routes-settings.js` | 提示词、板块、配置、MCP 导入、模型清单 |
| `server/quiz.js` | 理论题模式：读 zcode 渠道与模型规则、直连模型接口、题型识别、路由 |
| `server/boot.js` | HTTP 服务、监听、退出与崩溃落盘 |

前端脚本同理，按 `console.html` 里 `<script src>` 的顺序：`base`（基础）、`dropdown`（统一下拉）、`auth-sse`（令牌与事件流）、`state`（状态拉取、筛选、分组）、`composer`（录入台）、`contest`（当前比赛、导出 WP）、`cards`（卡片）、`terminal`（输出终端）、`theme-sound`、`settings`（设置抽屉）、`quiz`（理论题模式）、`main`。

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
| [docs/audit-2026-11-08-operator-workflow.md](docs/audit-2026-11-08-operator-workflow.md) | 双工作区、并行搜索、人工判定、原生会话实测与验证限制 |
| [docs/audit-2026-11-09-frontend.md](docs/audit-2026-11-09-frontend.md) | 本轮：复制粘贴录入流前端改造、性能对比、服务端审计修复与验证 |
| [docs/audit-2026-11-09-performance.md](docs/audit-2026-11-09-performance.md) | 发送等待与卡顿专项：原生桥接、并发压测、提醒竞态、验证范围 |
| [docs/audit-2026-11-09-high-load.md](docs/audit-2026-11-09-high-load.md) | 高负载专项：队列、续喂并发限制、状态流、过载及日志恢复 |
| [docs/audit-2026-11-10.md](docs/audit-2026-11-10.md) | 发送链路对齐原生（续喂一次往返）、提交前复审修复与安全加固 |
| [docs/audit-2026-11-10-review.md](docs/audit-2026-11-10-review.md) | 最近提交再审：原生会话持久化、断线归属、桥接重载恢复、标题顺序及流式摘要提速 |
| [docs/audit-2026-11-10-full.md](docs/audit-2026-11-10-full.md) | 全项目补充审计：覆盖矩阵、九类修复、千卡片刷新优化、故障注入与未解决风险 |
| [docs/audit-2026-11-10-uploads.md](docs/audit-2026-11-10-uploads.md) | 4 GiB 实传、分块续传、并行传输、独立审计、子 Agent 展示与启动重试 |
| [docs/audit-2026-11-11-mcp.md](docs/audit-2026-11-11-mcp.md) | MCP 接入：模型/思考强度、输出分块轮询、一键导入（Claude Code / Codex / cc-switch）与验证范围 |

## 回归验证（probe）

安全的本地回归检查（零 npm 依赖，不调用真实模型，不修改桌面端数据）：

```powershell
node --check console.js; Get-ChildItem server/*.js, web/*.js | ForEach-Object { node --check $_.FullName }
node probe/run-tests.cjs
python -I -B probe/zcode-bridge-check.py
node probe/ui-check-run.cjs
node --expose-gc probe/memory-check.cjs
node probe/performance-check.cjs
node probe/ui-performance-check.cjs
node probe/load-check.cjs
node probe/stream-load-check.cjs
```

- `run-tests.cjs`：并行跑全部离线测试（约 11 秒）。主回归 `regression-test.cjs` 按 `CTF_TEST_SHARD` 拆成多份各占一个进程，其余测试文件各一个进程；单个进程超过 3 分钟按失败处理。仍可用 `node --test probe/<文件>` 单独跑某个文件。
- `regression-test.cjs`：REST、调度并发、RPC 断开、状态与日志重试、流式候选/确认协议、模板升级、附件身份与路径边界、自定义字段合并、SQLite 写入范围。
- `regex-check.cjs`：由主回归调用，也可单独执行；在有父进程超时的隔离进程中验证恶意正则中断、跨会话停用、告警与配置恢复。浏览器驱动另运行 `ui-regex-check.cjs` 检查后台高亮、页面响应和过期结果。
- `brain-check.cjs`：模块引用、验旗工具契约、native 环境巡检。
- `remote-cli-test.cjs`：用隔离 SSH 替身验证诊断脚本的引擎选择，不连接远端或调用模型。
- `mcp-test.cjs`：经 stdio 驱动真实 MCP 服务进程，对接隔离控制台：握手、工具清单、推题与附件、模型/推理等级校验、派发、打断、输出分块轮询、判定 flag、比赛全貌、改题/归档/删除/附件、板块/模板/配置与 flag 自检、平台题目幂等同步（platformId、链接附件）与事件等待，以及错误回传。主回归另覆盖「设置 → 接入」的导入接口：用 PATH 替身和假的协议处理器调用，不改动本机真实配置。
- `memory-check.cjs`：隔离进程 + 显式 GC，检查环形缓冲、flag 窗口、日志截断/重试及 RPC 剩余行的保留内存。
- `performance-check.cjs`：真实控制台/桥接代码配合合成原生服务，对比 `da99a78` 与工作区的 1/4/16 并发续喂；不调用真实模型。
- `ui-performance-check.cjs`：隔离浏览器对比 80/500/1,000 卡片的状态事件、文本增量和状态刷新；不读取题目现场。
- `load-check.cjs`：5,000 卡片调度、512 静默会话、64 路共 64,000 次日志增量、磁盘故障恢复及 16 个并发 HTTP 读者。可传入旧版本源码目录或 Git 版本比较；数据和边界见[高负载审计](docs/audit-2026-11-09-high-load.md)。
- `stream-load-check.cjs`：多路流式输出的两处开销。桥接部分用真实 `DesktopClient` 经真实调试连接对接一个替身渲染页，核对每个会话收到的文本与发出的完全一致、顺序与回合边界不变、增量确实被合并；页面部分用真实页面对接隔离服务，40 张卡片 12 路在流、CPU 降速 4 倍，核对每条增量到达页面、收起的预览不逐帧重排。约 20 秒，不需要桌面和模型。
- 浏览器回归：`node probe/ui-check-run.cjs`（零依赖驱动自起服务，各专项各开一页并行跑、约 20 秒，单项超过 2 分钟按失败处理；包括 `ui-check.js`、`ui-audit`、项目/维护/派发/接入(MCP)/设置(下拉、flag 标签与自动保存)/正则/工作区/提醒/输出/布局/归档/比赛专项，覆盖 320–1920px 布局/主题/竞态/令牌/终端内存上限，截图写 `output/playwright/`；`--mcp-only` 等参数可只跑单个专项）。

需要真实桌面或 app-server 的协议诊断（不属于自动回归）：

| 脚本 | 用途 |
|---|---|
| `native-session-check.cjs` | 独立目录中调用一次真实 Start Plan 回合，核验工具结果、输入回执、新连接恢复及准备/确认/首字耗时；使用独立订阅，可与控制台并存 |
| `capture-sub2.cjs` | 带 deliveryKind 的事件订阅与文本增量捕获 |
| `brain-load-test.cjs` | 验证会话自动加载根规则，调用一次真实模型回合 |
| `model-probe.cjs` | 捕获运行时模型及推理等级清单 |
| `resume-desktop-surface.cjs` | 用指定 sessionId 检查桌面方式恢复会话 |
| `stop-idle-probe.cjs` | 检查空闲会话停止接口的响应 |

## 实测协议要点（细节见 docs/zcode-integration.md）

- 文本增量必须先 `session/subscribe {sessionId, deliveryKind:"desktop-continuous"}`，随后 `session/event` 通知携带 `model.streaming {kind:"text_delta", delta}`；不订阅收不到任何文本。
- 回合边界三信号（任一即可，需去重）：`turn.completed` / `operation-event kind=turn-completed` / `state.updated reason=prompt_completed`。
- `FLAG:` 按完整行识别；最后一行没有换行时在回合结束时补齐检测。控制台记录 Agent 的验旗声明供人工判定，不独立核验。
- 文本 SSE 带 `sessionId`、`streamId`、`offset`，配对用于断线恢复；偏移按 JavaScript 字符串长度计数。
- 首次输出时间取决于模型、网络、上下文及排队，需分别测准备、发送确认和首字耗时，不能用固定延迟判断正常。
- 反向请求自动应答：`session/requestRuntimePreferences` 回 `{nativeSearchEnhancementsEnabled:false}`，其余回 `{}`。
- ⚠ SQLite 的 `LIKE 'sess_%'` 中 `_` 是通配符，前缀过滤必须用 `substr(task_id,1,5)='sess_'`（2026-10-29 事故教训）。
