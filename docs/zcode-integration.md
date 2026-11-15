# CTF 任务调度系统 —— ZCode 集成协议与验证范围

> 环境:zcode 0.17.0 桌面版(Windows,`D:\Zcode`),验证日期 2026-10-28。
> 2026-11-13 升级到桌面 3.18.2 / CLI 0.17.1:离线对比安装包,桥接用到的宿主方法、CLI 参数结构、错误码和任务索引列均未见不兼容(新增的 `tasks.worktree_root`、`task_purge` 不影响写入);尚未做实机回合,升级后的首次验证仍需跑 `probe/native-session-check.cjs`。更新器重启的桌面不带调试端口,需完全退出后用「启动控制台.cmd」启动。
> 本地协议记录始于 2026-10-28；远程身份与桌面恢复边界于 2026-11-08 补充验证。单独的 headless 续喂成功不能代替桌面端打开验证，详见 `audit-2026-11-08.md`。

## 当前接入（2026-11-09）

默认控制台通过 `desktop-client.cjs` 连接本机桌面调试端口 `9231`，使用桌面宿主的原生服务创建、配置、发送和停止会话；任务标题经原生任务服务更新。模型来自桌面账户与模型服务，包括 Start Plan。远程任务按主机、用户、端口、根目录精确匹配身份；项目未在桌面打开时由桥接按需打开，见 3.2.2。

完整历史通过 `conversationRowsRangeV4` 读取，用户输入、助手文本、工具结果各自保留；旧 `readSessionMessages` 在当前安装中存在消息字段校验不兼容，不能用其失败判定历史丢失。控制台只推送助手公开文本。送达核对只认带唯一标识的原始用户输入，不能把助手回显算作回执。

此前隔离实机测试已验证 Start Plan / GLM-5.3-Flash 的流式答复、终端工具结果、原生历史读取和新连接恢复。2026-11-09 的发送性能修改仅完成隔离协议与浏览器测试：本次桌面调试端口不可用，未复验真实模型首字延迟或真实远程吞吐。默认入口依赖安装版本的桌面内部服务接口，升级后须重跑 `probe/native-session-check.cjs`。该脚本使用一个真实模型回合，工作目录隔离；现在使用独立桥接订阅，可与控制台并存。报告包括准备、发送确认、首个活动、首段公开文本及回合结束时间，测量范围是直接桥接调用，不能代表浏览器点击发送的端到端延迟。

本轮移除原生路径额外的模型连通性生成；派发在 `session/create` 中携带模型、推理等级和模式，已热续喂只调用一次 `session/send`（携带 `modelSelection`），设置在别处变更时由桥接的 `settings` 信号触发下次重新读取，不重复恢复/订阅（2026-11-10，见 [本轮审计](audit-2026-11-10.md)）。桥接不再返回这些调用用不到的完整历史快照。订阅与客户端独立清理、发送确认不确定时保留会话，详见 [性能审计](audit-2026-11-09-performance.md)。下述旧预检协议仍用于保留的 headless 路径。

以下为先前独立 app-server 路径的协议与排障记录，直写索引、API-key 渠道限制、手动刷新要求均指该旧路径。

## 0. 旧 app-server 架构

**Web 做任务入口和结果监听,ZCode 做 Agent 引擎,桌面端做人工观测/干预面板** —— 三者通过一条已经跑通的链路连接:Web 后端经 `app-server` 协议建会话跑题,按"原生格式"直写桌面版任务索引,桌面端点一下列表刷新(或搜索/重启)即可看到新任务,与手工创建的会话完全同权(可归档、可置顶、可点开继续聊)。

```
┌─────────────┐   ①上传题目/附件    ┌──────────────────────┐
│   Web 前端   │ ─────────────────→ │     Web 后端(调度器)   │
│  (任务/结果) │ ←───────────────── │  队列·并发·flag 提取   │
└─────────────┘   ④事件流:flag/暂停 └──────┬───────┬───────┘
                                           │       │
                    ②app-server 协议(stdio)│       │③写 tasks-index.sqlite
                                           ▼       ▼
                              ┌────────────────┐ ┌──────────────┐
                              │ zcode 会话(跑题)│ │ 桌面版任务列表 │
                              │ 每题一个会话     │ │ 即时出现,原生  │
                              └────────────────┘ │ 同权管理      │
                                                 └──────────────┘
                                    ⑤人工干预:桌面端点开会话直接接手
```

