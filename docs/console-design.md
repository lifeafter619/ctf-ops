# CTF 控制台（console）雏形 —— 设计文档

> 状态：已实现并实测通过（2026-10-29）。实现物：`console.js`（服务端）+ `console.html`（前端，按 §2 允许拆为两文件）。
> 2026-11-01 更新：本文件保留最初设计背景；当前行为以 README、`docs/usage.md`（操作）与 `docs/internals.md`（实现内幕）为准。Agent 按需委派且先回源验旗，`CANDIDATE:` 不改 solved；WP 为可关闭的独立续喂。通信增加流标识/偏移恢复、错误合并与写入重试；前端增加异步快照保护、键盘设置导航和持续错误提示。验证结果见 `docs/audit-2026-11-03.md`。
> 实测补充（实现时确认的协议细节，已并入代码）：① 文本增量必须先 `session/subscribe {sessionId, deliveryKind:"desktop-continuous"}`，
> 随后经 `session/event` 通知携带 `model.streaming {kind:"text_delta", delta}`，不订阅收不到文本；
> ② 回合边界三信号：`turn.completed` / `operation-event kind=turn-completed` / `state.updated reason=prompt_completed`（需去重）；
> ③ Windows 上 console.js 被强杀时 app-server 子进程会沦为孤儿，启动时按 `data/appserver.pid` 清理（校验命令行防误杀）；
> ⑤ 里程碑8②实测结论：**Read 工具无法内联看图**（只回传 CDN URL），模型收不到图片像素——UI 已强化"贴文本优先"引导，出厂模板含 OCR 降级约定（元数据/strings → rapidocr）；
> ④ ⚠ SQLite `LIKE 'sess_%'` 的 `_` 是通配符会误伤 `session_` 原生行，前缀过滤一律 `substr(task_id,1,5)='sess_'`。
> 前置阅读：`docs/zcode-integration.md`（zcode 集成方案，全部接口已实测验证，本文引用不重复论证）。
> 本文是给实现者的完整蓝图：按第 12 节里程碑顺序做即可，遇到协议细节回查 zcode-integration.md。

## 1. 目标与范围

一句话：**拿到 CTF 题目后，用最快的路径把题目信息分发给 zcode Agent 开跑，并在同一个页面里实时指挥。**

### 1.1 做什么

- Web 控制台，独立进程，监听 `0.0.0.0:7891`，局域网可访问，token 鉴权。
- 页面上同时打开多个**板块**，一个板块 = 一个题型（web / misc / pwn / crypto / reverse / forensics，可自定义增删）。
- 板块内连续录入多道题：题名、描述、题目 URL、附件。
- 附件**从文件管理器直接拖进浏览器**（多文件 / zip，支持粘贴截图），落盘到会话工作区。
- 每种题型一套**预设提示词模板**（每题型可配**多个变体**，如"完整解题 / 仅本地分析"），可在**设置页**编辑；每种题型的**表单字段也可自定义**（如"靶机地址"）；填好的信息 + 模板变体合成完整提示词。
- **靶机受限工作流**（核心场景）：靶机名额受限时选"仅本地分析"变体先做离线分析；靶机上线后向**同一会话**续喂靶机地址接着打——idle 会话不占并发槽，挂着零成本（§5.2①）。
- 一键**派发**：经 app-server 协议创建 zcode 会话并发送提示词，桌面端任务列表即时可见（沿用已验证的索引直写配方）。
- 板块内**实时**滚动该题 Agent 输出，随时追加一句话指令续喂；flag 正则命中自动高亮。

### 1.2 明确不做（后续迭代）

- CTFd 自动提交、flagmon 回喂
- 搜索路（writeup 检索）/ 解题路双会话编排
- 文件夹整体拖拽（只收多文件和 zip；CTF 附件实际都是单 zip）
- 多人协同、鉴权体系（单操作者 + 单 token 即可）

## 2. 架构

**单文件、零 npm 依赖、单进程 + 一个 app-server 子进程。**

```
浏览器（内嵌原生 JS 单页，无框架无构建）
   │  REST(JSON) + 单条 SSE 复用流
   ▼
console.js（Node ≥24，监听 0.0.0.0:7891）
   ├─ 内嵌前端页面（字符串常量，GET / 直接返回）
   ├─ zcclient：常驻子进程 `node <zcode.cjs> app-server`（stdio 行 JSON）
   │    └─ 所有会话共用这一个进程，session/create 出 N 个会话
   ├─ indexer：node:sqlite 直写 ~/.zcode/v2/tasks-index.sqlite
   └─ upload：附件流式落盘 ctf-web-zcode/tasks/<题名>/
```

