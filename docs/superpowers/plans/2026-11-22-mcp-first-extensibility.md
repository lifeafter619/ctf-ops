# MCP 优先的扩展体系开发路线

> **目标**：通过 MCP 接入用户选择的 Agent Host、社区 CTF 平台 Linker 与 Agent Runtime，并按产品分别验证原生桌面会话共享。
>
> **架构**：CTF OPS 继续作为题目和会话控制的 MCP Server。每个平台 Linker、每种 Agent Session Provider 都是独立 MCP Server，并遵守项目定义的版本化契约。用户自己的 MCP Host 负责运行自动化循环。控制台要派发到外部 Agent 时，CTF OPS 需要作为 MCP Client 调用 Provider。
>
> **范围**：本文保留设计与分阶段开发路线；运行时实现和离线验收进度见下方记录。
>
> **日期**：2026-11-22
>
> **状态**：Linker 已有参考实现；Provider v1 已有客户端与持久化 Mock，真实 Agent 接入及社区发布尚未完成。

## 分支进度（2026-11-27）

工作分支：`feat/agent-plugins-and-ctf-linkers`。当前可使用的接入方式见 [`docs/linkers.md`](../../linkers.md)。

| 工作 | 已验证范围 | 尚未完成 |
|---|---|---|
| 平台 Linker | `linkers/ctf-linker.cjs` 提供 CTFd、GZCTF、Ret2Shell 的取题、同机附件、提交及可选查询；`probe/linker-test.cjs` 用真实 stdio 进程和假平台覆盖认证、状态、缓存与隔离 | 真实参赛者账号和真实赛事 |
| 契约与兼容性检查 | `docs/linker-contract-v1.md` 固化 `1.0` 业务字段；`linkers/fixtures/v1.json` 提供可复制样例；`linkers/check.cjs` 独立运行读取兼容性检查，三个参考平台均通过隔离 Fixture 验证 | 提交行为的通用 Conformance Runner、社区 Manifest/模板/发布流程；读取检查不能证明真实判题语义或插件安全 |
| 分页导入 | 新增 `list_challenges_page`，先按分类/解题状态筛选再切页，仅下载本页附件；校验游标来源、筛选与题目顺序，可跨进程恢复；保留旧全量数组契约 | 上游原生分页尚未实现，每页仍读取摘要全集；Ret2Shell 无列表解题状态，拒绝未解题筛选 |
| 身份与附件 | 子路径赛事和含冒号的 ID 使用完整身份摘要；附件不再因来源清洗重名而覆盖；无冒号的根路径 ID（含中文和旧长 ID 摘要）保持兼容 | 旧子路径赛事或含冒号的比赛/题目 ID 须按接入文档核对迁移 |
| MCP 导入链 | `probe/mcp-test.cjs` 串起真实 Linker 和 CTF OPS MCP：同名题按来源逐页导入、附件字节完整、重导幂等；附件名称清洗/截断导致批内覆盖的修复已独立同步 `main`（`fb2a6b2`） | 真实 Agent Host 的完整取题、派发、候选观察、交旗和恢复循环 |
| 提交恢复 | 原文提交；同一进程内合并并发请求并缓存未知结果，异步查询可刷新判定 | 缓存不跨 Linker 重启；Host 须持久化进度并在恢复时对账 |
| Agent Provider | `providers/client.cjs` 验证 v1 能力、工具、会话与事件；持久化 Mock 覆盖创建、观察、输入、指定回合打断、重连、崩溃恢复、幂等回执、独占存储和容量限制；`providers/demo.cjs` 可独立演示 | 控制台派发映射、真实 Agent CLI、权限交互和原生桌面共享均未验收；Mock 不代表任何真实产品可用 |

下一步将 Provider 客户端映射到控制台派发与会话生命周期，再针对真实 Runtime 独立验收；Linker 轨道继续补齐社区 Manifest 与提交行为的离线验证入口。`mcp-stdio-client.cjs` 已供 Linker 检查器和 Provider 客户端复用，限定 `2025-11-25` stdio 工具协议，尚未完成双代协议/SDK 比较。Provider 使用方式与边界见 [`docs/providers.md`](../../providers.md)。没有可丢弃赛事凭据时继续离线验证，不把假平台通过等同于真实平台可用。下方未勾选项表示整项退出条件尚未满足，不能据局部实现宣告阶段完成。

## 方向

产品原则是 **MCP 接万物**。MCP 作为外部系统的通用接入协议，项目自身定义 CTF Linker 和 Agent Session Provider 的业务语义。MCP 本身不规定挑战数据、Flag 判定和 Agent 会话控制细节。