## 1. 运行时入口

| 入口 | 位置/命令 | 用途 |
|---|---|---|
| CLI 运行时 | `node D:/Zcode/resources/glm/zcode.cjs` | 一切调用的载体 |
| 一次性 headless | `zcode.cjs -p "指令" --cwd <dir> --mode yolo --json [--attach 文件] [--resume sess_xxx]` | 简单单发任务 |
| **app-server(本项目用)** | `zcode.cjs app-server`(stdio 常驻) | 多会话、切模型、事件流、用量 |
| 渠道注册表 | `~/.zcode/v2/provider_config.json` | 全部渠道 apiKey/baseUrl/模型清单 |
| 桌面版任务索引 | `~/.zcode/v2/tasks-index.sqlite` | 桌面端任务列表的数据源,直写它 |
| 主会话库 | `~/.zcode/cli/db/db.sqlite` | 会话内容存储,app-server 自动写,**不要碰** |
| 凭据 | 自动共享桌面版登录态 | 无需额外认证 |

设置 `ZCODE_DATA_BASE_DIR` 时，控制台和 CLI 使用该目录下的 `.zcode/`；设置 `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` 时，模型列表读取该文件。相对路径统一以 app-server 的工作目录（本仓库根）解析。索引路径和模型发现必须与实际启动的 CLI 环境一致，不能固定回退到用户主目录。

## 2. app-server 协议规范

### 2.1 消息格式

stdio 上**每行一个 JSON**。注意:**不是标准 JSON-RPC,禁止带 `jsonrpc` 字段**(带了直接报 Invalid ZCode Protocol message)。

```jsonc
// 请求:{ id, method, params }
{"id": 1, "method": "session/create", "params": {...}}
// 响应:{ id, result } 或 { id, error:{code, message, data} }
// 通知:{ method, params }   (无 id)
```

### 2.2 会话生命周期(最小可用序列)

```
1. session/create   params: { workspace: { workspacePath: "真实绝对路径", workspaceKey: "同路径" } }
   → result.session.sessionId, result.session.traceId
   本地 workspaceKey = workspacePath；远程 workspaceKey = workspaceIdentity。
   远程 create/resume 必须同时传 workspaceIdentity，不能只给远程 workspaceKey。

2.  (必须)应答服务器反向请求 session/requestRuntimePreferences
   → 回 { nativeSearchEnhancementsEnabled: false },否则 create 15 秒超时

3. session/setModel  params: { sessionId, model: {
     providerId: "zai-api",            // provider_config.json 里的渠道 id
     modelId: "GLM-5.3",               // 该渠道下的模型名
     options: { reasoningLevel: "high" } // 支持推理等级的模型必填,缺失直接报错
   }}
   → 每个会话独立切渠道/模型,互不影响 → 这就是"多渠道混用"的支撑点

4. session/send      params: { sessionId, content: "题目指令..." }
   → 立即 ack;结果通过事件流异步推送

5. 收事件(无需 subscribe,建会话后自动推送):
   - state.updated              → patch.status / patch.mode / reason("prompt_started"等)
   - computer-use/operation-event → kind:"turn-started" 等回合事件
   - process/mcpTelemetry        → MCP 挂载情况(全部 MCP 自动跟随会话)
   - 会话正文中模型输出亦经事件通道到达,Web 端按 sessionId 过滤即可
```

### 2.3 全部已确认的协议方法

`session/create | list | read | messages | events | send | stop | close | fork |
compact | goal | resume | debug | subagents | subscribe | usage |
setModel | setMode | setThoughtLevel | requestRuntimePreferences`,
`provider/refreshRegistry | testModelConnectivity | updateAccountConfig`,
`mcp/list | readResource`, `automation/*`, `interaction/requestPermission | requestUserInput`(自动化场景直接批准/回填即可)。

`session/usage` 可查会话用量 → Web 端成本面板的现成接口。

