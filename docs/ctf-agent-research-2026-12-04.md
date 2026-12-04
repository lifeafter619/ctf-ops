# CTF Agent 项目研究与后续优先级

研究日期：2026-12-04。对照分支：`feat/agent-plugins-and-ctf-linkers`；代码基线：`17a88f49528a7a1d9b065cf60448d741d9fd6aff`。本文是研究建议，不是已实现功能清单或新开发承诺。

后续已按用户选择实现提交恢复、行为提醒与轻量执行图；费用控制、环境能力扫描和自动蜂群不在本轮范围。当前行为见 [使用说明](task-observation.md)，本轮证据见 [验证记录](task-observation-validation-2026-12-04.md)。以下保留研究阶段的判断。

## 结论与证据范围

当前最值得补的是可衡量的解题效果、可恢复的平台操作、资源预算与执行约束、结构化证据和有限纠偏。现有采集、审批、派发、续解及恢复能力应继续使用；没有证据支持为了提高解题率重写技术栈或默认开启多模型竞速。

- **High**：下述已有功能和缺口来自本地代码、文档及外部公开源码的交叉对照。
- **Medium**：建议的实施顺序属于结合本项目低占用目标作出的工程判断，收益需要实验验证。
- **未验证**：四个外部项目在同模型、同题、同预算条件下的相对解题率、速度和内存；没有运行它们，也没有调用付费模型或真实比赛账号。

使用 Exa、Tavily、Firecrawl 检索并读取原始仓库页面、核心源码和论文；搜索摘要没有作为最终实现证据。外部代码为检索时返回的 `main` 页面，未获得固定 commit 快照，不能声称完成其当前 HEAD 的全面审计。来源编号及原始地址见末尾。

## 四个项目分别值得学什么

| 项目 | 已核查的内容 | 值得借鉴 | 不能据此得出的结论 |
|---|---|---|---|
| Muteki | `runner_resources.rs` 有内存估算、准入、队列公平性、持久化资源预约与重启对账；`runs/execution_budget.rs` 保存剩余时间并结合单调时钟；`runs/evidence.rs` 给工件绑定摘要及目标代次；`graph_review.rs` 记录审阅提案和处理结果 [M1–M5] | 任务放行前检查资源；恢复时不重复获得预算；证据随目标变化失效；审阅建议需要明确采纳或拒绝 | 多引擎、共享证据图和 Reviewer 必然提高我们的解题率；Rust 本身能解决主要性能问题。README 也明确不隔离恶意题目 [M0] |
| CTF-BTFly | 当前树主要为 README 和 template；README 说明展示的 2.7.1 已不开源，代码在 2026 年 8 月删除。Windows AppContainer、Job Object、工具包、任务级 MCP 是作者声明 [B1] | Windows 原生工作台方向；固定版本工具包；每题限定工具与权限 | 新版源码或沙箱实现已经被本次验证；旧版 fork 能证明新版行为 |
| dlongx/CTF_Agent | Go 单体、文件存储、Docker/OpenCode；`service.go` 实现有限续跑、任务取消、超时与容器回收；备份/恢复脚本有 SHA-256 清单；假 Provider 烟测走真实服务链路 [D0–D4] | 有界自动续跑；明确失败原因；容器生命周期；停服备份及恢复演练 | 默认已启用超时。README 中总任务、单轮、静默超时默认都是 `0s`；自动内存策略也不宜原样用于多任务共享主机 [D0] |
| VeriaLabs ctf-agent | `swarm.py` 有多模型竞速、结果取消、提交去重/冷却；`message_bus.py` 有限长发现共享；`loop_detect.py` 记录重复调用；`cost_tracker.py` 记用量；`sandbox.py` 创建独立容器 [V1–V5] | 按需第二意见；赢家确认后结束多余工作；有限重复检测；每题用量归属 | 作者自报的 BSidesSF 2026 52/52 能证明相同预算下普遍优于单 Agent；16 GiB 是每 solver 的配置上限，不能当作实测常驻占用 [V0,V5] |

Veria 的实现也有不宜照搬的细节：重复检测只比较工具名和截断参数，没有比较结果或靶机代次；提交状态保存在运行内存中；`already_solved` 的显示文案把当前候选写成 accepted；未知计费模型会返回零费用。沙箱默认增加 `SYS_ADMIN`、`SYS_PTRACE` 并关闭 seccomp 过滤。本次只能确认这些代码行为，未做漏洞利用或运行验证 [V1,V3–V6]。

## 我们已经有的基础

这些不能重新列为“从零缺失”：