扩展分为两类：

- **CTF Linker**：一个平台对应一个 MCP Server，提供导题、详情、附件和提交能力。前置导题和后置提交属于同一平台插件的两组能力，共用平台身份、认证和题目 ID。
- **Agent Session Provider**：一个 Agent Runtime 对应一个 MCP Server，提供会话发现、启动或附加、事件观察、输入、打断和恢复。Provider 可以适配厂商 API、App Server、SDK、ACP 或 CLI，但 MCP 兼容本身不代表能够共享原生桌面会话。

首期由用户选择的 Agent Host 连接 CTF OPS 与 Linker，并负责导题、派发或自行解题、提交和判定循环。MCP 连接不会自行持续运行循环，Host 需要保持运行或具备自己的恢复机制。CTF OPS 不需要内置一个长期运行的主 Agent。

用户从 CTF OPS 控制台派发到外部 Agent 时，CTF OPS 需要作为 MCP Client 调用 Provider。当前已有独立 Provider Client 和 Mock 生命周期验证，接入实际派发路径仍是核心待办。

第一阶段先建立一个 GitHub 扩展仓库和目录清单，包含 Linker 与 Provider 两套契约、参考实现、Fixture 和 Conformance 测试。扩展以独立 MCP Server 进程运行，CTF OPS 不加载社区代码到自身进程。稳定后再考虑发布到官方 MCP Registry。Registry 当前仍处于 Preview，托管的是指向包或 Server 的元数据，不托管插件代码，也不替代项目自身的兼容测试与信任判断 [1][2]。

“支持所有平台”是扩展目标，不是首版能够保证的覆盖承诺。每个平台的支持取决于可用且被允许的 API、浏览器或 CLI 接入方式、认证模式和平台限流。Linker 必须声明能力边界。

## 关键决策

1. MCP 是 Linker 和 Provider 的共同通信协议，二者使用分离、版本化的项目契约。
2. 首期由用户选择的 Agent Host 编排循环，CTF OPS 不维护常驻主 Agent。
3. Linker 与 Provider 都以独立 MCP Server 插件发布。用户 Agent Host 消费 Linker，CTF OPS 核心仅需为控制台派发增加通用 Provider MCP Client。
4. CTFd 是第一个参考平台，不限制后续平台。
5. Agent CLI 和原生桌面集成同等优先，分轨并行验证。桌面兼容必须通过同一活跃会话验收。
6. Linker 将导题和提交作为同一个平台插件的两组能力，不拆成两套重复配置的平台插件。
7. 应用内插件市场、自动安装器、CTF OPS 自有编排 Agent 和非 CTF 通用工作台都留待实际使用需求验证后再做。

## 当前项目基线

当前控制台已有一部分 CTF 工作流能力：

- `mcp-server.cjs` 提供 `import_challenges`、`wait_for_events`、`judge_flag`、题目更新、派发和会话续跑。
- `import_challenges` 使用 `platformId` 做幂等导入，支持本地附件路径或 HTTP(S) 下载地址，也支持下载请求头。已有题目会原样返回，不会同步更新题目元数据。
- `wait_for_events` 返回游标，外部 Agent 可以用游标观察候选 Flag 和状态变化。
- `judge_flag` 将外部平台的明确判定写回 CTF OPS。明确错误会让解题会话继续，明确正确可标记题目已解并触发现有 WP 流程。
- CTF OPS MCP 暴露控制台级能力，包括删除和配置工具。题目文本与 Agent 输出已被定义为不可信数据。
- 当前本机原生执行器是 zcode。历史 SSH Claude 和 Codex CLI 执行器处于暂停状态，不是可直接发布的插件系统。
- 当前 MCP 接入是代理控制台 HTTP API 的 stdio Server，不是通用 MCP Client。

本地实现参考包括 `docs/usage.md` 第 9 节、`docs/internals.md` 第 8 节、`docs/remote-executors.md`、`mcp-server.cjs`、`server/dispatch.js`、`server/sessions.js` 和 `probe/`。

附件传输要显式声明部署边界。stdio 只说明进程如何通信，不代表 Linker、MCP Host 和 CTF OPS 共享文件系统。返回本地路径只在这些进程运行于同一主机、使用约定的暂存目录且权限允许时有效；其他部署必须有明确的二进制传输或上传路径。首期先验收同机 stdio 和共享暂存目录，远程附件另列能力，在实现前不能宣称支持。平台 Cookie 和长期 Token 留在 Linker 进程凭据存储中，不放入模型可见工具参数。

## MCP 接入边界