选型理由（用户决策）：要**低内存、轻量、拷走就能跑**——零依赖使 `node console.js` 即启动，无 install、无构建链；内存控制手段见第 10 节。zcode 会话 workspace 固定为 `ctf-web-zcode` 根目录（桌面端可见性配方依赖此工作区，见 zcode-integration.md §3）。

> 实现者注意：前端作为 `console.js` 内的 `const PAGE = String.raw`...`;` 常量返回。若实现中途发现单文件难维护，允许拆为 `console.js + console.html` 两文件，**禁止**引入构建链或 npm 依赖（需用户同意才可打破）。

## 3. 目录布局

```
ctf-web-zcode/
├─ console.js            # 服务端入口（2026-11-13 起逻辑拆到 server/*.js，前端拆到 console.html + web/，见 internals.md 1.0）
├─ data/                 # 运行时状态（gitignore 可选）
│  ├─ config.json        # 端口/token/默认模型/并发/flag正则/zcode路径
│  ├─ boards.json        # 板块（题型）列表
│  ├─ challenges.json    # 全部题目卡片
│  ├─ templates.json     # 提示词模板（全局约定 + 每题型）
│  └─ index-backups/     # tasks-index.sqlite 写前备份
├─ tasks/<题名>/          # 每题一个目录：附件 + meta.json + session.log（agent 的解题现场）
├─ docs/                 # 本文档 + zcode-integration.md
└─ probe/                # 已验证探针，zcclient 与 indexer 的参考实现
```

模板里向 Agent 声明约定：附件在 `tasks/<题名>/`；`console.js`、`data/`、`docs/`、`probe/`、`client/` 是调度系统自身文件，禁止改动（写进全局约定模板）。

## 4. 数据模型

### 4.1 Challenge（题目卡片）

```jsonc
{
  "id": "c_<随机6位>",
  "boardId": "web",
  "title": "ezsql",                 // 题名，同时决定落盘目录 tasks/ezsql/
  "desc": "登录框有注入点...",
  "url": "http://1.2.3.4:8000/",    // 可空
  "attachments": [ { "origName": "ezsql.zip", "diskPath": "tasks/ezsql/ezsql.zip", "size": 12345 } ],
  "mode": "yolo",                    // yolo(默认) | build | plan
  "model": null,                     // null=用全局默认；否则 {providerId, modelId, reasoningLevel}
  "extra": { "target": "http://1.2.3.4:9999" }, // 板块自定义字段值（key 对应 board.fields[].key）
  "variantId": "default",            // 派发时选用的模板变体（variants[].id，默认取第一个）
  "status": "draft",                 // draft|queued|running|idle|solved|failed|interrupted（语义与占槽规则见 §5.2①）
  "sessionId": "sess_...",           // 派发后填
  "flag": null,                      // 首个命中的 flag
  "createdAt": 0, "dispatchedAt": 0,
  "timeline": [ { "t": 0, "event": "dispatched / flag / manual-message / ...", "note": "" } ]
}
```

持久化 `data/challenges.json`（防抖写入：变更后 500ms 落盘）。同时镜像一份 `tasks/<题名>/meta.json`（题名/描述/URL/自定义字段值/附件清单/派发时间），让 Agent 在工作区里能直接读到结构化题目信息。`title` 修改时目录跟随改名；目录已存在同名时录入阶段即报错。

### 4.2 Board / Template / Config