本进程未加载的会话(如 app-server 重启后的旧会话)调用 send/subscribe/read/stop 均返回 `-32004`:进程尚未建过会话时消息为 `Session is not active: <id>`,建过之后为 `Session runtime is not ready`。按错误码判断会话失效,不能只匹配消息文本(2026-11-08 核对 CLI 实现)。

### 2.4 权限模式

会话默认 `mode: "build"`。无人值守解题用 yolo;**搜索路(writeup 检索)建议 plan 模式**(只读,安全且省心):`session/setMode` 或 create 后设置。

## 3. 桌面端可见性 —— 核心配方(本项目最大踩坑点)

### 3.1 行为模型(逆向确认)

- 桌面端任务列表的唯一数据源是 `tasks-index.sqlite` 的 `tasks` 表;
- 桌面端**只在启动时**从主会话库(db.sqlite)迁移同步一次外部会话 → app-server 建的会话平时不可见,重启才冒出来(这就是最初"看不到会话"的原因);
- 列表查询的硬过滤条件(从 app.asar 提取的 SQL):

```sql
WHERE deleted = 0
  AND coalesce(cli_deleted, 0) = 0
  AND cli_created_at IS NOT NULL     -- ★ 外部直插行必须补齐 cli_* 字段族,否则永被过滤
  AND provider = 'glm'               -- ★ 列表只接受 glm provider(2026-10-30 复核 app.asar 补充)
  AND workspace_key IN (当前工作区范围)
```

- 结论:**调度器建完会话后,自己往 tasks 表插一行"原生格式"的记录**——插行解决"可见性与可管理性"(字段合规、归档置顶正常、重启后必然可见),但**不解决"运行中实时可见"**(见下一条)。
- **运行中不可见的根因:列表刷新是事件驱动而非轮询**(2026-10-30 逆向+实测确认):桌面端 UI 经 `subscribeControllerV4 topic=controller/workspaces` 收自身 controller 进程的 snapshot+deltas 推送,只在收到 `task_created`/`workspace_task_list_changed` 等事件时刷新列表。调度器/probe 用的是**独立 app-server 实例**,建会话只写共享 SQLite、不产生任何 controller 事件 → 运行中新插行/更新行均不可见(实测:18:35 完成的会话到 23:19 重启前不可见;本节此前"即时刻出现、无需重启已实测"为误判,已修正)。
- **不重启让新行出现 = 触发一次全量查询**,按成本从低到高(2026-10-30 逆向 `useGlobalTaskList`/`windowControllerTaskListRegistry` 确认):
  1. 任务列表的**强制刷新**:`useGlobalTaskList` 暴露 `refresh()`,每次调用 `manualRefreshSerial+1` → 列表缓存 key 必变 → 强制重查 SQLite,外部新行立刻出现(逆向确认该函数存在并被 UI 消费;入口应为列表上的刷新按钮,未逐像素定位,实操时在任务列表页找刷新图标/菜单项);**首选,无需重启**;
  2. 改变查询条件:搜索框输入、切归档/置顶页签(注意同 query 回退可能命中 UI 结果缓存,以刷新动作为准);
  3. 切换页面使列表组件卸载重挂载(重新订阅 controller 收 snapshot 时会清缓存重查);
  4. 重启桌面端(必然生效,兜底)。
  实时战况以控制台 SSE 为准,桌面端列表定位"事后管理"。纯外部进程无法自动触发以上任一动作(桌面端不监听本地端口、无按 taskId 打开的深链、列表事件只有其 controller 内部产生);若确需全自动,唯一路径是给桌面端加 `--remote-debugging-port` 用 CDP 注入点击,侵入性强且升级易碎,未采用。

### 3.2 INSERT 配方(照抄即可)