系统有两个不同的 MCP Client 角色：

- 用户的 Agent Host 连接 CTF OPS MCP Server 和 Linker MCP Server，运行导题、解题和提交循环，并负责保存其恢复循环所需的进度。
- CTF OPS 控制台需要连接配置好的 Agent Provider MCP Server，才能将控制台派发映射到外部 Agent 会话。通用 MCP Client 和现有执行器/会话生命周期的映射只需在核心实现一次，具体 Agent 会话细节留在 Provider 进程内。

CTF OPS 首期不必作为 MCP Client 消费 Linker。用户的 Agent Host 直接调用 Linker，再把标准化题目信息交给 `import_challenges`。这样平台认证和请求逻辑留在 Linker 进程中。

建议 Provider 首期使用本机 stdio 进程。只有实际需求要求远程连接时，再评估远程传输。核心必须检查 Provider 声明的契约版本和能力集，不能只凭 MCP Server 暴露了工具就认定它是兼容 Provider。

建议拓扑：

**用户 Agent Host** 双向连接 **CTF OPS MCP Server** 和 **平台 Linker MCP Server**。控制台内部的 **CTF OPS 通用 MCP Client** 再连接 **Agent Provider MCP Server**，后者适配 Codex、Claude Code、Cursor、DSH 等 Runtime。

项目的 Linker/Provider 业务契约版本与底层 MCP 协议版本分开。首期扩展的 MCP 兼容基线采用当前已验证的旧版握手，最高协议版本为 `2025-11-25`；目录记录每个 Server 实际支持的 MCP 版本，Conformance 只对通过测试的版本授予兼容声明。MCP `2026-07-28` 改为每个请求携带版本元数据并取消初始化握手。实现该版本的 Server 必须支持 `server/discover`，Client 可以选择先调用它；需要同时兼容新旧版本的 stdio Client 应先探测，再按规范回退到 `initialize`。当前 CTF OPS MCP Server 仍使用旧版握手，所以首期不能只把 `server/discover` 当作可选工具，也不能声称支持现代协议。是否在首发通用 MCP Client 中支持双代协议，作为阶段 0 的 SDK/兼容性验证项；未通过前社区插件首版要求至少支持 `2025-11-25` [1][15]。

## 建议工作流

用户选择的 Agent Host 同时连接 CTF OPS MCP Server 和一个平台 Linker MCP Server，由 Host 运行工作流：

1. Linker 按已配置的比赛列出题目。平台支持时也可以先列比赛，再分页获取题目。
2. Host 将题目标准化后调用 `import_challenges`，用平台实例、比赛范围和题目 ID 组成稳定的 `platformId`。
3. CTF OPS 通过选定的 Provider 派发会话，并经 `wait_for_events` 发出候选和状态事件。Host 也可以直接用自己的 Agent 会话解题。
4. Host 通过同一个 Linker 提交候选 Flag，保存平台返回的 submission identity 和状态。
5. 只有平台明确确认当前候选被接受或拒绝时，Host 才调用 `judge_flag`。明确错误后续跑同一解题会话，明确正确后进入现有 WP 策略。
6. `unknown`、`pending`、`rate_limited`、认证错误和 `already_solved` 均不能直接变成当前候选的判定。Host 查询平台状态或转交操作员对账。

MCP Host 可以是 Codex、Claude Code、Cursor、DeepSeek Harness（DSH）或其他 MCP Client。能调用 MCP 工具不等于 CTF OPS 能控制该产品的原生桌面会话，也不等于 Host 退出后循环仍会运行。

## Linker v1 契约

每个 Linker 是 MCP Server，声明 `linkerContract` 版本和能力集。完整自动循环至少需要题目获取和 Flag 提交能力。比赛列表、题目详情展开、附件下载和提交状态查询可以按平台能力选配。

- `get_capabilities` 返回平台身份、契约版本、无秘密字段的认证状态和支持能力。
- `list_challenges` 返回带稳定平台 ID 的全量数组；分页由可选的 `list_challenges_page` 提供，不能改变旧工具的数组契约。已固定配置单场比赛的 Linker 不必支持 `list_competitions`。
- `submit_flag` 针对完整题目身份提交一个候选，并返回结构化提交状态。完整自动循环必须支持此工具。
- `get_challenge` 在列表有意返回摘要时补充题目详情。
- v1 通过 `get_challenge` 或 `details=true` 返回附件本地路径，不要求独立 `get_attachment` 工具。跨主机部署必须有可验证的内容传输或上传能力；不能假设 MCP Host 会替调用方复制本地文件。
- `get_submission` 仅在平台支持查询时提供，用于确认结果不明的提交。没有查询能力的平台返回 `unknown`，需要对账，不能盲目重提。

