# Agent 大脑（brain/）—— 从 D:\vshare\ctf 旧框架移植说明

2026-10-30 从旧 CTF Agent 工作区 `D:\vshare\ctf`（为 Linux VM + codex CLI 设计）移植到本控制台仓库。
旧框架的"大脑"（规则体系 + 方法论 + 分类记忆）挂接到控制台派发的 zcode 会话上。

## 接入机制

- 派发会话的 workspace = 仓库根目录（`data/config.json` 的 `config.workspace`）。
- 仓库根 `AGENTS.md` 是被派发 Agent 的路由入口（zcode 从 workspace 自动加载；同时全局模板第 1 条也显式要求先读它，双保险）。
- 根规则负责验证、隔离、搜索和收尾策略。全局模板（`T_GLOBAL` / `data/templates.json`）只提供执行入口、实际绝对路径和一次题目事实；题型变体只提供证据驱动的薄路由，不重复描述与附件。
- `FLAG:` 仅用于 Agent 已回源验旗的 `Verified`；控制台把它与 `CANDIDATE:` 都展示为待人工判定候选。正确判定后才按配置续喂 WP；错误判定在原会话继续。
- 初探后必须公开一句“搜索决策：委派 / 跳过 / 不可用”及证据理由。值得查询的技术疑点交给最多一个子 Agent 使用 Exa 等实际可调用 MCP，主 Agent 立即继续本题验证；首轮搜索预算 90 秒，子 Agent 不再委派。
- 只有抽象技术问题可发给检索服务；搜索返回来源与本题可验证线索，主 Agent 按当前题证据采纳。明确离线、已能闭环、近 flag 或能力缺失时说明理由，不假称搜索。`SEARCH_POLICY` 在实际派发时补入自定义模板；已保存的出厂模板自动升级，自定义文字保留。
- 独立旁支按 `03-tool-policy.md` 的预算/证据交接契约委派，独占 artifacts 子目录，不改主 state、不输出 `FLAG:`。
- `brain/` 是 Agent 的按需知识库：路由模块（root）、分类深水区（categories）、技术类比记忆（memory）、工具脚本（tools）。

## 移植映射

| 旧框架 | 新位置 | 改动 |
| --- | --- | --- |
| `AGENTS.md`（路由入口） | `/AGENTS.md` | 模式判定改为 挑战/快问/维护 三态；flag 输出协议 `[FLAG]`→`FLAG: `（控制台自动判定行）；状态目录 `.ctf-state`→题目录 `tasks/<题名>/`；删 start_ctf_task/quick_solve 相关流程 |
| `prompt-modules/root/00-decision-quick.md` | `brain/prompt-modules/root/` | 路径改写；短题豁免简化 |
| `prompt-modules/root/00-decision-and-logic.md` | 同上 | 仅路径改写 |
| `prompt-modules/root/01-core-rules.md` | 同上 | 重写状态/隔离规则为控制台模型；yaml 配置摘要同步 |
| `prompt-modules/root/03-tool-policy.md` | 同上 | MCP 指向本环境实际配置（playwright/ida/搜索类/context7）；删 mcp-on-demand |
| `prompt-modules/root/04-flag-postprocess.md` | 同上 | 重写：交互式"两位数字后处理"→ 自主收尾 + 续喂点名 |
| `prompt-modules/root/05-memory-writeup-env.md` | 同上 | 状态路径改题目录；memory 写回改追加式；环境检查由续喂触发 |
| `prompt-modules/root/06-long-horizon-memory.md` | 同上 | 重写：删 identity 恢复引擎（控制台续喂/重派发承担）；保留 state/evidence/checkpoint 模板与上下文压力协议 |
| `prompt-modules/categories/*.md`（11 分类 + _common） | `brain/prompt-modules/categories/` | 路径改写；_common 收口段适配 `FLAG: ` 协议。分类含控制台板块之外的 ai/blockchain/mobile/osint/hardware——misc 题露出相应特征时读 |
| `memory/*.md`（分类类比库 + index） | `brain/memory/` | 路径改写；删 workspace-maintenance.md（旧仓库复位日志，无移植价值） |
| `scripts/flag_extract.py` | `brain/tools/flag_extract.py` | 默认提取候选；`--flag-line` 必须附 `--verified`，由调用者保证已回源验旗 |
| `scripts/state_note.py` | `brain/tools/state_note.py` | 校验实际题目录与笔记文件，拒绝目录联接、符号链接及硬链接写入 |
| `scripts/new_artifact_dir.sh` | `brain/tools/new_artifact_dir.sh` | 原样 |
| `scripts/web_source_hunt.sh` | `brain/tools/web_source_hunt.sh` | 用法文案路径改题目录 |
| （新增）`brain/tools/env-check.ps1` / `env-check.sh` | — | native Windows 只读巡检；PowerShell 支持 `-Json`，Git Bash 仅显式给发行版才检查 WSL |

## 未移植（及原因）

- `scripts/start_ctf_task.sh`、`ctf_state_identity.py`、`quick_solve.sh`、`reset_competition_baseline.py`、`prompt_lint.py` 等：旧框架的 task_id/槽位/基线体系被控制台的 challenges.json + tasks/<题名>/ + 模板系统取代。
- `.ctf-micromamba/`、`.ctf-wheelhouse/`、`.ctf-pydeps/`、`activate-ctf-offline-python.sh`、各 install 脚本：绑定旧 VM 的 HGFS 共享目录与 `/home/lf619/.codex` 原生路径，无法迁移；离线环境可参考 `brain/prompt-modules/root/03-tool-policy.md` 的工具清单重新落地。
- `.claude/settings.local.json` 工具白名单：Claude Code 专用；本环境派发模式为 yolo + zcode 自身权限体系。
- MCP wrapper 脚本（pyghidra/burp-cn/mcp-on-demand 等）：pyghidra→已由 ida MCP 覆盖；playwright/搜索已内置；burp 如需要再评估。
- `templates/challenge-slots/*.md`（题面事实字段清单）：控制台的板块自定义字段 + 模板占位符承担同等职责。

## 维护约定

- `brain/` 与根 `AGENTS.md` 对派发 Agent **只读**；维护改动手工进行。
- Agent 解题沉淀的技术套路按 05 模块条件追加进 `brain/memory/`（追加式小编辑，多题并发时避免重排）。
- 修改模块后运行 `node --test probe/brain-check.cjs` 检查引用与工具契约；用 `rg -n 'active_state_dir|\[FLAG\]|start_ctf_task' brain/prompt-modules` 检查旧入口。
- 出厂文本升级仅匹配已知旧内容的 SHA-256（规范化换行）；自定义 global/body、变体名称、排序和新增变体保留。升级由首次加载保存，不重写用户配置。
- 路由顺序是维护 → 已有本题续喂/收尾 → 新题挑战；普通短续喂不重复完整恢复。目录必须使用派发给出的 `{{题目录}}`，不能用显示题名重拼。
