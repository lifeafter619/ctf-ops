# zcode 远程项目与保留的旧执行器

> 当前只启用本机 zcode 和 zcode 远程项目。自建 SSH Claude/Codex 自 2026-11-08 后续审计起暂停；本文旧引擎部署、协议及实测记录仅为恢复维护保留，不是当前启用步骤。
> 实现于 console.js 的 `RemoteCliExecutor` + 执行器路由层（M1-M4，2026-11-07）。

暂停后不创建旧引擎主机实例，不执行其 60 秒探活，不接受新派发/续喂，不自动重派旧队列。设置页仅管理 zcode，保存时保留旧配置；历史卡片仍显示原归属、路径、结果与日志。混合配置只探测 zcode，也不会把已保存的旧引擎会话自动换成 zcode。要继续历史题，可手动选择本机/远端 zcode 并重新派发。

暂停不阻止终止已有 SSH 回合。配置保存触发调度时，暂停引擎的排队项立即出队并恢复原状态，写入时间线和页面通知；活跃回合仍由操作者停止。

当前接入：设置 → 派发 → zcode 远程项目，填写 SSH 主机、端口、用户和已在桌面打开的远端项目绝对目录，保存后重启控制台。原生路由从桌面已连接服务核对目标并取得项目身份；远程项目不必存在于本机项目表。点击“检查派发条件”分别核对 SSH 文件同步、原生项目及模型/推理配置，不生成测试回复。以下 headless Python 桥接说明用于保留代码维护。

桌面/远程项目仍在加载时显示“连接中”并自动重试（前 30 秒每 2 秒，之后每 10 秒，每次暂时失败滚动顺延，连续失败满 5 分钟才转成人工处理的错误）；配置或 SSH 错误正常显示。重叠检查不会丢掉桌面刚连上后的补查。

选择远程项目后，浏览器上传会等待附件实际到达 `<remoteRoot>/tasks/<题目录>/` 并通过 SHA-256 校验再显示成功。失败保留本机副本；上传和产物回收共用每执行器 2 个并发槽，等待队列最多 64 个。实测记录见 `audit-2026-11-10-uploads.md`。

远程新建会话同时需要 `workspaceIdentity` 和 `projectId`。桥接在预检和创建时，通过已连接远端的 `projectService.readProjects()` 核对主机身份、唯一项目及精确根目录，再把真实项目 ID 传给 `createSession`；项目缺失、已删除或匹配不唯一时停止派发。只传工作区身份会被原生服务拒绝为 `project.remote-project-required`。

原生远程会话在完成、失败、确认停止或恢复时确认回合已结束后，回收产物到本题 `artifacts/remote-<执行器>/`。回收先占用题目传输锁，后续发送（包括自动 WP）等待它完成；重复结束通知不重复回收。完成记录以卡片和会话身份归属，跟踪器释放或下一回合进入准备阶段不会丢掉回收成功/失败记录。

保留的 Python 桥接在发送确认后的提前失败也会结束回合；通知队列连续 1 秒无法入队时明确报错并终止子进程，避免大量通知与大提示词写入互相等待。正常通知突发仍逐条处理；stdin 写入另有 30 秒看门狗，防止完全不读输入的子进程阻塞在 RPC 超时循环之前。

## 1. 架构

```
console.js
 ├─ 执行器 local ：本机 zcode app-server（常驻进程 + 多会话）
 └─ 执行器 ssh:N ：每台服务器一条配置（host/port/user/keyPath/engines/maxSlots）
      每题一个远程工作区  ~/ctf/<题目录名>/
      派发 = scp 类推送(tar over ssh) + spawn ssh 跑 headless CLI
      回合 = ssh → Python 3 监督进程 → 独立进程组内的 CLI；stdout 逐行 JSON → 控制台事件
      退出 = 回合结束 → 自动 tar 拉回产物 → artifacts/remote-<执行器>/
```

与 local 的关键差异：

| 维度 | local（zcode） | ssh（claude/codex） |
|---|---|---|
| 进程模型 | 常驻 app-server，多会话 | **一个回合一个 ssh 进程** |
| 会话号 | app-server 的 `sess_*` | 控制台自生成 `r_*`；引擎原生 id 存 `remoteSid` |
| 续喂 | `session/send` 同进程 | 新进程 `--resume <remoteSid>`（claude）/ `exec resume`（codex） |
| 停止 | `session/stop` RPC | 关闭本地 SSH，远端监督进程收到 EOF 后清理本回合进程组，TERM 超时再 KILL |
| 模型预检 | `provider/testModelConnectivity` | 每 60 秒检查 SSH、CLI 和认证配置；不调用模型、不验证 API 有效性 |
| 桌面索引 | 直写 tasks-index.sqlite | 不写（`sess_` 前缀红线天然隔离） |
| 回合结束信号 | 三信号去重 | 进程退出码 |