| 能力 | 当前实现 | 下一步真正的增量 |
|---|---|---|
| 平台接入 | 协议 Linker、浏览器预填/普通附件自动采集、网盘人工补齐 | 为具体平台建立版本化适配和真实验收记录 |
| 准备与派发 | 材料审批、附件分析/完整解题、黑盒无靶机等待不占槽、到期请求停止 | 实例身份/代次与平台状态对账；实际停止和网络约束验收 |
| 路由 | 手动覆盖、比赛/分类/全局规则；远端失效拒绝派发 | 检查选中环境的工具与资源是否满足条件，失败明确等待 |
| 会话恢复 | 原会话续解、队列、重启对账、远端文件校验和产物回收 | 任务总预算跨续解保持一致；真实断连和停机演练 |
| 证据与恢复笔记 | `state.md`、`evidence.md`、checkpoint 和 `artifacts/` 规则 | 控制台可读取的少量结构化进度、证据归属和复核状态 |
| 卡住告警 | 启动无输出和运行静默检测 | 识别持续输出但没有新证据；避免把正常长工具误判为卡住 |
| 内存与传输 | 有界环形缓冲、流式附件、摘要缓存、慢读者处理 | 总进程树资源计量、磁盘保留策略、长期运行基线 |
| Provider | 会话契约、客户端、持久 Mock Provider | 控制台映射和至少一个真实外部 Agent 适配器；当前仍主要依赖 zcode |

本地证据：`docs/linker-preparation.md`、`docs/providers.md`、`docs/remote-executors.md`、`server/queue.js`、`server/reconcile.js`、`server/sessions.js`、`linux-hosts.cjs`、`brain/prompt-modules/root/06-long-horizon-memory.md`。

## P0：先取得可信效果基线

现有验证记录是 786 个登记用例中 785 通过、1 个真实远端用例跳过，另有 UI、桥接和 Chromium 扩展检查。这证明已覆盖的工程链路，不等于真实解题成功率；记录也明确没有真实比赛、模型与 SSH 联调。详见 `docs/linker-validation-2026-12-04.md`。

建议先做一个小型评测入口，初始挑选约 12–20 道可重复部署的题作为烟测集，覆盖纯附件、动态靶机、黑盒、工具依赖和失败恢复。这个规模只用于发现回归，不能宣传通用解题率。后续再扩大独立保留集。

每次运行固定题包摘要、模型/推理配置、提示词版本、执行环境和预算；记录是否由独立判题器确认、耗时、Token、已知费用、人工介入次数、峰值内存、磁盘增量及失败阶段。调用模型产生的费用由单独的实测任务安排，研究阶段不自动执行。

必须区分三类结果：平台接入失败、环境/执行失败、推理解题失败；不能把所有失败计成模型不会做题。判题答案和历史 WP 不得进入 Agent 可读目录；搜索仍遵守当前抽象检索规则，并记录检索条件，不能用搜到公开答案代替能力评测。

Cybench 提供题目、环境、独立 evaluator 和分阶段评测方法；CTFusion 展示了静态题库污染与搜索现成答案对指标的影响 [E1,E2]。参考这些评测方法即可，不必立即引入其整个运行栈。

**验收**：同一题包可以在干净工作区复跑；自动形成逐题结果和失败原因；一次真实模型与本机/远端流程验收能覆盖采集→审批→运行→候选→人工判定→归档。对比不同策略时使用相同总预算，并展示样本数和波动。

## P0：把提交和靶机状态做成持久闭环

`linkers/ctf-linker.cjs` 的 `attempts`、`submitting`、`submissionOwners` 当前是 `Map`。单进程内已有去重及明确状态语义，重启后没有持久提交账本。自动提交/判定由外部 Agent Host 串联，也没有统一的持久协调器。若进一步无人值守，这一缺口应先解决。

最小增量：

- 提交前保存比赛/题目身份、候选摘要、目标代次、请求身份、审批依据和待发送记录；只保存必要信息，不记录平台凭据。
- 保存平台 submission ID、回执和状态：`pending`、`unknown`、`rate_limited`、`correct`、`incorrect`、`already_solved` 分开处理。
- 超时或崩溃后先查询/对账；平台不支持查询或幂等时保留“结果不明”，交给人处理，不自动重交。不能承诺跨任意第三方 API 的 exactly-once。
- 人工确认本地候选、平台正式判定、队伍已经解出分别记录。`already_solved` 不能证明当前候选正确。继续保留既有人工审批边界。
- 动态靶机补充实例 ID、代次、状态来源及同步时间。创建/续期第一版仍由人操作，平台负责读状态和提醒；地址或代次变化时旧证据需复核、旧审批失效。不要靠描述里的按钮文字就断定实例创建成功。

**验收**：平台已收请求但客户端超时、提交后进程退出、重复候选、平台延迟判定、429、实例重建换地址均能回归；无靶机黑盒始终不启动 solver；补齐靶机后按原审批流程继续。