```sql
INSERT INTO tasks (
  workspace_key, workspace_path,        -- 所选项目的身份键与真实路径
  workspace_identity,                  -- 本地 NULL；远端必须与 CLI 的 workspaceIdentity 一致
  task_id,                              -- app-server 返回的 sessionId (sess_uuid)
  title,                                -- 题目名,后续可 UPDATE(如 "✅ web1 - flag{...}")
  task_status,                          -- running / completed
  provider,                             -- ★ 固定填 'glm'(桌面端原生值,勿填渠道id)
  mode,                                 -- 'build'
  model,                                -- 展示用,如 'zai-api/GLM-5.3'
  created_at, updated_at,               -- 毫秒时间戳
  pinned, archived, deleted,            -- 0
  title_overridden,                     -- ★ 必须填 1,见下方"自动改名"坑
  meta_json,                            -- 见下(titleOverridden 同样必须 true)
  host_id, root_path, project_id,       -- ★ 抄同工作区原生行的值(SELECT ... WHERE task_id LIKE 'session_%')
  cli_title, cli_title_source,          -- 格式化标题, ★ 'custom'(见下方"标题锁定"坑)
  cli_created_at, cli_updated_at,       -- ★ NOT NULL,过滤条件,毫秒时间戳
  cli_last_outcome,                     -- 'running' / 'completed'
  cli_deleted,                          -- 0
  handoff_pending                       -- 0
)
```

`meta_json` 结构:

```json
{"taskId":"sess_...","traceId":"...","title":"web1","workspacePath":"C:\\...\\ctf-web-zcode",
 "createdAt":1793...,"updatedAt":1793...,"mode":"build","model":"zai-api/GLM-5.3-Flash",
 "thoughtLevel":"high","provider":"glm","status":"running","target":null,"titleOverridden":true}
```

**★ traceId 非空是硬约束(2026-10-31 实测踩坑)**:桌面端 meta schema 要求 `traceId` ≥1 字符,空串会让整份 meta_json 被拒(`读取 task index meta_json 非法`)——列表能显示,但**桌面端点开接手时 resume 失败**,报 `Gen UI output root and workspace must be absolute`(meta 被拒 → 桌面端恢复参数回退出错 → 撞上路径校验),横幅「初始化失败,暂时无法发送」。取值:session/create 返回的 `traceId`,缺失时回退 `sessionId`。修复坏行后重开/重试即恢复。

**★ 路径转义教训(2026-10-31)**:一切携带路径的协议测试**必须走脚本文件**(如 `probe/resume-desktop-surface.cjs`),禁止内联 `node -e "..."`——bash 双引号 + JSON 双层转义会把 `C:\Users\...` 吃成 `C:Userslenovo...`,制造出"resume 失败"的假象污染判断(demo5 排查时两次被此坑误导)。桌面端 resume 的自检模板:`node probe/resume-desktop-surface.cjs <sessionId>`(以 `--surface desktop` 同款方式验证可接手性)。

**★ 标题锁定坑(实测踩过,`cli_title_source='custom'` 是决定性标记)**:桌面端会用模型输出自动生成标题且**运行中实时回写**——只设 `title_overridden=1` 不够:用户在桌面端打开会话后,桌面端把 `cli_title_source='default'` 视为"无正式标题",照样重新生成并清掉 `title_overridden`(demo6 实测)。桌面端同步 SQL(逆向确认)只认 `'custom'` 为"用户自定义标题"并永不覆盖:`WHEN cli_title_source='custom' AND ?<>'custom' THEN cli_title`。所以 INSERT 必须:

1. `title_overridden=1` + `meta_json.titleOverridden=true` + **`cli_title_source='custom'`**(三者缺一不可);
2. `session/send` 的首条消息开头别放长段指令(会被截断当标题)——题目上下文放附件或后续消息。

**标题格式约定**:`re-{题名}-{状态}`,状态词映射(demo 系列实测后定为 console.js 的 `INDEX_STATUS_LABEL`):`draft=未派发 / queued=排队中 / running=解题中 / idle=待续喂 / solved=已解出 / failed=失败 / interrupted=中断`,如 `re-ezsql-已解出`。调度器在派发和每次状态变更时按此格式 UPDATE。

状态更新必须同步 `title`、`cli_title`、`task_status`、`cli_last_outcome` 与 `meta_json` 的标题、状态和更新时间；只更新 `title` 会被桌面端保存的自定义 `cli_title` 覆盖。`meta_json.status` 仅接受 `running/completed/error`，索引的 `interrupted` 应映射为元数据的 `error`。外部写入不产生桌面刷新事件，新标题在重新查询后可见。

### 3.2.1 远程身份与旧会话修复（2026-11-08）