并发闸**按执行器分池**：`maxConcurrent` 管 local，每台服务器自己的 `maxSlots`（4C8G 建议 1-2）；一台满载不影响其他池出队。

### 远端 zcode 项目

`remote-ctf` 使用 `engines: ["zcode"]`，`remoteRoot` 为已在 zcode 打开的项目绝对路径 `/opt/remote-ctf`。题目录为 `<remoteRoot>/tasks/<题名>`。`remote/zcode.py` 复用远端安装的 app-server 与登录配置；缺少独立 Node 时使用 zcode 自带的 Electron Node 运行时。每轮新进程，续喂通过 `session/resume` 恢复原生 `sess_*` 会话。

设置 `ZCODE_DATA_BASE_DIR` 时，索引、提供方配置与缓存统一使用该目录；显式提供方配置、端点或测试环境设置优先，不回退到其他端点的缓存。

此引擎在**远端**任务索引写入自己的会话；从现有 `projects/project_roots` 读取真实项目身份，不修改项目、主机、迁移表或主会话数据库。写前用 SQLite backup 包含 WAL 的一致快照，保留 4 份于 `<remoteRoot>/.ctf-ops/index-backups/`；schema 不兼容、项目不唯一、备份失败均停止写入。恢复与状态更新校验会话前缀、项目、主机和工作区，不能修改其他项目的会话。

远程身份必须同时写入创建/恢复请求的 `workspaceIdentity`、索引 `workspace_identity` 和 `meta_json.workspaceIdentity`；仅设置 `workspaceKey` 会让会话本体缺少身份，桌面端报 `project.session-lineage-invalid`。旧会话的备份、原生认领接口和恢复验证流程见 `zcode-integration.md` §3.2.1。

恢复续喂后，桥接器须观察到新回合开始、流式输出或工具活动才接受完成通知，避免上轮迟到的三类结束信号提前关闭当前回合。无文本回合仍可通过明确的开始/结束信号完成。

题目录内 `.ctf-ops-owner` 绑定控制台题目 ID；其他题占用的目录、无归属的已有文件和链接目录会被拒绝，避免同名题覆盖旧现场。此文件为保留名称，不能作为附件上传。

2026-11-08 补充验证：原先的桌面模式探针遗漏远程身份，曾错误地把桥接可恢复等同于桌面可恢复。本轮已修复用户报告的旧会话，保留消息内容，两个全新桌面模式进程均初始化成功，用户确认桌面可正常打开和输入；新建会话完成真实模型回复后，身份落盘、全新进程恢复及 V4 桌面订阅也通过。具体证据和限制见 `audit-2026-11-08.md`。

## 2. 安全边界

- SSH 私钥只存路径（`data/config.json`），内容不读不回显；`data/` 已 gitignore。
- API 凭据留在远端 `~/.config/ctf-ops/env`（目录 700、文件 600）。每次 SSH 命令自动加载并导出其中的变量，加载过程的输出不会混入 JSON / tar 数据流。文件只写 shell 变量赋值，不写交互命令。
- 远程命令注入防线：题目录名与附件名允许中英文、数字、`_-.` 和空格，拒绝 `..`、引号等 shell 字符；不合法拒绝派发并提示改名。提示词一律经 stdin 传递，不进命令行。
- executor 配置的 host/user 走字符白名单校验（`validateExecutors`），prompt 永不拼进远程 shell。
- 远程规则内置在 console.js（`REMOTE_AGENTS_MD`），同步到每题目录的 `AGENTS.md`。原生远程提示词指向这个已校验文件，不假设项目根有规则或本机 `brain/` 模块；明确区分项目根与题目录，所有工件写入本题绝对路径。
- 远程产物拉回排除 AGENTS.md 与推送的附件本体，落到本题 `artifacts/remote-<执行器>/`；后续回合会更新该目录中的同名产物，不覆盖题目录根的原始附件。解包前检查目标目录及全部已有子项，拒绝 junction / 符号链接、硬链接和特殊文件。
- `AGENTS.md` 是远程规则保留名称；同名附件会被拒绝。上传时只同步当前文件和规则，派发和续喂再核对完整清单；同名同大小的变化也能识别。远端临时文件以内容身份区分，OS 文件锁防止重试连接同时追加；完整 SHA-256 通过后逐文件原子替换。未完成上传仍阻止派发/续喂。
- 推送和拉回均等待管道两端成功退出，使用流背压限制缓冲；连续 2 分钟没有进展才中止，清单哈希检查限时 10 分钟。SSH 中断保留已收到的前缀，重试先比较前缀哈希，只发送剩余字节；远端完整文件已就绪但回执丢失时可直接恢复。产物回收排除 `.ctf-upload-*` 临时文件。
- 浏览器同时上传最多 4 个文件，每执行器传输最多 2 路。取消时若远端不可达，会先解除本机待上传状态，远端临时文件由持久清理队列在恢复后清理；清理与新的上传互斥，不删除新一轮续传数据。