当前可执行的字段契约以 [`docs/linker-contract-v1.md`](../../linker-contract-v1.md) 为准。标准题目通过 `platformId` 编码连接器、平台实例及比赛范围，另含题目 ID、题名、分类、描述、可用提示、连接目标、分值和附件标识。平台原生字段可以放在扩展字段中。没有比赛概念的平台按平台实例和题目 ID 建立身份。当前 CTF OPS 只有一个 `platformId` 字符串字段，因此 Linker 要把完整来源范围编码进去，并满足 200 字符上限。特别长的 ID 可以用确定性摘要缩短。

建议的提交状态如下：

| 状态 | 含义 | CTF OPS 处理 |
|---|---|---|
| `correct` | 平台明确接受了本次候选 | 调用 `judge_flag(correct=true)` |
| `incorrect` | 平台明确拒绝了本次候选 | 调用 `judge_flag(correct=false)` |
| `already_solved` | 平台表示该账号或队伍已经解出，但没有证明本次候选正确 | 记录平台状态并对账，不调用 `judge_flag`，不触发 WP |
| `rate_limited` | 平台因限流拒绝或延后了请求 | 不判定。只有平台语义确认请求未被接受后，才按 `retryAfter` 重试 |
| `pending` | 平台已接收请求，但尚无最终结果 | 支持查询时调用 `get_submission`，否则对账，不能盲目重提 |
| `unknown` | 超时或连接故障导致接受状态不明 | 不判定、不盲目重提 |
| `error` | 认证、题目或平台错误 | 展示错误并保留提交记录 |

超时不能映射成 `incorrect`。提交查询是可选能力。`already_solved` 不是本次提交候选的判定，只有与本次 submission 明确关联的结果才能调用 `judge_flag` 并触发 WP。

题目提示、动态靶机、计分板、题目更新、附件传输、提交查询和事件流均可声明为可选能力，不能要求每个平台都实现全部字段。现有导入逻辑不会更新既有题目。后续若加入平台同步，必须另行定义平台字段与操作员编辑的所有权和冲突规则。

## Agent Provider 契约与验收

Agent Provider 与 Linker 并行开发。每个产品分别登记 CLI 与桌面能力，不能用 CLI 支持代替桌面验收。

### Provider MCP 工具

Provider 通过能力集声明实现范围。建议 v1 工具如下：

- `get_capabilities` 返回 Provider 身份、契约版本和支持模式，不含凭据。
- `start_session` 和 `attach_session` 返回稳定会话 ID 和模式 `cli` 或 `desktop_shared`。宣称 `desktop_shared` 的 Provider 必须提供 `list_sessions`，让操作员选择原生 App 中的会话。
- `observe_session` 通过有界长轮询返回有序事件批次和可恢复游标。v1 不要求使用较新的 MCP Task 或通知特性。
- `send_input` 向指定活跃会话追加输入。
- `interrupt_session` 请求取消，并报告会话是否实际停止。
- `resume_session` 在 Provider 或控制台重连后重新附加，不得创建重复会话。

Provider 不必支持桌面模式，只能声明通过验收的模式。权限请求和审批事件必须能在 CTF OPS 中观察并处理。

### CLI 验收

CLI Provider 必须能创建或附加会话、持续回传输出和生命周期事件、发送续喂、打断、断线恢复，并维持稳定会话 ID。通过后才可宣称该产品支持 CLI 派发。

### 原生桌面共享验收

只有一个活跃会话同时、实时出现在原生桌面 App 和 CTF OPS 中，才算通过桌面验收。两端必须能同时观察输出和工具状态，也能同时输入。审批、打断和重连行为必须保持一致。Provider 需要通过受支持接口识别会话，不能猜测本地历史文件。

测试必须覆盖双向同时观察与输入。如果两侧同时发送输入，Provider 必须确定性串行处理，或明确拒绝其中一条。不能静默丢失、重复或分叉输入。只在 CLI 退出后才能由桌面 App 打开的会话不通过。

CLI 和桌面是并行的一等验收轨道，不能以 CLI 通过替代桌面轨道。首个 Provider 发布门槛至少需要一个通过 CLI 验收的参考实现和一个通过 `desktop_shared` 验收的参考实现。现有 zcode 桌面桥接是桌面轨道的回归基线候选，但在 MCP Provider 封装后仍须重新跑上述严格验收。其他产品分别记录 CLI 与桌面状态；未通过的模式标为不支持，不能因另一模式通过而合并宣称。