必须保持四处一致：RPC 的 `workspaceIdentity`、核心会话的 `workspace_id`、索引的 `workspace_identity`、`meta_json.workspaceIdentity`。真实文件路径仍使用 `workspacePath`。仅让任务行显示在正确项目下，不能证明会话可被该项目恢复。

旧版桥接遗漏身份时，先备份核心会话库与任务索引，校验精确会话 ID、原项目、主机和目录，再使用 CLI 自带的 `v4/conversation/subscribe`：主题为 `sessions-index/<workspaceIdentity>`，传完整 workspace 和 `legacyTaskIds: [精确会话ID]`，完成后取消订阅。该接口只认领显式名单中目录一致且身份为空的会话；不要自行批量重写核心会话库。随后补齐同一索引行的身份元数据。

修复验收必须使用完整远程 workspace，在全新 `--surface desktop` 进程中执行恢复与 `session/lifecycle/ensureReady`，确认 `state: ready`、`lastError: null`；再关闭并重新打开桌面标签验证。不能用缺少身份的原桥接参数自证恢复成功。

### 3.2.2 远程项目按需打开（2026-11-12）

桌面只在远程项目的标签页首次显示时才建立 workspace 会话：主机显示在线、侧栏列出项目、桌面里一切正常，渲染进程服务仓库的 `sessionsById` 仍可以是空的。旧桥接只在 `sessionsById` 里找，于是报「未找到已连接的远程项目」并无限重试，直到有人在桌面点开该项目。

现在 `desktop-client.cjs` 找不到会话时按桌面自己的步骤打开（与点击项目同一路径，`GI` → `open-project`）：

1. `remoteProjectService.readDirectory()` 按 SSH 主机/账号/端口和根目录定位唯一的主机与项目条目；
2. `remoteProjectService.connectHost(hostId)`、`projectService.prepareSession({ projectId, hostId })` 取得权威的 `workspaceIdentity`；
3. `window.zcode.connectRemote(host.target)`（凭据由宿主按 `passwordCredentialKey` 解析，桥接不接触密码），会话先注册在 `/`；
4. `window.zcode.bindRemoteWorkspaceSessionContext(...)` 绑定到项目目录，等 `sessionsById` 出现该身份。

同一项目的并发请求共用一次打开，不同项目串行；失败时 `disposeRemoteSession` 并从仓库注销半开会话。此后在桌面点开该项目会复用这条会话。桌面没有该连接或该项目时返回 `REMOTE_PROJECT_MISSING`（配置问题，不重试）；连接中或打开失败返回 `REMOTE_PROJECT_NOT_READY`（控制台自动重试）。

只调用 `disposeRemoteSession` 而不注销仓库条目，会留下服务调用永不返回的条目并让后续请求超时；诊断脚本也须成对执行。升级 zcode 后用 `probe/desktop-client-test.cjs` 的按需打开用例和真实桌面各验一次。

### 3.2.3 原生标题同步的时机（2026-11-13）

`session/create` 只在运行时里建会话，SQLite 的 `session` 行要到第一个回合开始（`ensureSessionPersisted`，早于 `turn.started` 事件）才写入。此前调用 `renameTask` 会走到 `updateSession` 的回读，报 `v4 command renameSession failed (fault.command.executionFailed): Session not found after write: <sid>`——旧实现派发后立即改名，每次派发都会打出这条错误，标题也没改成。

现在 `startSession` 给新会话打 `unpersisted` 标记，`indexer.updateTask` 见到标记直接返回；会话的第一个事件到达时（`touchSession`）清标记并补发当前标题。实测（ZCode 3.17.2）：首回合前改名必失败，`turn.started` 到达后改名成功。恢复的旧会话没有该标记，行为不变。

### 3.3 操作红线

1. **写索引前必须备份**:`cp tasks-index.sqlite tasks-index.sqlite.bak-$(date)`(本次开发中一次 SQL 通配符写宽 `LIKE 'sess_%'` 误伤了 `session_` 前缀的原生会话,靠备份恢复);
2. 只 INSERT/UPDATE 自己创建的 `task_id`(sess_ 前缀),**永远不要动** `session_` 前缀的行;
3. 索引库 schema 带版本迁移机制(`tasks_schema_migration` 表),桌面版升级后字段可能变 —— 调度器启动时先 `PRAGMA table_info(tasks)` 校验再写;
4. 该库被桌面版进程持有,写操作要快进快出(WAL 模式),失败重试即可。