## 3. 历史部署清单（Claude/Codex 已暂停）

### 3.1 控制台机（Windows）

需要原生 `ssh`、`tar` 与 Node.js。配置自定义 SSH 端口；未配置时默认 22。私钥路径可以留空，此时沿用 SSH 默认身份。指定私钥时只保存路径，使用前确保非交互 `BatchMode` 可以登录。

### 3.2 服务器（Linux）

需要 `python3`、`tar`，以及所选的 zcode / Claude Code / Codex。zcode 需先在桌面端创建对应项目并配置模型。控制台会通过 SSH 传入 `remote/health.py`、`remote/run.py` 和所需的 `remote/zcode.py`，无需手动复制脚本。

本机配置中的 `box-b` / `box-c` 已使用端口 2222、默认 SSH 身份、双引擎、每台 1 个槽位、工作根目录 `~/ctf`。两台已创建权限 600 的空模板 `~/.config/ctf-ops/env`，只含注释，不含 API 凭据。接入用户名仅保存在被忽略的本地配置中。

之后分别在远端编辑该文件，取消所用变量的注释并填入自己的值，例如：

```sh
ANTHROPIC_API_KEY='replace-with-your-key'
CODEX_API_KEY='replace-with-your-key'
# ANTHROPIC_BASE_URL='https://your-provider.example'
```

只填写实际使用的引擎；Claude 也识别 `ANTHROPIC_AUTH_TOKEN`。无需依赖交互 shell 的 `.bashrc`，也无需把 API 凭据写进控制台配置。已有 CLI 登录状态同样可以使用；自定义服务商的其他设置仍在远端 CLI 中配置。

### 3.3 接入控制台

1. 确认服务器已允许所选的 SSH 身份登录；`box-b` / `box-c` 已实测可用。
2. 其他服务器可手动验证：`ssh -T -p <port> -o BatchMode=yes <user>@<host> true`，需要私钥时再加 `-i <keyPath>`。
3. 控制台设置 → 派发 → 远程执行器：id / 用户 / 主机 / 端口 / 可选私钥路径 / 引擎 / 槽位 → 保存。上述两台已经保存，无需重复添加。
4. **重启 console.js**（执行器配置重启生效）。重启前，卡片的执行器、健康状态和并发槽继续反映实际运行配置；设置页保留已保存的新配置。
5. 设置页分别显示 SSH 和各引擎的认证配置状态；填好远端 API 环境文件后点「重新检查」，不需要为更新凭据重启控制台。认证未配置或 CLI 未安装时阻止派发，并保留已有排队任务。
6. 无模型调用的命令行检查：`node probe/remote-cli-probe.cjs box-b check`，另一台换成 `box-c`。
7. 凭据配置好后，可主动运行 `node probe/remote-cli-probe.cjs box-b both` 校准首轮与续喂协议。此模式会真实调用两种模型，单回合最多 120 秒；只要失败或缺少会话 ID，探针就返回非零退出码。

### 3.4 静态题工具链（可选，按 tool-inventory.md 清单）

```bash
pip install --user pwntools pycryptodome sympy z3-solver capstone pyelftools
sudo apt install -y gdb binwalk foremost exiftool tshark
```

## 4. 使用流程

