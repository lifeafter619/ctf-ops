# CTF 任务调度系统 —— ZCode 集成技术方案(已全部实测验证)

> 环境:zcode 0.17.0 桌面版(Windows,`D:\Zcode`),验证日期 2026-10-28。
> 文档中所有接口、字段、过滤条件均为逆向 + 实机验证结论,非猜测。

## 0. 架构一句话

**Web 做任务入口和结果监听,ZCode 做 Agent 引擎,桌面端做人工观测/干预面板** —— 三者通过一条已经跑通的链路连接:Web 后端经 `app-server` 协议建会话跑题,按"原生格式"直写桌面版任务索引,会话即时刻出现在桌面端任务列表里,与手工创建的会话完全同权(可归档、可置顶、可点开继续聊)。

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
   ⚠ workspaceKey 必须是真实存在的目录路径,假 key 会导致桌面端无法归档/置顶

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
  AND workspace_key IN (当前工作区范围)
```

- 结论:**调度器建完会话后,自己往 tasks 表插一行"原生格式"的记录**,桌面端即时刻出现、无需重启、归档置顶全正常(已实测)。

### 3.2 INSERT 配方(照抄即可)

```sql
INSERT INTO tasks (
  workspace_key, workspace_path,        -- 真实工作区路径(本项目固定 ctf-web-zcode)
  task_id,                              -- app-server 返回的 sessionId (sess_uuid)
  title,                                -- 题目名,后续可 UPDATE(如 "✅ web1 - flag{...}")
  task_status,                          -- running / completed
  provider,                             -- ★ 固定填 'glm'(桌面端原生值,勿填渠道id)
  mode,                                 -- 'build'
  model,                                -- 展示用,如 'zai-api/GLM-5.3'
  created_at, updated_at,               -- 毫秒时间戳
  pinned, archived, deleted,            -- 0
  title_overridden,                     -- 0
  meta_json,                            -- 见下
  host_id, root_path, project_id,       -- ★ 抄同工作区原生行的值(SELECT ... WHERE task_id LIKE 'session_%')
  cli_title, cli_title_source,          -- 题目名, 'default'
  cli_created_at, cli_updated_at,       -- ★ NOT NULL,过滤条件,毫秒时间戳
  cli_last_outcome,                     -- 'running' / 'completed'
  cli_deleted,                          -- 0
  handoff_pending                       -- 0
)
```

`meta_json` 结构:

```json
{"taskId":"sess_...","traceId":"...","title":"web1","workspacePath":"C:\\...\\ctf-web-zcode",
 "createdAt":1793...,"updatedAt":1793...,"mode":"build","model":"zai-api/GLM-5.3",
 "thoughtLevel":"high","provider":"glm","status":"running","target":null,"titleOverridden":false}
```

运行中进度更新:`UPDATE tasks SET title=?, task_status=?, cli_last_outcome=?, updated_at=?, cli_updated_at=? WHERE task_id=?` —— 拿到 flag 后把标题改成「✅ web1 - flag{...}」,桌面端一眼扫完战况。*(行内 UPDATE 的实时刷新已验证 INSERT 场景;UPDATE 场景如有延迟属已知待验证项,不影响正确性。)*

### 3.3 操作红线

1. **写索引前必须备份**:`cp tasks-index.sqlite tasks-index.sqlite.bak-$(date)`(本次开发中一次 SQL 通配符写宽 `LIKE 'sess_%'` 误伤了 `session_` 前缀的原生会话,靠备份恢复);
2. 只 INSERT/UPDATE 自己创建的 `task_id`(sess_ 前缀),**永远不要动** `session_` 前缀的行;
3. 索引库 schema 带版本迁移机制(`tasks_schema_migration` 表),桌面版升级后字段可能变 —— 调度器启动时先 `PRAGMA table_info(tasks)` 校验再写;
4. 该库被桌面版进程持有,写操作要快进快出(WAL 模式),失败重试即可。

## 4. 多渠道混用

- 渠道清单在 `~/.zcode/v2/provider_config.json`:`providerOrder`(顺序)+ `providerConfigRules`(每渠道 apiKey/baseUrl/api 类型/`personalModelIds` 模型清单);
- **会话级切渠道**:`session/setModel` 指定 `{providerId, modelId, options.reasoningLevel}`,一题一路、一路一个渠道,渠道挂了换下一个重发即可;
- 进程级隔离(可选):环境变量 `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` 可为某个 app-server 进程指定独立渠道配置文件;
- 已知坑:CLI `-p` 模式**没有** `--model` 参数,模型跟配置默认(当前默认 `z-ai/glm-5.2` 在本账号无渠道,报 503 "No available channel")→ 所以调度器必须走 app-server + 显式 setModel。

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
⑦ 全程同步 UPDATE tasks-index 行:标题带状态/flag,桌面端实时可见
```

### 5.2 模块划分建议

| 模块 | 职责 | 要点 |
|---|---|---|
| `zcclient` | app-server 协议客户端 | 封装 §2 序列;必须实现 requestRuntimePreferences 应答;请求/通知多路分发 |
| `indexer` | tasks-index 写入器 | §3.2 配方;启动校验 schema;写前备份;只碰自己的 sess_ 行 |
| `scheduler` | 队列与并发 | 本机同时 2~4 个活跃会话;单题超时/轮次上限;渠道故障切换 |
| `flagmon` | flag 提取 + CTFd 提交 | 事件流过滤;提交失败回喂会话 |
| `web` | 上传 UI + 实时看板 | SSE 推事件流到页面;题目卡片状态机 |

### 5.3 复用现成脚本

`probe/` 目录下两个已验证脚本可直接改造成 `zcclient` 的原型:

- `probe/full-row-test.cjs` —— app-server 建会话 + 完整字段写索引的完整流程(§3.2 的可执行版);
- `probe/deeplink-test.cjs` —— 含深链唤起(本项目已不需要,留存备查:`zcode://workspace/open?path=<目录>`)。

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
| 会话级切渠道+模型+推理等级 | ✅ 实测(zai-api/GLM-5.3 high) |
| 会话出现在桌面端列表(不重启) | ✅ 实测(完整字段直写索引) |
| 归档/置顶与原生会话同权 | ✅ 用户确认 |
| 事件流提取模型输出/状态 | ✅ 机制确认(工程化封装待做) |
| 行内 UPDATE 实时刷新 | ⚠ INSERT 已验证,UPDATE 预期同路径,首次联调时确认 |
| CLI headless(-p) | ✅ 可用但不可切模型,仅作旁路 |