```jsonc
// boards.json：内置 6 个，设置页可增删改（删板块要求板块内无题目）
// fields：该题型的自定义表单字段，卡片表单按此动态渲染；出厂每板块预置一个 target（靶机/题目地址）
[ { "id": "web", "name": "Web", "order": 1,
    "fields": [ { "key": "target", "label": "靶机/题目地址", "type": "text",
                  "required": false, "placeholder": "http://1.2.3.4:8000/" } ] }, ... ]
// required 的校验时机 = 卡片保存时（POST/PUT 校验并 4xx），不在派发时阻断——
// 避免与"仅本地分析（靶机地址为空）"的合法场景打架

// templates.json
{
  "global": "你是CTF选手...（全局约定，见附录A）",
  "byBoard": {                       // 每题型一个变体数组，第一个为默认；见附录B~G
    "web":  [ { "id": "default", "name": "默认解题", "body": "..." },
              { "id": "local-only", "name": "仅本地分析（等靶机）", "body": "..." } ],
    "pwn":  [ ... ]
  }
}

// config.json（首启生成默认值）
{
  "port": 7891,
  "token": "<首次启动 crypto.randomBytes 生成，设置页可查看/重置>",
  "zcodeCli": "D:/Zcode/resources/glm/zcode.cjs",  // app-server 载体路径
  "workspace": "C:\\Users\\lenovo\\Desktop\\ctf-web-zcode",
  "defaultModel": { "providerId": "zai-api", "modelId": "GLM-5.3", "reasoningLevel": "high" },
  "maxConcurrent": 4,
  "flagRegex": "flag\\{[^}\\s]{1,64}\\}",
  "ringBufferKB": 128                              // 每会话内存中的输出环形缓冲上限
}
```

### 4.3 模板合成规则

```
最终提示词 = render(templates.global) + "\n\n---\n\n" + render(chosenVariant.body)
chosenVariant = byBoard[boardId] 中 id == 卡片.variantId 的变体；variantId 为空或找不到
                → 取数组第一个；数组为空 → 只用全局约定派发
render 占位符：{{题名}} {{分类}} {{描述}} {{题目URL}} {{附件清单}} {{模式}} {{工作区}}
               + board.fields 声明的全部自定义字段 key（如 {{target}}）
  · {{工作区}} 取 config.workspace
  · {{附件清单}}：无附件 → "（本题无附件）"；有 → 每行给出附件名称和实际绝对路径；{{题目录}} 使用实际题目录的绝对路径，不根据显示题名重拼。
  · 自定义字段未填 → 渲染为空串；模板文案需自带"为空时怎么办"的指引（见附录B/C）
  · 未知占位符渲染为空串；模板保存时不校验占位符（渲染期容错）
自定义板块（设置页新建）：创建时同步在 byBoard 建含一个空变体的数组；渲染时缺键容错
  —— 不报错、不出现 "undefined" 字样
```

## 5. 关键流程

### 5.1 录入与拖拽上传

1. 卡片填题名（其他字段可后补）→ 服务端即建 `tasks/<题名>/`。
2. 拖文件进卡片（或 Ctrl+V 粘贴截图）→ 前端对每个 File 发一次：
   `PUT /api/challenges/:id/attachments`，header `X-File-Name`（`encodeURIComponent`），body = 原始文件流。
3. 服务端：校验 token → 文件名清洗（剥路径分隔符与 `..`，题名做 Windows 非法字符映射）→ `fs.createWriteStream` 流式写盘（**不经内存缓冲整个文件**）→ 更新 challenge.attachments。
4. zip 不解压，原样落盘（解压交给 Agent，模板里已提示）。

### 5.2 派发（核心时序，协议细节见 zcode-integration.md §2）

```
POST /api/challenges/:id/dispatch
① 并发闸语义（先读懂再实现）：
   · running  = Agent 正在跑回合，【占】并发槽
   · idle     = 回合自然结束、未出 flag、会话仍存活可续喂，【不占】槽
                —— 由回合边界事件驱动（state.updated 的 reason / operation-event 的
                turn 结束信号；具体事件字段在里程碑 6 实测确认）
   · solved/failed/interrupted 均不占槽
   · 派发时 running 数 ≥ maxConcurrent → status=queued 入 FIFO；任何卡片离开
     running（→idle/solved/failed/interrupted）即出队派发下一个
   · 续喂 idle 卡片：直接 session/send 并转回 running，【不受】并发闸限制
     （操作者主动行为，单人场景自己有数；代价只是可能瞬时超卖一格）
② zcclient: session/create { workspace: { workspacePath: WS, workspaceKey: WS } }
③ zcclient: session/setModel（卡片覆盖 ?? config.defaultModel）
④ zcclient: session/setMode（卡片 mode）
⑤ 派发前预检 provider/testModelConnectivity（渠道清单来自 ~/.zcode/v2/provider_config.json，
   GET /api/models 提供给设置页下拉；⚠ 该方法参数结构两份文档均未验证，里程碑 5 实测抓取）。
   预检失败 → 报错阻断，但 UI 提供「仍要派发」强派按钮（预检是提示不是硬闸）
⑥ 合成提示词（全局约定 + 卡片所选模板变体 + 自定义字段）→ session/send
⑦ indexer 按原生格式 INSERT tasks 行（照抄 zcode-integration.md §3.2 配方，
   当前可执行参考为 console.js 的 indexer.insertTask 与 probe/regression-test.cjs；provider 固定 'glm'，host_id/project_id/root_path
   抄同工作区 session_ 原生行）
⑧ status=running，广播 SSE
⑨ 单题单会话原则：每道题同一时刻只有一个活跃会话,并行检索不解控制台开多会话（桌面版
   会话列表管理负担）,而是由全局模板(T_GLOBAL 工作流)编排 Agent 在会话内自己 spawn 子 Agent:
   初步分析(≤5min) → 并行两路(情报检索子 Agent 写 tasks/<题名>/intel.md + 主线解题) →
   flag 立即单独一行输出(控制台实时检测通知) → 回合结束前整理产物。
⑩ flag 后自动收尾:回合自然结束且 flag 已确认时,控制台自动续喂收尾指令
   (写 tasks/<题名>/writeup.md + 整理 exp/payload 脚本),wpFed 闩防重复,
   重新派发时重置。实测回归:auto-wp 用例 + redispatch 重置用例。
```