1. 录入时选择解题项目，附件先落在本机项目的 `tasks/<题名>/`；选择远程 zcode 时继续同步到远端，校验成功后才完成上传。
2. 卡片顶部「解题项目」可逐题调整，徽标显示当前归属；配置多个引擎时可再选择引擎。
3. 派发：控制台校验附件和 `AGENTS.md`，只推送变化文件，再建立原生会话并显示流式输出。zcode 题目录为 `<remoteRoot>/tasks/<题目录>/`，会话工作区仍是项目根；保留的旧引擎使用 `<remoteRoot>/<题目录>/`。
4. flag 协议不变：`FLAG: <值>` 独占一行 = 已验旗 → solved；`CANDIDATE:` 仅疑似。
5. 续喂照旧一句话；远程通过各引擎的恢复接口延续同会话上下文。引擎 ID 连同执行器、引擎和题目录持久化，停止、终态缓存回收和控制台重启后仍可恢复。**重启时仍在运行的远程题标为 interrupted（已验旗保留 solved，空闲题保持 idle），只有已保存引擎 ID 才能续喂；旧版未保存 ID 的题需重新派发。** 本机 app-server 不可用不影响远程排队恢复；本机重连和无输出校正也不结束活跃远程回合。
   切换空闲题的执行器或引擎会保留日志、解除旧会话关联并回到草稿；改名导致远程工作目录变化时需要重新派发。回合或排队期间不能切换。删除执行器配置并重启后，相关卡片回落本机并解除远程会话关联，已记录的 flag 和现场文件保留。
6. 回合结束自动拉回产物；也可随时看卡片「动态」时间线里的 `artifacts-pulled` / `artifacts-pull-failed`。回收期间不能改名、删除卡片或切换执行器；下一回合（含自动收尾）等待回收结束后启动，避免两轮同时修改同一批文件。
7. 自动收尾等待附件上传结束；远程收尾进程异常退出会显示错误并记录 `remote-exit-error`，已确认的 flag 保留。

## 5. 协议实现状态

| 引擎 | 流式 | 事件形状 | resume | 状态 |
|---|---|---|---|---|
| zcode | app-server JSON RPC | `model.streaming`、回合完成通知 | `session/resume` | 两轮真实模型与附件读取已验证 |
| claude | `--print - --output-format stream-json --verbose` | `system/init`(session_id)、`assistant`(content[].text)、`result` | `--resume <id>` | 按官方文档实现，**待真机探针确认** |
| codex | `exec --json --skip-git-repo-check --sandbox workspace-write -` | `thread.started`(thread_id)、`item.completed`(agent_message) | `exec --json --skip-git-repo-check --sandbox workspace-write resume <id> -` | 官方形状已核对，隔离回归通过；**仍需部署端真机探针** |

权限模式：claude 用 `--permission-mode bypassPermissions`（CTF 无人值守场景）；Codex 明确使用 `workspace-write`，允许在不含 Git 仓库的题目录内写入。回合正常结束或停止时，监督进程都会清理该回合进程组内的子进程。

2026-11-07 已核对两台：Node `22.23.3`、Claude Code `2.1.288`、Codex CLI `0.160.0`；实测 SSH、非交互环境加载、256 KiB 二进制上传与回收、远端进程组终止，以及输入阻塞且忽略 TERM 时的强制终止。API 凭据由操作员之后配置，因此真实模型输出、API 有效性及真实模型 resume 尚未验证。设置页「认证已配置」仅表示检测到了认证配置。

真实传输回归不调用模型，使用独立随机目录和模拟引擎，结束后清理：

```powershell
$env:CTF_LIVE_EXECUTORS = 'box-b,box-c'
node --test --test-name-pattern='live remote transport' probe/regression-test.cjs
```

## 6. 故障排查

| 症状 | 处置 |
|---|---|
| 设置页 SSH 不可达 | 使用配置中的端口检查 SSH，并确认远端 Python 3 可用；检查 `~/.config/ctf-ops/env` 是否有 shell 语法错误 |
| SSH 可达，引擎「未配置认证」 | 在远端填 API 环境文件或完成 CLI 登录，然后点「重新检查」 |
| 派发报「含远程执行器不允许的字符」 | 题名/附件名含引号等 shell 元字符，按提示改名 |
| 派发报「推送附件失败」 | 看 console.js 控制台输出的 ssh stderr 尾行；多为磁盘满或远程目录权限 |
| 认证已配置但回合立刻退出 | 查看错误横幅；配置检测不验证 API 凭据、配额和服务商地址，用模型探针确认实际调用 |
| 续喂报「缺少可恢复的引擎会话 id」 | 首回合没捕获到 session_id（事件形状与解析器不符）→ 跑 remote-cli-probe.cjs 对照 |
| 产物没拉回 | 「动态」时间线看 artifacts-pull-failed 原因；手动 `ssh host "tar -C ~/ctf/<题> -cf - ." | tar -xf -` 验证 |