### 可行性快照

| 产品 | 查到的公开接入面 | 初步结论 |
|---|---|---|
| zcode | 仓库已有原生桌面桥接和实时会话集成，详见 `docs/zcode-integration.md`；目前它是控制台内置路径，尚不是独立 MCP Provider。 | 桌面共享回归基线候选。封装为 Provider 后复测双向同时观察与输入；CLI 模式单独验收。 |
| Codex | App Server 文档支持线程创建、恢复、活动回合引导和事件流。公开 issue 中有外部客户端无法稳定附加到 Desktop 活跃会话的用户报告，该报告不是厂商保证 [3][4]。 | CLI Provider 候选。桌面共享须针对当前版本做同会话验证。 |
| Claude Code | Remote Control 文档说明本地 CLI 会话可与 Anthropic 自有 App/Web 客户端同步输入和进度。Agent SDK 支持恢复会话，但查阅到的文档没有定义 CTF OPS 作为第三方控制端加入该会话的接口 [5][6][7]。 | CLI 候选，也是现成的多界面同步参考。仍须验证 CTF OPS 能否通过受支持接口加入同一会话。 |
| Cursor | Cursor CLI 提供 stdio ACP，支持创建或加载会话、事件更新、权限和取消 [8]。 | CLI 候选。ACP 文档没有证明相同会话会出现在 Cursor 原生 UI。 |
| DeepSeek Harness（DSH） | 文档描述插件化运行时、Profile Bundle、SDK 模式，以及可创建和恢复会话的 ACP Server [9][10]。 | Provider 和插件架构候选。其 ACP 自动化接口不代表支持原生 Desktop 同会话控制。 |

以上是公开集成接口的证据，不是端到端兼容测试。CLI 和桌面实验应并行开展。每个产品只有通过对应验收后才可以宣称支持该模式。

项目本地 MCP 工作流结论置信度为 **High**。竞品和厂商能力对比基于公开文档，置信度为 **Medium**。目前没有 Provider 通过桌面实时双向验收，桌面同会话能力置信度为 **Low**。

## 社区仓库与信任边界

建议先建立一个 GitHub 扩展仓库和目录清单。两类插件分开维护契约和 Conformance 测试，同一作者可以同时提交 Linker 和 Provider。首批内容包括：

- 版本化 Linker 与 Provider 契约及 JSON Fixture。
- 两种 MCP 插件的最小模板。
- CTFd 参考 Linker 和至少一个 Agent Provider 验证实现。
- Mock 平台、Mock Provider 和各自的 Conformance 测试。
- 贡献、版本、支持范围、许可证和安全问题报告流程。
- 插件目录清单，声明类型、传输方式、安装命令、维护者、许可证、已验证的平台/产品版本、能力集和契约版本。

首批官方实现可以放在同一仓库。社区可以通过 PR 贡献，也可以维护独立 MCP Server 并申请加入目录。契约稳定、安装信息明确后，再发布 MCP Registry 条目。

插件由用户显式配置和启动，支持时固定版本。凭据放在插件进程环境或本地凭据存储中，不放进模型可见的工具参数。不能根据发现结果自动安装或执行社区代码。Conformance 能证明行为兼容，不能证明代码安全。

当前 CTF OPS MCP Token 等同控制台访问，可执行删题和改配置等操作。MCP 与进程分离本身不提供操作系统权限隔离；以同一 Windows 用户运行的社区 Linker/Provider 仍可能读取该用户可访问的配置和文件。因此首期应把显式安装的社区 Server 视为受信任的同用户代码，不向其配置 CTF OPS Token；这只能减少意外暴露，不能作为安全隔离。公开社区目录前，评估只读或按工具集限制的 CTF OPS 凭据，以及不同 OS 用户或沙箱部署选项。

## 复杂度与必要性

复杂度按 1（小）、3（较大）、5（很高）估算，仅用于相对比较，不代表排期。