### 5.3 实时指挥

- zcclient 把该会话的全部事件喂给 scheduler：文本增量 → 追加进该会话**环形缓冲**（内存上限 `ringBufferKB`，超出丢最旧）并 append 到 `tasks/<题名>/session.log`（全量走磁盘）→ 组装 SSE 事件推给所有客户端。
- SSE 事件：`{type:"delta"|"status"|"flag"|"queued"|"error", challengeId, data}`。**全站单条 SSE 流** `GET /api/stream?token=`，前端按 challengeId 分发，连接数不随题目数增长。
- flag 检测（**双通道**，防误报——题目描述可能自带 flag 样例、Agent 尝试中会产生假 flag）：
  ① 真命中：模板约定的专用行 `FLAG: <内容>`（对累计输出末尾 200 字符滑动窗口匹配，防被增量拆开漏检）
     → 记 challenge.flag、SSE flag 事件、indexer UPDATE 标题 `✅ <题名> - <flag>`、status=solved
  ② 疑似：裸 `config.flagRegex` 命中（与通道①共用同一滑动窗口实现）→ 仅终端内金色高亮 + 记 timeline，**不改状态**，操作者肉眼定夺
- 续喂：卡片底部输入框 → `POST /api/challenges/:id/message` → `session/send`（send 天然串行排队，见 zcode-integration.md §6-2）。**idle 与 solved 卡片都可续喂**（solved = 同会话继续追问）；续喂使 idle / solved 均转回 running（solved 的 flag 字段与金色横幅保留不清除）。
- 靶机衔接（典型用法）："仅本地分析"变体跑完 → 卡片 idle（不占槽）→ 靶机上线后续喂"靶机已开放：nc 1.2.3.4 9999"，同会话带着完整上下文接着打。
- 派发后补料：running/idle 状态下仍可追加附件，续喂一句"新增附件 <文件名>"即可。
- 双端分工：日常盯进度、收 flag、续喂都在 web；桌面端用于人工深度接手与战况一览（任务标题带状态/flag）。人工接手后 web 实时连续性为里程碑 8 实测项。
- 重新派发（draft/solved/failed/interrupted 卡片均可用）：**新建会话**，旧 sessionId 只保留在 timeline 里溯源；running 卡片没有此按钮（先 stop）。
- 页面刷新恢复：`GET /api/state` 每张 running/idle 卡片附带环形缓冲尾部（`logTail`），直接回放继续跟。

### 5.4 重启恢复与自愈

- console.js 启动：读 challenges.json → `session/list` 对账。alive（running 或 idle）→ 重新跟踪事件流继续推 SSE；dead/查无 → status=interrupted（卡片提示：可续喂、或「重新派发」新建会话——原会话保留可溯源）。
- app-server 子进程意外退出：自动重启进程；所有 running/idle 卡片转 interrupted（会话已随进程死亡）；队列中任务在进程恢复后自动继续派发。

### 5.5 indexer 红线（照抄 zcode-integration.md §3.3，实现时逐条落实）

写前备份到 `data/index-backups/`；只 INSERT/UPDATE 自己创建的 `sess_` 行；启动时 `PRAGMA table_info(tasks)` 校验字段存在再写；连接即用即关（WAL 快进快出）。**首实现任务第 0 步必须先验证 node:sqlite 能写该库**（probe 当时用 python 子进程；若 node:sqlite 写入异常，回退方案：`spawn('python', ...)` 同 probe）。

