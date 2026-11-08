# CTF OPS 实现内幕（internals）

> 面向维护者：状态机、并发闸、日志落盘、竞态防护、内存上限、安全边界。
> 由 README 的实现细节段落整理而来；设计蓝图见 `docs/console-design.md`，协议实测见 `docs/zcode-integration.md`，历轮审计见 `docs/audit-*.md`。

## 1. 进程模型

```
console.js（Node ≥ 24，零 npm 依赖，监听 0.0.0.0:7891）
 ├─ zcclient：常驻子进程 node zcode.cjs app-server（stdio 行 JSON）
 ├─ indexer：node:sqlite 直写桌面端任务索引（tasks-index.sqlite）
 ├─ upload：附件流式落盘 tasks/<题名>/
 └─ RemoteCliExecutor ×N：SSH 桥接远端 zcode 原生会话（一回合一进程）
```

### 1.1 执行器路由（多执行器）

2026-11-08 后续审计起，自建 Claude/Codex 暂停：`PAUSED_REMOTE_ENGINES` 是代码内暂停边界，不提供配置开关。实例启动、探活、项目选项只启用 zcode；派发/续喂拒绝暂停引擎，历史队列出队回退。`savedExecutors` 保留完整配置，运行视图过滤暂停引擎；混合配置不能把旧 Claude/Codex 会话静默改成 zcode。以下旧引擎解析说明仅供维护保留代码。

- `executorIdOf(c)`（challenge.executor，缺省 local）→ `resolveExecutor(c)` 返回全局 `zc` 或 `remoteExecutors` 里的 `RemoteCliExecutor`。
- 并发闸分池：`runningCount(executorId)` + `slotsOf(c)`（local 用 `maxConcurrent`，远程用各自 `maxSlots`）；`pump()` 只跳过引擎 down 的池。
- 事件翻译层：local 的 `zc.notifyHandler` 与远程的 `parseCliStreamLine`（claude stream-json / codex exec --json）等价，下游 appendDelta/flag 窗口/落盘/SSE 完全复用。
- 远程回合：spawn ssh（prompt 走 stdin）→ 退出码即回合边界；续喂 = 新进程 `--resume <remoteSid>`；控制台会话号自生成 `r_*`（indexer 的 `sess_` 红线天然隔离）。
- reconcile：local 走 subscribe 三连试；远程运行中的题重启后标 interrupted（ssh 进程已死，续喂可恢复），空闲远程题保持 idle。
- 细节见 [remote-executors.md](remote-executors.md)。

- app-server 崩溃自动重启，队列自动续派；Windows 上 console.js 被强杀产生的孤儿子进程，下次启动按 `data/appserver.pid` 清理（校验命令行防误杀）。
- **重启对账（reconcile）**：活会话恢复跟踪，死会话标记 interrupted。对账在 app-server 成功 spawn 后触发一次。

## 2. 状态机与并发闸

`draft → queued → running ⇄ idle → solved`；任意时刻可 `failed`（手动停止）/ `interrupted`（会话消亡）。

