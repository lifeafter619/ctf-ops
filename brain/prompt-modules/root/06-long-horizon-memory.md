# 根模块：长任务 / 断点续跑 / 状态恢复

读取场景：操作员要求“继续/恢复”旧题；预计跨多轮（续喂多回合）；已有大输出、多分支、多附件、多工具结果；担心上下文压缩；需要暂停后续跑。

普通新题开题不要读取本文件；直接基于派发提示词与题目录首轮验证。

## 核心原则
```text
派发给出的实际绝对题目录判断“是哪道题、有哪些材料”
state.md / evidence.md（或 notes.md）判断“做到哪一步”
artifacts/ 保存“关键原始证据”
```
不要把对话历史或 `brain/memory/` 当唯一记忆。控制台的 `session.log` 与卡片终端是操作员视角的流水，不是你的工作集。

## 状态隔离
一题一个命名空间：以派发实际目录为准，不按显示题名或会话工作区重拼路径。临时文件、脚本、payload、导出结果、扫描输出、解包目录和中间工件只写本题 `artifacts/`。

恢复/继续时只读当前题目录，不扫描其他题目录。

## checkpoint 触发
短题可不建状态文件，只在 `notes.md` 记 1~3 行结论。跨多轮、大输出、2+ 可行路径、准备暂停/压缩/重开会话时，创建并高频更新 `state.md`、`evidence.md`、`checkpoints/`。

## state.md 模板
```markdown
# 当前工作集
## 题目信息
- 题名 / 分类 / 靶机地址 / 附件清单
- last_updated
## 目标
## 强事实
## 弱线索
## 可疑诱导
## Anti-Agent Cues
## 当前主假设（带 confidence）
## 已验证事实
## 当前主路径
## 低成本支线（带 confidence + 触发条件）
## 下一步（最多 3 条）
## 必要工件
- 临时文件/脚本/payload/导出结果/扫描输出/解包目录统一写入：`artifacts/`
- 不把当前题临时文件写到仓库根目录、其他题目录或全局 `/tmp`
## Command Ledger
| purpose | command/artifact | decisive output | conclusion |
|---|---|---|---|
## WP 复现要点
- 关键命令/请求：
- 脚本/工件路径：
- flag 类型判断：
```

## evidence.md 模板
```markdown
# 证据账本
## Verified
## Confidence Changes
## Misleading Cues
## Anti-Agent Cues
## Ruled Out
## Exact Values
## Artifact Index
## Reproduction Notes
```

## checkpoint 模板
写入 `checkpoints/<timestamp>.md`，包含：当前目标、主假设+confidence、已验证关键事实（3~8 条）、误导、已排除路径、当前卡点、下一步 1~3 条、恢复时先读列表。

## 恢复流程
1. 读题目录：`meta.json`（如有）→ 附件清单 → `state.md` → 最新 checkpoint → `evidence.md` → 必要工件。
2. 状态文件缺失时：先向操作员确认（或从卡片终端已可见的历史输出）重建强事实，再开工；不要凭空假设进度。
3. 快速复核高风险关键事实后再推进；不从 `brain/memory/` 倒推当前题状态。
4. 普通靶机补料、短脚本修改、解释和 WP 收尾沿用当前已知工作集，不重复完整恢复。只有操作员明确恢复或必要上下文缺失时按上述顺序读最小文件集合。

## 自动回写与大输出
验证结束、新入口/凭证/primitive/利用链结论、大输出初筛、confidence 变化、准备暂停/压缩/结束时回写。大输出先落地 `artifacts/` 再筛选；对话和 state 只留路径、筛选命令、命中位置、结论。

artifacts 命名采用 `artifacts/<phase>-<tool>-<YYYYmmdd-HHMMSS>[-<collision>]/`（可用 `bash brain/tools/new_artifact_dir.sh <phase> <tool> --state-dir <实际题目录>` 创建，同秒碰撞会追加编号）；原始输出 `.raw`，筛选 `.filtered`，人工结论 `.notes.md`；同一工具多轮运行不得覆盖旧工件。轻量追加用 `python brain/tools/state_note.py --state-dir <实际题目录> ...`；旁支只写自己的工件，由主 Agent 合并 state/evidence。

## 上下文压力处理
满足任两项触发：多轮大输出、多分支多 payload、最近总结明显压缩细节、接下来依赖大量旧证据、准备暂停/切题。触发后更新 `state.md`、`evidence.md`，写 checkpoint，并在输出里提示：
```markdown
上下文压力已偏高，建议操作员新开会话（控制台重新派发）继续。
- resume hint: `重新派发本题，并在续喂中要求先读取题目录 state.md、最新 checkpoint 和必要工件。`
```
禁止：谎称已自动切到新会话；没写完 checkpoint 就让操作员重开；把启发式压力说成系统精确报错。