## P0：资源预算和存储边界

当前 `maxConcurrent`/`maxSlots` 主要计活动回合数，不能代表实际 CPU、内存或模型消费。`linux-hosts.cjs` 探测 SSH、Linux 发行版、架构与内核，没有工具可用性和动态资源预算。`session.log` 采用追加写，内存缓冲有界并不意味着磁盘增长有界。

最小增量：

1. 每题保存累计运行时间、最大续解次数、Token 用量及费用状态；续解、重启不清零。Token/价格缺失显示“未知”，不显示零成本。先约束总耗时和续解次数，再按真实 runtime 支持程度增加 Token 限额。
2. 调度在已有槽位规则上加资源准入；采样有缓存，空闲时降频。没有可观测数据时标明估算，不制造精确指标。人工路由优先，目标环境不足时解释并等待，不偷偷换执行器。
3. 日志按大小轮转，终端按需读取尾部；保留关键证据及原始附件。未完成任务、待判候选、暂停会话引用的文件不能被清理。归档压缩和删除策略必须可预览；备份包含控制台元数据与工件清单，做恢复演练。
4. 用总进程树与远端执行资源衡量占用：控制台、浏览器、CLI、工具子进程分别计量。只测 Node 的 heap 不足以评价整体性能。

**验收**：跨重启仍保留已消费预算；停止未确认不提前释放资源；满额正确排队；长期高输出不无限累积内存或无提示耗尽磁盘；恢复备份能重建题目状态和工件关系。

## P1：明确执行环境和工具边界

我们的目录规则和“附件分析不访问靶机”目前主要依靠调度及提示词，不能当作操作系统或网络隔离。现有 zcode 桌面运行方式能否提供严格逐题隔离，需要实测；不能只给启动参数便声称完成沙箱。

先将环境表示为少量能力事实：系统/架构、必需工具版本、可用资源、网络策略、工作目录与校验时间。复用现有 Linux 主机池，按需准备固定版本工具环境，避免每题临时安装整套工具。共享只读工具层，各题保留独立可写工件；不把可写附件用硬链接跨题共享。

本机保留现有 Windows 工作流；执行不可信附件时可选专用可丢弃远端 Linux 环境。若采用容器，按题明确增加调试能力，不直接继承 Veria 的高权限默认配置。不以 WSL 作为默认前提，也不先行建设完整 Windows AppContainer 平台。

控制 MCP 与 solver 工具应分开授权。当前 `mcp-server.cjs` 使用控制台主令牌，并包含配置修改、删除和全局读取；若把这一连接交给题目 solver，权限会超出单题需要。浏览器配对已经有专用权限，不能据此推定 solver 也有同等隔离。后续 solver token 只允许本题必要的读工件、报进度、报候选等能力。

**验收**：尝试跨题访问、修改主配置、读取凭据、访问被禁止网络、超资源和超时；分别验证拒绝和进程回收。无法强制执行的约束要明确显示，不将提示词规则伪装成强制策略。

## P1：结构化证据和有限纠偏

已有 Markdown 工作集继续作为人和 Agent 可读的记录，只增加控制台需要的最小字段：当前假设、已排除路线、下一步、证据引用、目标代次和阻塞原因。事实引用至少含工件相对路径、摘要及时间；不要把每次完整工具输出再复制一份进数据库。

停滞检测分开处理等待人、等待靶机、等待工具、静默与重复无增益。重复调用检测应关联参数摘要、输出摘要及目标代次；正常轮询、变化中的响应和长时计算不能仅按重复次数终止。

先尝试基于当前证据的一次纠偏；达到条件时才请求一次第二意见，仍遵守根规则最多一个子 Agent 的限制。如果搜索子 Agent 在运行，先复用或结束它再安排审阅。审阅应说明哪个假设被证据否定、下一步验证什么；不能只发送“继续尝试”。需要 runtime 支持才能注入新消息，不能假定所有 Provider 可在运行中收消息。

**验收**：误报测试覆盖正常长工具和平台轮询；重复空转能停在预算内；恢复后不重复已否定的路线；更换靶机后旧服务结论不会直接变成新实例的事实。比较有/无纠偏的成功数、费用和耗时，收益不足就保留人工功能。

## P1/P2：真实 Provider 和平台适配包

`docs/providers.md` 明确当前是契约加 Mock，尚未把控制台派发接到外部 Agent。建议只选一个实际需要的第二 runtime，先完成启动、恢复、取消、事件游标、用量、权限请求与原会话映射的全链路。不要同时维护多个缺少真实验收的适配器。