## 4. 多渠道混用

- 渠道清单在 `~/.zcode/v2/provider_config.json`:`providerOrder`(顺序)+ `providerConfigRules`(每渠道 apiKey/baseUrl/api 类型/`personalModelIds` 模型清单);
- **★ app-server 注册表的模型清单 = 各渠道 `personalModelIds` 的并集**(2026-10-31 枚举实测):默认 zai-api 只暴露 `GLM-5.3`;要用其它模型(如 `GLM-5.3-Flash`)**必须先把它加进对应渠道的 `personalModelIds`**,否则 setModel 报 "Provider Registry 中不存在 Model";
- **桌面端内置渠道不在 CLI 注册表**:桌面会话用的 `account:bigmodel-start-plan`(GLM Coding Plan)等 builtin 渠道,app-server 注册表里没有;实测改 `setting.json` 的 `enabledBuiltinAgentCliProviders` 也无效(需桌面重启传播,且未验证生效)。**调度器一律用 provider_config.json 里的 API-key 渠道**(zai-api 已实测可用);
- **会话级切渠道**:`session/setModel` 指定 `{providerId, modelId, options.reasoningLevel}`,一题一路、一路一个渠道,渠道挂了换下一个重发即可;
- **连通性预检**:`provider/testModelConnectivity` 的 params 形状是 `{ workspace:{workspacePath,workspaceKey}, selection:{providerId,modelId} }` → 成功返回 `{success:true}`(不要传扁平的 providerId/modelId,会被 -32602 拒掉);
- 枚举注册表的方法:建会话 → setModel(任意合法模型)→ subscribe → send,`state.updated` 事件的 `patch.model.available` 携带全量清单(`probe/model-probe.cjs`);
- 进程级隔离(可选):环境变量 `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` 可为某个 app-server 进程指定独立渠道配置文件;
- 已知坑:CLI `-p` 模式**没有** `--model` 参数,模型跟配置默认(默认 `z-ai/glm-5.2` 在本账号无渠道,报 503 "No available channel")→ 所以调度器必须走 app-server + 显式 setModel。

## 5. CTF 调度器落地设计

### 5.1 每道题的处理流

```
① Web 上传题目(附件、描述、分类、赛题链接)
② mkdir ctf-web-zcode/tasks/<题名>/ ,附件落盘
③ app-server 会话A(搜索路, plan 模式):
   "搜索该题(比赛名+题名)的公开 writeup/已知解法,输出要点"
④ app-server 会话B(解题路, yolo 模式):
   "题目描述:...,附件在当前目录,分类:web/pwn/...,开始解题"
   └─ 若 A 先命中 writeup → 会话C(或续B)注入 writeup 摘要
⑤ 事件流中提取 flag(正则 flag{...} 等按赛制)
⑥ 自动提交 CTFd → 失败则把回显发回原会话继续(会话天然有上下文)
⑦ 全程同步 UPDATE tasks-index 行:标题带状态,桌面端重新查询后可见
```

### 5.2 模块划分建议

| 模块 | 职责 | 要点 |
|---|---|---|
| `zcclient` | app-server 协议客户端 | 封装 §2 序列;必须实现 requestRuntimePreferences 应答;请求/通知多路分发 |
| `indexer` | tasks-index 写入器 | §3.2 配方;启动校验 schema;写前备份;只碰自己的 sess_ 行 |
| `scheduler` | 队列与并发 | 本机同时 2~4 个活跃会话;单题超时/轮次上限;渠道故障切换 |
| `flagmon` | flag 提取 + CTFd 提交 | 事件流过滤;提交失败回喂会话 |
| `web` | 上传 UI + 实时看板 | SSE 推事件流到页面;题目卡片状态机 |

### 5.3 当前实现与验证入口

`console.js` 的 `ZcClient` 与 `indexer.insertTask` 是协议与索引写入的当前实现；`probe/regression-test.cjs` 在临时 SQLite 数据库验证完整字段、精确前缀和重试边界。