- 初始化和实际运行中的回合占并发槽；输出 flag 后回合尚未结束时仍占槽。回合结束后的 idle/solved/failed/interrupted 不占；续喂不受闸限制。
- running 占满时新派发进 FIFO 队列；app-server 恢复时直接唤醒队列并通知页面，避免累积轮询定时器。
- **单题单会话**：每道题同一时刻只有一个活跃会话。
- 停止请求未返回时保留题目操作槽位，阻止续喂、重新派发、改名或删除。
- 停止与续喂响应只更新自己所属的会话及回合；桌面端或本地已开始新回合时，旧响应不会误标中断、关闭新回合或向新会话追加旧指令。
- 本地开放回合超过两分钟无事件时先查询 CLI 快照；只有明确 idle、无活动回合/工具/权限请求才补记结束。`session/read`、`session/stop`、续喂共用会话失效判断：`-32004` 或明确不存在/不驻留错误关闭原回合，落 `interrupted`（有 flag 则 `solved`），同步日志/索引/元数据并释放槽位。超时、其他错误或查询期间有新事件、回合切换时保留运行状态。
- 已验旗但回合仍开放的卡片也参与上述检查；修正关闭状态后立即推动等待队列。手动续喂重新计时，并在新回合开始、输出或工具证据到达前忽略上一回合迟到的结束通知。
- 排队派发在建会话、订阅或模型/模式初始化阶段遇到进程退出时保留队列，恢复后重试；一旦尝试发送提示词，不自动重发以免重复执行。已有会话的题重新派发进入排队后，取消排队或派发失败都恢复排队前的状态与原会话。
- `queuedReturnStatus` 统一取消和派发失败回退。兼容缺少 `queuedFrom` 的旧记录：flag → solved、sessionId → idle、否则 draft；观察到本机进程退出时更新旧会话的回退状态为 interrupted。无会话停止请求幂等返回，不写 failed 或停止事件。
- 入队同时更新 `meta.json`。`pump()` 遇到暂停引擎立即取消排队并写时间线/SSE，配置保存后也生效；停止已有远程回合直接找运行实例，绕过新工作的暂停检查。
- 本机派发和续喂共用 `configureSession`；两个配置 RPC 都结束后才释放初始化锁。续喂配置失败不发送提示词，配置通知不算已交付证据；停止或新回合抢先发生时不发送旧续喂。
- 本机会话记录 `sessionDir`；改名时补齐旧记录原目录，目录不匹配禁止续喂，需重新派发。远端继续使用 `remoteSession.dir` 校验。
- 自动写 WP 或续喂期间本地进程退出、重启对账发现会话消失、续喂收到会话失效（含 `-32004` 未加载）时都会记录错误，但保留已确认的 flag 和 solved 状态；会话失效后不再自动重试收尾。

## 3. 状态持久化

- 首次变更后约 500ms 保存最新值（防抖），连续更新不会无限推迟；保存失败每 2 秒重试并提示。
- 板块与模板先完整验证再更新，错误请求不留下部分修改。
- 损坏的运行数据明确报错并停止启动，避免用空状态覆盖。
- 未捕获异常先同步落盘全部状态再退出，防丢防抖窗口内的数据。

## 4. 日志与流

- 文本增量来自 `session/event` 的 `model.streaming {kind:"text_delta", delta}`；必须先 `session/subscribe {sessionId, deliveryKind:"desktop-continuous"}`，不订阅收不到文本（协议实测结论）。
- 回合边界三信号（任一即可，需去重）：`turn.completed` / `operation-event kind=turn-completed` / `state.updated reason=prompt_completed`。
- `FLAG:` / `CANDIDATE:` 按完整行识别；最后一行没有换行时，在回合结束时补齐检测，避免流式分块截断 flag。裸 `flag{...}` 由可配正则（`flagRegex`）命中。
- 日志缓冲每 200ms 批量落盘 `session.log`（回合中即时落盘）；空缓冲跳过题目查找，有待写日志时只构建一次题目索引。
- 写失败保留缓冲并重试；单会话待写缓冲最多 4M 字符，超出舍弃最旧部分并提示。仍有未保存日志时不能删除题目。
- 文本 SSE 带 `sessionId`、`streamId`、`offset`；`/api/state` 的 `logTail`、`logOffset`、`streamId` 配对用于断线恢复。偏移按 JavaScript 字符串长度计数，流标识改变时重置对应终端。
- child/stdin/stdout/stderr 错误归并为一次断开；待响应 RPC 被拒绝后恢复服务。单个未终止协议行上限 8M 字符，超出只关闭对应子进程。
- 没有实时订阅者时跳过 SSE 序列化。

## 5. 竞态与一致性防护

- **慢请求**：在读取完请求体后重新确认题目/板块仍存在，避免删除后的旧请求建立幽灵会话或修改目录；重启前的预检结果不会覆盖新的预检。
- **续喂超时**：若已收到本轮输出或工具事件，保留服务确认的运行/验旗状态；只有明确失效的会话才标记中断并释放槽位。
- **卡片编辑**：按同题提交顺序执行，晚到响应保留较新的实时状态，较早发起的状态快照保留随后保存的字段。
- **自定义字段**：仅提交修改项，后端合并后验证，避免连续修改或不同标签页修改不同字段时丢值；同一字段以服务端最后处理的修改为准。
- **板块字段定义**：同一页面按板块串行保存字段列表快照，防止连续编辑或新增字段的请求乱序覆盖；这与卡片的字段值合并是不同路径。
- 板块字段的待保存草稿跨设置面板关闭/重开保留；旧状态响应不能覆盖较新的保存，失败后回拉并更新当前板块编辑面板，后续权威状态到达后释放草稿。
- 重置令牌成功时同步关闭登录遮罩；迟到的重置结果不能覆盖用户随后发起的登录。
- **附件删除**：逐项执行，接口返回剩余清单并立即更新索引，防连续点击删错文件。新页面的下载/删除请求附带预期文件名 `?name=...`；另一标签页改过附件索引后文件名不匹配返回 `409`。旧 API 客户端可省略该参数。
- **续喂成功后的刷新失败**：提示并恢复控件，不让输入框一直禁用。