## 6. API 清单（全部要求 token，错误统一 `{error:"..."}` + 相应 4xx/5xx）

| 方法/路径 | 说明 |
|---|---|
| `GET /` | 内嵌前端页面 |
| `GET /api/stream?token=` | SSE，全站单流 |
| `GET /api/state` | boards + challenges(含 running/idle 卡片 logTail) + 各题型变体摘要(id/name，不含 body) + config 摘要，页面首屏一次拉全 |
| `POST /api/challenges` | 录入（建 tasks/<题名>/ 目录） |
| `PUT /api/challenges/:id` | 改字段（题名改名同步改目录） |
| `DELETE /api/challenges/:id` | 删卡片（running 需先 stop；默认不删磁盘目录） |
| `PUT /api/challenges/:id/attachments` | 单文件上传（X-File-Name） |
| `DELETE /api/challenges/:id/attachments/:n` | 移除附件记录+文件 |
| `POST /api/challenges/:id/dispatch` | 派发（见 5.2） |
| `POST /api/challenges/:id/stop` | session/stop，status=failed |
| `POST /api/challenges/:id/message` | 续喂一句话 |
| `GET /api/templates` `PUT /api/templates` | 模板读写（设置页） |
| `GET /api/boards` `POST /api/boards` `PUT /api/boards/:id` `DELETE /api/boards/:id` | 板块管理 |
| `GET /api/config` `PUT /api/config` | 配置读写（token 不随 GET 全量回显，单独 `POST /api/config/reset-token`） |
| `GET /api/models` | 读 provider_config.json → 渠道+模型清单（设置页/卡片下拉） |

## 7. 前端页面（内嵌单页，原生 JS，深色 CTF 风格）

```
┌ 顶栏: 控制台名 · 派发统计(共X题/跑Y题/已解Z) · ⚙设置 ────────────────────┐
│ ┌─Board: Web─┐  ┌─Board: Misc─┐  ┌─Board: Pwn─┐  ← 横向排列,可横向滚动   │
│ │ [+ 添加题目]│  │             │  │            │    板块可折叠/关闭        │
│ │ ┌─────────┐│  │             │  │            │                          │
│ │ │卡片:ezsql││  │   (同左)    │  │   (同左)   │                          │
│ │ │描述/URL  ││  │             │  │            │                          │
│ │ │拖附件区  ││  │             │  │            │                          │
│ │ │[派发][⌄] ││  │             │  │            │                          │
│ │ │─实时输出─││  │             │  │            │                          │
│ │ │终端滚动区││  │             │  │            │                          │
│ │ │[续喂输入]││  │             │  │            │                          │
│ │ └─────────┘│  │             │  │            │                          │
│ └────────────┘  └─────────────┘  └────────────┘                          │
└──────────────────────────────────────────────────────────────────────┘
设置页(弹层): [模板] 全局约定 + 各题型变体增删/编辑(等宽字体,保存即生效)
             [板块] 题型增删/改名 + 每题型自定义字段管理(key/label/必填/占位提示)
             [派发] 默认模型/模式/并发
             [系统] token查看/重置 · flag正则 · zcode路径 · 环形缓冲大小
```

- 卡片状态色：draft 灰 / queued 黄 / running 绿(呼吸点) / idle 青 / solved 金(flag 横幅) / failed 红 / interrupted 橙。
- 卡片表单按所属板块的 fields 动态渲染（"靶机地址"等自定义字段）；派发按钮旁是模板变体下拉（默认第一个变体）。
- flag 命中分两档：真命中（FLAG: 专用行）→ 卡片顶部金色横幅 `🎯 flag{...}` + 声音提示（可关）；疑似命中（裸正则）→ 仅终端内高亮，状态不变。
- 实时输出区默认折叠为最近 3 行摘要，展开为终端视图（自动滚底，用户上滚时暂停跟随）。

## 8. 安全

- token：首启 `crypto.randomBytes(24).toString('base64url')` 存 config；校验方式 `Authorization: Bearer` 或 `?token=`（EventSource 用后者）。未带 token 的 API 一律 401；`GET /` 未带 token 时返回一个只有 token 输入框的引导页。
- 监听 0.0.0.0 是用户明确需求（局域网设备控台），HTTP 明文可接受（内网 CTF 场景）；文档明示：**不要将 7891 暴露到公网**。
- 上传文件名/题名清洗防路径穿越；API 无任何 shell 拼接（zcclient 走 stdio JSON，不落 shell）。