早期完整行写入与深链实验脚本已清理。深链 `zcode://workspace/open?path=<目录>` 仅作为历史协议线索保留，当前控制台不使用。

### 5.4 离线核对补充（2026-11-15，桌面 3.18.2 / CLI 0.17.1）

以下只读了安装包（`D:/Zcode/resources/glm/zcode.cjs`），没有连接桌面，也没有发真实回合。

**`session/send` 的附件字段。** 参数 schema 只要求 `attachments` 是对象数组，任何形状都能通过校验；真正决定附件去留的是提示词入口的归一化函数（`sendInput({ attachments: M4c(...) })`）。它按 `kind` 分支，读 `filename` / `mimeType` / `localPath` / `dataBase64`（文件类另读 `textContent`），`kind` 缺失或不认识时返回空、该附件被整条丢弃，不报错。因此：

- 图片附件写 `{ kind: 'image', filename, mimeType, localPath }`（或 `dataBase64` 代替 `localPath`）。
- `{ type: 'image', path }` 是归一化之后的内部形状，直接这样发会被丢掉。理论题经桌面作答的截图此前就是这样发的。
- 这一结论只来自读代码；模型是否真的看到图，要用账号渠道实发一张截图确认。

**会话事件里与文本增量相邻的类型。** 公开事件枚举包含 `session.updated`、`message.upserted`、`part.started` / `part.delta` / `part.upserted`、`tool.updated`、`permission.requested` / `permission.resolved` 等；`model.streaming` 的 `payload.kind` 除 `text_delta` 外还有 `reasoning_delta`、`tool_input_delta`。桥接只把 `model.streaming` 的 `text_delta` 当作公开文本，其余要么不转发、要么折算成每秒最多一条的 `activity`。合包逻辑不假设 token 之间没有别的事件：不转发的事件只放行已等满一个窗口的文本（见 internals §4）。真实回合里每个 token 之间到底穿插哪些事件，没有抓包数据（现有的 `probe/capture-sub2.jsonl` 只含 2 条文本增量）。

## 6. 已知限制(设计时绕开)

1. **任务行状态是快照**:桌面端不会自动跟随会话实时变化,依赖调度器主动 UPDATE;
2. **外部会话点开后**:桌面端通过同一主库读取,内容同步无碍;但调度器与人工同时操作同一会话时,轮次会互相排队(send 是串行的),这其实是想要的语义;
3. CLI `-p` 模式不可切模型 → 统一走 app-server;
4. 默认模型 `z-ai/glm-5.2` 当前渠道不可用(503)→ setModel 到 GLM-5.3 及以上;
5. 索引库 schema 随版本漂移风险 → 启动时校验(§3.3-3)。

## 7. 验证状态一览

| 能力 | 状态 |
|---|---|
| app-server 建会话/发消息/收事件 | ✅ 实测(70+ 事件,MCP 自动挂载) |
| 会话级切渠道+模型+推理等级 | ✅ 实测(zai-api/GLM-5.3-Flash high,真实回复;注册表枚举+预检形状见 §4) |
| 模型清单扩展(personalModelIds) | ✅ 实测(加入 GLM-5.3-Flash 后注册表即暴露并成功出话) |
| 会话出现在桌面端列表(不重启) | ✅ 实测(完整字段直写索引 + 点列表刷新按钮即现;纯 INSERT 不实时刷新——列表事件驱动,见 §3.1) |
| 归档/置顶与原生会话同权 | ✅ 用户确认 |
| 事件流提取模型输出/状态 | ✅ 机制确认(工程化封装待做) |
| 行内 UPDATE 实时刷新 | ⚠ INSERT 已验证,UPDATE 预期同路径,首次联调时确认 |
| CLI headless(-p) | ✅ 可用但不可切模型,仅作旁路 |
| **控制台生产路径全链路** | ✅ 2026-10-31 实机联调:建题→派发(GLM-5.3-Flash)→索引行(`re-联调自检-解题中`,custom 锁定,traceId 非空)→桌面端 resume 可接手→停止(`re-联调自检-失败`+error)→删除→行清除,全程无错 |