| 工作 | 复杂度 | 必要性 | 判断 |
|---|---:|---|---|
| Linker 契约与 Conformance Fixture | 2-3 | 社区互通必需 | 统一身份、能力和判定语义，避免每个平台靠提示词适配 |
| CTFd 参考 Linker 与全流程测试 | 3-4 | 参考实现必需 | 先验证参赛者权限是否能完成取题和提交。官方 API 文档要求 Access Token 并建议使用管理员账号，不能先假设普通参赛者 Token 可用；附件也受共享暂存边界影响 |
| 新平台 Linker | 每个平台 2-5 | 持续需要 | 取决于认证、API 或获准的浏览器/CLI 方式、分页、附件和平台规则 |
| CTF OPS 通用 MCP Client 与 Provider 会话映射 | 3-4 | 控制台派发外部 Agent 必需 | 当前只有 MCP Server，通用客户端只实现一次，后续 Provider 复用 |
| Agent Provider 契约与 CLI 适配 | 每个产品 3-4 | 与 Linker 同优先级 | 各 Runtime 的会话、文件、权限、事件、恢复和取消语义不同 |
| 原生桌面同会话支持 | 每个产品 5 | 桌面兼容声明的硬门槛 | 尚无跨厂商接口保证外部控制端能接管原生 App 所拥有的会话 |
| GitHub 社区仓库和 Conformance CI | 2-3 | 外部贡献前需要 | 提供贡献、目录、审查和版本兼容路径，无需先做安装 UI |
| MCP Registry 发布 | 契约稳定后 1-2 | 有帮助但不阻塞 | 提升发现能力，不能替代项目契约与测试 |
| CTF OPS 自有主 Agent | 4 | 当前不需要 | 用户可选自己的 MCP Host 执行循环 |
| 应用内插件市场 UI | 3-4 | 首版不需要 | 用户配置 MCP Server 和 GitHub 目录足以验证需求 |
| 非 CTF 通用工作台 | 4 以上 | 需求明确后再做 | MCP 可复用，但每个业务领域仍需独立语义与验收 |

最小完整增量由两条并行轨道组成：Linker 契约与 CTFd 参赛者权限实测，以及 Agent Provider 契约和至少一个 CLI、一个桌面同会话参考实现。用户选择的 Agent Host 运行端到端循环。其他产品的支持仍按 CLI 与桌面分别宣称。

## 开发路线

### 阶段 0：契约和可行性门槛

**产出**：本文、Linker 契约、Agent Provider 契约、Conformance Fixture 和会话验收清单。

- [ ] 定义 Linker 身份、导题/提交能力、标准化题目字段、附件传输和提交状态。
- [ ] 定义 Provider 会话身份、事件、输入、权限、打断和恢复契约。
- [ ] 首版默认使用本机 stdio，除非目标 Host 的远程传输与附件路径已验证。
- [ ] 并行评估 Codex、Claude Code、Cursor、DSH 的 CLI 控制和原生桌面共享。
- [ ] 把现有 zcode 桌面桥接纳入 Provider 回归矩阵，验证 MCP 封装后同一活跃会话仍满足严格桌面验收。
- [ ] 做 MCP Node SDK 与客户端兼容性探针，确认首期 `2025-11-25` 基线和双代协议支持成本；没有通过探针前不宣传 `2026-07-28` 兼容。
- [ ] 重新启用历史 SSH Claude/Codex 执行器前，先审查已有实现和审计结论。
- [ ] 为各产品分别记录 CLI 与 Desktop 的会话身份、双向输入、事件顺序、权限、取消和重连测试结果。

**退出条件**：两类扩展契约及测试足以开始实现；每个 Agent 产品都有独立的 CLI 和 Desktop 状态；附件路径和 MCP 协议版本边界已写入契约。桌面与 CLI 可行性实验并行启动，结果不阻塞 Linker 轨道。

以下两条轨道并行推进。

### 并行轨道 A：社区契约与 CTFd Linker

**建议仓库**：一个 CTF OPS 扩展仓库，分别放 Linker 和 Provider 契约、模板与实现。仓库名称待定。

- [ ] 添加版本化 Linker 契约、样例 Manifest、Fixture 和 Conformance Runner。
- [ ] 添加社区目录格式、贡献指南和包发布策略。
- [ ] 先用参赛者账号做 API 可行性探针，再实现独立 MCP Server 形式的 CTFd Linker。CTFd 文档说明 API 可供任何用户使用，但 API 请求需 Access Token，并建议使用管理员账号。必须实测参赛者身份是否能取题和提交；若只能依赖管理员凭据，不能把该方式作为普通参赛队伍的默认配置 [11]。
- [ ] 覆盖分页、稳定 ID、附件暂存、凭据隐藏、提交状态和可选的结果查询。
- [ ] 把 `already_solved` 作为对账状态，测试它不会对当前候选调用 `judge_flag`。
- [ ] 先使用 Mock CTFd Fixture。仅在有凭据和可丢弃测试赛事时增加真实实例测试。
- [ ] 仅在 Linker 与 CTF OPS MCP 进程共享主机、暂存目录和文件权限时，把附件本地路径交给 `import_challenges`；否则明确标记附件能力未支持，后续再设计传输通道。平台凭据不经过模型可见参数。