## 9. 内存与性能预算

| 项 | 手段 | 目标 |
|---|---|---|
| console.js 自身 | 零依赖、无定时轮询（全事件驱动）、node:sqlite 即用即关 | RSS < 80 MB |
| 会话输出 | 每会话环形缓冲默认 128 KB，全量日志落盘 session.log | 内存不随会话时长增长 |
| SSE | 单流复用 + 25s 心跳注释行；客户端断开即停推 | 连接数=浏览器数 |
| 附件 | 流式写盘，不整文件进内存 | 峰值≈单个 writeStream 缓冲 |
| app-server 子进程 | 内存由 zcode 决定，不在本预算内；单进程多会话，不随会话数翻倍 | — |

## 10. 错误处理

| 场景 | 行为 |
|---|---|
| app-server 进程崩溃 | 自动重启；running/idle 卡片→interrupted；队列继续 |
| 渠道 503 / setModel 失败 | 派发前预检兜底；失败时卡片报错并保留 draft 附件不丢 |
| session/create 超时 | 15s 超时（多为漏答 requestRuntimePreferences，zcclient 必须实现自动应答，见 §2） |
| indexer 写失败 | 重试 3 次 → 仅记 console 日志与卡片 timeline，**不影响会话本身**（桌面端可见性是锦上添花） |
| schema 漂移 | 启动校验拒绝写索引，其余功能不受影响 |
| 磁盘同名目录 / 非法文件名 | 录入/上传时直接 4xx 提示 |

## 11. 已知限制

1. 桌面端任务行是快照，状态刷新依赖本服务主动 UPDATE（拿 flag、stop、interrupted 时都要记得 UPDATE 行标题/状态）。
2. 单文件集中了前后端全部代码，预计 1500~2500 行——这是用户选定的轻量取舍，不得以"可维护性"为由加框架。
3. 只收多文件/zip，不收文件夹拖拽。
4. flag 正则默认覆盖 `flag{...}`，赛制不同需在设置页改。
5. 中文题名做目录名：Windows 保留字符替换为 `_`；目录撞名时自动加 ` (2)`（2026-11-13 起，不同比赛允许同名题；目录在建题时定下，之后只随改题名变化，附件路径不漂移）。

## 12. 实现里程碑（给下一个人的顺序）

0. **验证 node:sqlite 直写 tasks-index**（备份保护下插一行 sess_ 再删；失败则 indexer 回退 python 子进程）——半天内定生死
1. console.js 骨架：http 服务 + 路由分发 + 内嵌页 + token 校验 + `GET /api/state`
2. store（boards/challenges/config JSON 读写）+ 题目 CRUD + 附件 PUT 上传落盘
3. 模板系统：合成函数（全局 + 变体 + 自定义字段占位符）+ 板块字段管理 + 变体管理（设置页读写）
4. zcclient：spawn app-server + 行分割 JSON + id 多路分发 + requestRuntimePreferences 自动应答
   （参考 console.js 的 ZcClient）+ 权限自动批准。⚠ 早期探针只演示了 requestRuntimePreferences
   的应答；yolo 模式下 interaction/requestPermission 是否会触发、应答载荷形状，实现时实抓，
   通用兜底：对未知反向请求回 `{id, result:{}}` 并打日志
5. 派发链路：create→setModel→setMode→预检→send + indexer INSERT（跑通一题，桌面端可见）
6. SSE 实时流 + 环形缓冲 + session.log + 卡片终端视图 + flag 高亮 + 续喂
7. 恢复与自愈：启动对账、子进程重启、队列恢复
8. 联调：对照 zcode-integration.md §7 表逐项验证；真拖一道题全流程走通；另实测两项——
   ① 人在桌面端接手会话后，web 端事件流是否仍实时（不实时则用 session/messages 定期拉取兜底）；
   ② GLM-5.3 对附件图片（题目描述截图）的理解能力 → 决定 UI 上"描述请尽量贴文本"的引导强度

## 附录 A：全局约定模板（出厂默认，设置页可改）

