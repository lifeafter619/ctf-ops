# 根模块：Flag 输出与后处理

仅在拿到 flag 或收尾时读取。

## 找到 flag 时
任何命令、脚本、工具、服务响应、文件读取或浏览器交互输出中出现候选 flag，都触发 **Flag 中断规则**：暂停当前分析链，只做最小必要验证；确认后立即输出，不得先继续扫描、写状态、写 WP、跑环境检查或探索旁支。不得为了写 memory、WP、环境检查或补充状态文件而延迟首次 flag 返回。

立即输出（协议行必须独占一行，控制台靠它自动判定 solved）：
```text
FLAG: flag{xxxxxxxx}
```

随后给 2~5 条关键路径/验证依据/必要命令响应的简要过程；轻量笔记后结束解题回合，控制台再按设置决定是否发送独立收尾指令。

候选 flag 最小验证：格式匹配题目要求、来源属于当前题工件/服务/可复核计算、可用一次最短命令或原始响应回指；满足即 `Verified`，否则标 `Candidate`。未达 `Verified` 仅输出 `CANDIDATE: <值>` 并说明疑点；控制台只作疑似提示，不改 solved。`FLAG:` 表示 Agent 已验旗，控制台不会独立验证内容。

## 返回 flag 后
1. 输出 flag + 简要过程（已尝试什么、关键转折、结论）。
2. 轻量状态回写不阻塞 flag 输出；收尾时把主路径、confidence、关键命令追加到题目录 `notes.md`（或 `state.md`/`evidence.md`，若已创建）。
3. 解题回合默认不生成 writeup、长复盘、环境检查；操作员明确要求或控制台独立收尾指令到达后再做。控制台开启自动 WP 时也须等 Verified flag 所在回合结束，不提前开收尾。
4. 收到 WP 指令时按 `brain/prompt-modules/root/05-memory-writeup-env.md` 写可复现 Markdown，落实际题目录；新增脚本只放 artifacts/，不搬动、删除或覆盖已有工件。只回路径 + 1~3 句总结，不重复 `FLAG:` 协议行。
5. 不得删除 `brain/memory/`、题目录内任何工件、writeup、checkpoint；清理现场只清自己本轮产生的纯临时文件。

## 沉淀技术套路
解出后若沉淀出对未来题有复用价值的抽象套路（去题名/去实例标识/去 flag），按 `brain/prompt-modules/root/05-memory-writeup-env.md` 的条件更新 `brain/memory/`（追加式小编辑：新增条目 + 同步 `brain/memory/index.md`），并在收尾输出里注明改了哪个文件；不满足条件就在题目录 `notes.md` 单列一节「可复用套路」。

## 如果 flag 被判错 / 要求继续
立刻回退到分析态，重新建立假设；之前的排除项保留在 `evidence.md` / `notes.md` 里避免重走老路。