**退出条件**：全新 Host 能启动 Linker、发现工具、通过 Conformance，并用参赛者权限对测试赛事完成取题和提交。若 CTFd 部署只允许管理员 API 凭据，先记录限制，不把 Mock 测试当作真实平台可用性证明。

### 并行轨道 B：Agent Provider 和会话验收

- [ ] 添加 Provider 契约、样例 Manifest、Mock Provider 和 Conformance 测试。
- [ ] 在现有派发路径中增加一次通用 MCP Client，先支持本机 stdio Provider 进程。
- [ ] 将 Provider 工具映射到现有执行器和会话生命周期，避免为每个 Agent 在核心增加专属分支。
- [ ] 并行验证 zcode、Codex、Claude Code、Cursor、DSH 的 CLI 控制和原生桌面附加能力，并分别登记结果。
- [ ] 验证并发输入的串行/冲突行为、事件游标恢复和断线后不重复创建会话。
- [ ] 对所有声称支持桌面共享的产品和版本保留人工验收记录。

**退出条件**：Provider 契约至少通过一个 CLI 参考实现和一个桌面同会话参考实现的测试；优先把现有 zcode 桌面桥接封装为桌面参考候选。若桌面参考仍未通过，CLI 与 Linker 工作可继续，但 Provider 不能以满足桌面优先级的首发能力宣告完成。所有目标产品都有 CLI 和 Desktop 状态，只有分别通过严格验收的模式才可宣传。

### 阶段 2：由用户 Agent Host 执行 CTF 全流程

- [ ] 选一个支持同时连接 CTF OPS 与 Linker 的 MCP Host 做可重复验收。
- [ ] 验证导题、稳定 ID 去重和附件完整性。
- [ ] 通过可用 Provider 派发测试题，并通过 `wait_for_events` 观察候选。若 Host Agent 可直接解题，也测试该路径。
- [ ] 验证明确错误会调用 `judge_flag(false)` 并续跑同一会话。
- [ ] 验证明确正确会调用 `judge_flag(true)` 并进入现有 WP 策略。
- [ ] 模拟超时、待定、已解出、限流、认证过期、重复提交和 Host 重启。任何结果不明的提交都不能误判。

**退出条件**：用户选择的 MCP Host 能跑完整循环，无需 CTF OPS 自有主 Agent。结果不明的提交必须保留为待查询或待对账状态。

### 阶段 3：社区发布和扩展覆盖

- [ ] 为两类插件建立贡献审查、支持版本、许可证元数据、测试 Fixture 和版本说明。
- [ ] 发布参考 Linker/Provider，并接受 PR 或独立仓库目录登记。
- [ ] 增加一个非 CTFd Linker，验证平台契约确实可移植。
- [ ] 按阶段 0 的产品矩阵和验收结果补齐其余 Agent CLI 与桌面 Provider。
- [ ] 契约、目录和包安装信息稳定后发布 MCP Registry 条目。
- [ ] 只在真实连接器或 Provider 需要时增加可选能力。

**退出条件**：第三方作者可以在不改 CTF OPS 核心代码的情况下，实现并验证任一插件类型。

### 阶段 4：可选产品面

根据实际使用情况，再评估内置流程 Runner、应用内安装 UI、远程 Linker、题目元数据同步或非 CTF 工作台。

## 阶段 0 待定决策

| 决策 | 建议首版默认值 | 原因 |
|---|---|---|
| 可重复端到端测试使用的 Agent Host | 选择一个能同时调用 CTF OPS 和 Linker 的 Host，并记录精确版本 | 各 Host 的 MCP 能力和长流程恢复行为不同 |
| Provider 配置方式 | 先用经过审查的本地配置文件，不先做设置 UI | 先验证 Provider 契约，不引入安装器和市场 |
| MCP 协议兼容 | `2025-11-25` 为首期基线；双代协议支持在阶段 0 验证后决定 | `2026-07-28` 改变版本协商和请求语义，不是只加一个发现工具 |
| MCP Client 实现 | 先对比官方 Node MCP SDK 与当前零 npm 依赖约束 | SDK 必须通过选定 MCP 版本和 stdio 回退用例，不能只按依赖大小决策 |
| 扩展仓库名称、许可证和治理 | 首次公开贡献前确定 | 决定包归属和目录收录规则 |
| 远程 Linker/Provider 传输 | 本地 stdio 验证不足后再做 | 远程模式会增加认证、网络和附件传输工作 |

## 验证计划

Linker 使用 Mock HTTP 平台和仓库现有的 `probe/` 测试习惯。验证分页、稳定身份、附件哈希、部分导入失败、正确/错误判定、`already_solved` 对账、重复提交、限流、超时和凭据隐藏。