## 6. 附件上传边界

- 附件按 `maxUploadMB`（默认 4096，单位 MB）计量，超限返回 `413` 且不落盘、不进附件索引；JSON 请求体另有 2MB 上限。
- 文件 / ZIP **复制保存**到题目录；同题连续拖入按批次顺序上传。
- 上传中或仍有失败文件时阻止单题及整板块派发；派发预检、初始化或排队期间暂停上传与附件删除，避免附件漏入提示词或派发时消失。
- 上传中断保留原附件；待重试文件只保留在当前页面内，刷新或关闭页面会丢失，需重新拖入。
- 缩减快速录入卡数量时，含待传附件的卡片保留；隐藏再显示板块仍可继续重试。
- 上传、元数据与日志写入先验证实际题目目录，拒绝指向 `tasks/` 外的目录链接；现有写入目标须为普通文件且没有硬链接，避免通过链接改写题目目录外的文件。改名也先验证原目录，非法运行状态不能移动外部目录。

## 7. 内存上限

- 浏览器终端缓存上限 `256 * 1024` 字符（文本与标记内容均计入）；超限移除较旧条目，必要时裁剪超长条目。完整输出仍可下载日志。
- 缓存裁剪同步重建终端 DOM，释放已丢弃条目的渲染文本；批量删除缓存条目只移动数组一次。
- 大输出裁剪时复制保留的短文本，释放被字符串切片引用的旧大块内存；日志重试成功后回收终态缓存。
- 终端文本与标记均限最近 4000 个内容行，批量文本先跳过会被丢弃的行。
- 服务端每会话环形缓冲 `ringBufferKB`（默认 128KB）；SSE 单客户端写缓冲超 4MB 自动断开（事件与心跳都检查，半死连接不触发 close，靠此兜底）。
- 内存专项的复现、测量和限制见 `docs/audit-memory-2026-11-05.md`。

## 8. 安全边界

- ⚠ **不要把 7891 暴露到公网**：无 HTTPS，token 是唯一防线，仅供内网 CTF 场景。
- 访问令牌常数时间比较（先哈希定长再 `timingSafeEqual`）；页面响应带 `X-Frame-Options: DENY` 与 `Referrer-Policy: no-referrer`。
- indexer 只允许触碰自己创建的 `sess_` 前缀行；写前备份到 `data/index-backups/`（30 秒内连续写入复用同一快照——索引行可由 challenges.json 重建，快照只作兜底）。备份用 SQLite `VACUUM INTO`（含已提交 WAL 数据）；备份失败跳过索引写入。
- 下载由浏览器直接流式保存，校验当前令牌和实际文件路径；文件原路径及真实目标均须在本题目录内。
- ⚠ SQLite 的 `LIKE 'sess_%'` 中 `_` 是通配符，会连 `session_` 原生行一起命中——前缀过滤必须用 `substr(task_id,1,5)='sess_'`（2026-10-29 事故教训，已写进 console.js 注释）。

## 9. 模板升级

首次加载时只升级内容与已知旧出厂模板**完全一致**的文本；自定义提示词、变体名称和新增变体保留。`{{题目录}}`、`{{附件清单}}` 使用实际绝对路径，`{{项目根目录}}`、`{{根规则}}` 不受自定义字段覆盖。

## 10. 相关文档

| 文档 | 内容 |
|---|---|
| `README.md` | 项目门面 + 快速开始 + 功能一览 |
| `docs/usage.md` | 操作手册（面向操作者） |
| `docs/console-design.md` | 最初设计蓝图（含实现时确认的协议细节） |
| `docs/zcode-integration.md` | app-server 协议实测（接口、字段、过滤条件） |
| `docs/agent-brain.md` | brain/ 移植说明与接入机制 |
| `docs/audit-*.md` | 历轮审计与修复记录 |