```text
你是一名资深 CTF 选手，正在解决一道【{{分类}}】方向的赛题「{{题名}}」。
工作区：{{工作区}}。本题附件与日志目录：tasks/{{题名}}/。

约定：
1. 只在工作区内操作。console.js、data/、docs/、probe/、client/ 是调度系统自身文件，禁止读写改动。
2. 需要联网（下载工具、查资料、访问题目环境）可以直接进行，无需请示。
3. 题目环境仅限授权目标（题目给的 IP/域名），不得扩大扫描范围。
4. 找到 flag 后，立即单独一行输出：FLAG: <flag内容>，然后再继续收尾。
   ⚠ 此行格式是平台的自动判定协议（编辑本模板时必须保留该行格式，否则自动识别 flag 失效）。
5. 解出或卡住时，输出简明结论：已尝试什么、结论是什么、卡在哪。
6. 不要反复询问确认，自主推进到拿到 flag。
```

## 附录 B~G：各题型专项模板（出厂默认）

> 出厂只给 Web/Pwn 配两个变体（默认解题 / 仅本地分析），其余题型单变体；所有题型都可在设置页自行增加变体。靶机地址走自定义字段 {{target}}，模板文案已写明"为空时怎么办"。

**B. Web**（变体：默认解题 / 仅本地分析）

变体一「默认解题」：
```text
题目地址：{{题目URL}}
靶机/附加地址：{{target}}（为空则本题无独立靶机）
题目描述：{{描述}}
{{附件清单}}
思路提示：先确认存活与指纹（server/框架/WAF），再看前端源码、注释、robots.txt、备份文件等低垂果实；按需考虑 SQL 注入、SSTI、反序列化、文件上传、SSRF、原型链污染。若给了源码附件，先本地搭起来审。
```

变体二「仅本地分析（等靶机）」：
```text
靶机暂未开放（或靶机名额受限），本轮只做离线分析：
题目描述：{{描述}}
{{附件清单}}
要求：从附件源码/配置中给出可确定的一切结论——技术栈、可疑接口、可利用点、预设 payload 与利用脚本骨架（放本题目录）；不要反复探测网络浪费时间。最后单独输出一节「靶机开放后立即执行的动作清单」。我稍后会续喂靶机地址。
```

**C. Pwn**（变体：默认解题 / 仅本地分析）

变体一「默认解题」：
```text
靶机：{{target}}（nc 地址，为空则先只做本地）
题目描述：{{描述}}
{{附件清单}}
思路提示：先 file 与 checksec 判断保护；IDA/Ghidra 静态找漏洞点（栈溢出/格式化字符串/UAF/堆），gdb 动态验证；用 pwntools 写 exp.py 放本题目录，本地打通过后再打远程；需要 libc 时先定位版本。
```

变体二「仅本地分析（等靶机）」：
```text
靶机暂未开放，本轮只做本地静态/动态分析：
题目描述：{{描述}}
{{附件清单}}
要求：checksec、漏洞点定位、利用链设计与 exp.py 骨架（本地可测部分测通），不要探测网络；最后单独输出一节「靶机开放后立即执行的动作清单」（含远程打法和预期交互）。我稍后会续喂 nc 地址。
```

**D. Misc**
```text
题目描述：{{描述}}
{{附件清单}}
思路提示：先 file/binwalk 识别附件真实类型；常见套路按序排查：编码套娃、隐写（LSB/隐写工具/频域）、压缩包伪加密与明文攻击、二维码修复、流量分析；有脑洞成分时先穷举常规手段再发散。
```

**E. Crypto**
```text
题目描述：{{描述}}
{{附件清单}}
思路提示：先识别密码体制与参数（RSA 看 n/e 规模、共模/低指数/Wiener/Hastad；格密码看维度；古典密码看统计特征）；优先用已知攻击脚本验证，sage 可用时优先 sage；注意给出的 hint 数值关系。
```

**F. Reverse**
```text
题目描述：{{描述}}
{{附件清单}}
思路提示：先 file 判断平台与打包（UPX 先脱）；IDA/Ghidra 定位主逻辑与校验函数，配合 gdb/x64dbg 动态跟踪；目标是逆出 flag 或写出 keygen；混淆严重时考虑符号执行（angr）。
```

**G. Forensics**
```text
题目描述：{{描述}}
{{附件清单}}
思路提示：流量题用 tshark/wireshark 分协议统计，重点 http/usb/icmp/自定义协议，注意文件导出；内存镜像用 volatility3；磁盘镜像先 photorec/binwalk 恢复文件；关注时间线异常与删除痕迹。
```