Provider 使用契约测试与人工桌面矩阵。自动化测试覆盖 API 语义、事件游标和断线恢复。原生 App 是否显示相同会话、双向同时输入必须针对每个声称支持的产品和版本人工验收。至少对一个 CLI Provider 和 zcode 桌面候选做端到端验收。验证 CTF OPS MCP Client 只接受已声明 Provider 契约，协议版本不匹配时能给出可操作错误，恢复时不会产生重复会话。

跨进程导入契约由 `probe/mcp-test.cjs` 验证；Provider 接入时再扩展相关会话与 `probe/remote-cli-test.cjs` 测试。本文不改变运行时行为。

## 竞品与模式对照

下列能力来自项目自身公开 README 或文档，是项目方声明，不是独立实测：

- **CTF-Agent-Workstation** 声称支持 CTFd、rCTF、HTB CTF、CDDC、Cywaria/Cympire、SAS CTF 和 GPN 导题，支持 Codex 与 Claude Code、实时引导、自动提交及平台插件 [12]。这是相邻产品中较直接的竞品，说明自动导题和提交本身不足以形成独特定位。查阅的 README 没有证明它支持严格的原生桌面同会话。
- **ctfx** 提供 CTFd、rCTF、GZCTF 和 HTB 内置驱动，并允许其他平台通过独立 JSON 插件接入。它定义提交状态和本地提交记录，可避免重复发送已知提交 [13]。这是平台插件契约的先例，但它偏 CLI，未体现共享桌面会话工作台。
- **ctfd-mcp** 通过 MCP 暴露题目列表、附件下载和 Flag 提交，并列出 Claude Desktop、Cursor 等客户端用法 [14]。这证明 MCP 直连平台的模式已经存在，但项目只面向 CTFd。
- **DeepSeek Harness** 文档展示了更广义的插件化 Agent Runtime、Profile Bundle 及 ACP/SDK 入口 [9][10]。这是插件架构参考，不替代 CTF Linker。它的 ACP 自动化接口本身不能证明支持原生 Desktop 同会话。

**产品判断**：相邻工具已分别覆盖 CTF 导题、Agent 派发、实时引导和 Flag 提交。可尝试形成的差异是持久化操作台、平台中立 MCP Linker、社区兼容测试，以及通过验证的原生桌面会话共享。该定位仍是推断，需要用户采用和桌面验收结果进一步验证。

竞品判断基于项目自述，只能作为能力宣传的证据，不能作为独立产品评测。

## 研究来源

外部资料核对日期为 2026-11-22。

1. [Model Context Protocol, 2026-07-28, Server Discovery](https://modelcontextprotocol.io/specification/2026-07-28/server/discover)
2. [Model Context Protocol, checked 2026-11-22, Registry About](https://modelcontextprotocol.io/registry/about)
3. [OpenAI, checked 2026-11-22, Codex App Server](https://developers.openai.com/codex/app-server/)
4. [OpenAI Codex repository, 2026, issue #25914 on active Desktop thread attachment](https://github.com/openai/codex/issues/25914)
5. [Anthropic, checked 2026-11-22, Claude Code Desktop](https://code.claude.com/docs/en/desktop)
6. [Anthropic, checked 2026-11-22, Claude Code Remote Control](https://code.claude.com/docs/en/remote-control)
7. [Anthropic, checked 2026-11-22, Agent SDK session management](https://code.claude.com/docs/en/agent-sdk/sessions)
8. [Cursor, checked 2026-11-22, CLI ACP](https://cursor.com/docs/cli/acp)
9. [DeepSeek AI, checked 2026-11-22, DeepSeek Harness repository and architecture](https://github.com/deepseek-ai/deepseek-harness)
10. [DeepSeek AI, checked 2026-11-22, CLI documentation](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/cli/README.md) and [ACP contract](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/acp)
11. [CTFd, checked 2026-11-22, API Getting Started](https://docs.ctfd.io/docs/api/getting-started/)
12. [NUSGreyhats, checked 2026-11-22, CTF-Agent-Workstation repository](https://github.com/NUSGreyhats/ctf-agent-workstation)
13. [c0dn, checked 2026-11-22, ctfx multi-platform CLI and driver plugin contract](https://github.com/c0dn/ctfx)
14. [sanjarbiy, checked 2026-11-22, standalone ctfd-mcp server](https://github.com/sanjarbiy/ctfd-mcp)
15. [Model Context Protocol, 2026-07-28, Versioning and Compatibility](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning)