浏览器/协议采集共用现有导入契约。每个常用平台建立最小适配包：能力声明、稳定题目 ID、字段映射/选择器、登录失效检测、附件来源与动态实例识别、脱敏夹具和验收记录。Agent 可以生成适配草稿，经过受控验证后才启用；平台脚本不获得任意代码执行权或控制台主令牌。

**验收**：同来源重复采集不产生重复题；SPA 共用 URL 不覆盖不同题；选择器漂移和登录过期明确失败；外部 Agent 崩溃/取消/恢复不重复发送付费输入。先覆盖真实会用的两类平台和一个第二 runtime，再扩展。

## 推荐顺序与暂不做的事情

先跑真实流程验收并建立小型效果基线，再补持久提交账本和耗时/资源预算；随后完善执行环境、工具权限、证据状态和有限纠偏。真实 Provider 只在确有第二运行时需求时推进，默认多模型竞速放到等预算对照证明收益之后。

暂不引入：全栈重写、常驻 LLM 总指挥、每题五路模型、完整共享知识图、向量数据库、全量网页历史、所有工具装进一个大镜像、每轮附件完整快照。它们均没有在本项目得到收益证据。网盘继续人工处理，动态靶机创建仍保留人工决定。

性能目标应写成指定硬件与负载下的延迟、吞吐、内存和磁盘预算。已有 64 MiB 文件校验的约 1.01 MiB 缓冲测量是单链路结果，不能推导出整个系统“最高性能”。优先消除无效模型回合、重复下载和重复环境准备，同时保留现有流式传输与有界缓冲。

## 原始来源

以下除论文年份外，日期均指 **2026-12-04 查阅**，不是文件提交日期。仓库链接指向可变 `main`。项目具体实现依赖作者一手源码，未做独立运行确认。

| 编号 | 作者/来源 | 定位 |
|---|---|---|
| M0 | FishCodeTech | `https://github.com/FishCodeTech/muteki/blob/main/README.md` |
| M1 | FishCodeTech | `https://github.com/FishCodeTech/muteki/blob/main/crates/server/src/runner_resources.rs` |
| M2 | FishCodeTech | `https://github.com/FishCodeTech/muteki/blob/main/crates/server/src/runs/execution_budget.rs` |
| M3 | FishCodeTech | `https://github.com/FishCodeTech/muteki/blob/main/crates/server/src/runs/evidence.rs` |
| M4 | FishCodeTech | `https://github.com/FishCodeTech/muteki/blob/main/crates/server/src/runs/graph_review.rs` |
| M5 | FishCodeTech | `https://github.com/FishCodeTech/muteki/blob/main/crates/server/src/checkpoints.rs` |
| B1 | huihuilikaile | `https://github.com/huihuilikaile/CTF-BTFly/tree/main` |
| D0 | dlongx | `https://github.com/dlongx/CTF_Agent/blob/main/README.md` |
| D1 | dlongx | `https://github.com/dlongx/CTF_Agent/blob/main/internal/app/service.go` |
| D2 | dlongx | `https://github.com/dlongx/CTF_Agent/blob/main/scripts/backup-data.ps1` |
| D3 | dlongx | `https://github.com/dlongx/CTF_Agent/blob/main/scripts/restore-data.ps1` |
| D4 | dlongx | `https://github.com/dlongx/CTF_Agent/blob/main/scripts/smoke-fake-provider.ps1` |
| V0 | Veria Labs | `https://github.com/verialabs/ctf-agent/blob/main/README.md` |
| V1 | Veria Labs | `https://github.com/verialabs/ctf-agent/blob/main/backend/agents/swarm.py` |
| V2 | Veria Labs | `https://github.com/verialabs/ctf-agent/blob/main/backend/message_bus.py` |
| V3 | Veria Labs | `https://github.com/verialabs/ctf-agent/blob/main/backend/loop_detect.py` |
| V4 | Veria Labs | `https://github.com/verialabs/ctf-agent/blob/main/backend/cost_tracker.py` |
| V5 | Veria Labs | `https://github.com/verialabs/ctf-agent/blob/main/backend/sandbox.py` |
| V6 | Veria Labs | `https://github.com/verialabs/ctf-agent/blob/main/backend/ctfd.py` |
| E1 | Zhang et al., 2025，Cybench 项目页 | `https://cybench.github.io/` |
| E2 | Dongjun Lee、Ga-eun Bae、Insu Yun, 2026，CTFusion §§3–5 | `https://arxiv.org/html/2605.11504v2` |

未检查：外部项目完整运行、同预算解题排名、CTF-BTFly 闭源新版实现；本次不重跑已有软件测试。
主要风险：真实平台与 runtime 行为仍可能不同于夹具；外部 `main` 页面也会变化。实施前应固定引用版本并做目标环境验收。
