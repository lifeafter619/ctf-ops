# 根模块：Writeup / 记忆 / 环境检查

仅在需要状态写回、解后沉淀、writeup 或环境检查时读取。长任务恢复读 `brain/prompt-modules/root/06-long-horizon-memory.md`。

## 记忆边界
- 当前题过程记忆优先：`题目录/{notes.md,state.md,evidence.md,checkpoints/,artifacts/}`。同题恢复、多题隔离、exploit 细节都写这里；未解出、跨轮或分支变化时，state 永远比 memory 更重要。
- 当前题所有临时文件、脚本、payload、导出结果、扫描输出、解包目录和中间工件，都放入当前题 `题目录/artifacts/`；writeup 只引用这些路径，不引用散落在仓库根目录、其他题目录或全局 `/tmp` 的题目临时文件。
- 可复用技术记忆：`brain/memory/index.md`、`brain/memory/cross-category.md`、`brain/memory/{category}.md`。只沉淀抽象后的 `High/Verified` 技术模式、验证闭环、误导识别；不承担当前题恢复，不写题名、实例域名、附件 hash、flag、随机串、弱槽位名。

## 即时写回
这些事件优先更新 `题目录`：新入口/凭证/primitive/leak/crash/利用链结论，confidence 变化，排除大分支，大输出完成初筛，准备暂停/压缩/切题，做过抽象化搜索。

最少回写：`state.md` 记录当前主路径、confidence、下一步；`evidence.md` 记录 verified / ruled out / exact values / artifact index。低摩擦追加用：
```bash
python brain/tools/state_note.py --state-dir <实际题目录> --fact ... --artifact ... --conclusion ...
```

## Writeup 策略
- 解题回合默认不写 WP；只有操作员明确要求或控制台在 Verified flag 回合结束后发送独立收尾指令时才写。
- WP 是一个本地 Markdown 主文件；默认 `{题目录}/writeup.md`。
- 基于题目录的 `state.md`、`evidence.md`、`checkpoints/` 和 artifacts 回放，不只靠聊天记录。
- WP 必须可复现：入口、附件/服务、环境依赖、关键观察、失败/转折、关键命令/请求/payload、脚本与工件路径、预期输出、最终验证。
- WP 必须写明 flag 类型：静态 / 动态 / 不确定，并给依据。行文像参赛者给队友的复盘，不写 AI 腔或不可复核表述。
- 生成后只回 `writeup 路径 + 1~3 句总结`，不重复 `FLAG:` 协议行；新增脚本放本题 artifacts/，不搬动、删除或覆盖已有工件。

## WP 最小结构
```markdown
## [方向] 题目名称
### 关键信息
- 题目文件：
- 附件/服务：
- flag 类型：
- 最终 flag：
### 解题路线
- 最初判断：
- 关键转折：
- 最终路线：
### 关键步骤
- 环境准备：
- 关键命令/请求：
- 关键输出：
### 脚本与工件
- `path`：用途、运行方式、依赖
- 未使用额外脚本时写明。
### 复现步骤
1. 从原始题目文件/附件/服务状态开始。
2. 执行命令或脚本。
3. 对照预期输出确认中间结果。
4. 得到并验证 flag。
### 误导与证据转折
### Flag
```

## 轻量记忆更新
默认更新当前题 `state.md` / `evidence.md`（未建大状态时用 `notes.md`）。轻量记忆更新不得阻塞首次 flag 返回；如果已经到 flag 输出点且当前环境不能异步写文件，则延后到收尾或下一轮。

只有满足以下全部条件才更新 `brain/memory/`：已达 `High` 或 `Verified`；对未来题有复用价值；已去题目唯一标识；本地证据支撑而非只来自搜索或印象。多题并发时对 `brain/memory/` 只做追加式小编辑（新增条目 + 索引行），不做重排重写。

推荐格式：**触发**（什么特征命中） / **手法**（最短验证链或利用步骤） / **闭环**（成功判断标准）。写入时更新 `brain/memory/index.md`，必要时更新 `brain/memory/{category}.md` 或 `brain/memory/cross-category.md`。现场清理不得删除 `brain/memory/`、writeup、evidence、checkpoints、artifacts。

## 环境检查
解题中工具可用性不确定时，可按根规则运行只读 native 巡检：`powershell -NoProfile -File brain/tools/env-check.ps1`。下面的完整解后环境报告只在操作员明确要求时生成；不要阻塞 flag 返回。
```markdown
## 环境工具检查
| 工具 | 状态 | 用途 | 安装命令 |
|---|---|---|---|
```
内容：本次实际使用工具及版本、缺失/过旧工具、该方向常用但未安装工具。

## 未解出时汇报
已验证事实；已尝试方向与失败原因；当前最可能突破口；下一步 3 条可执行建议；关键工件路径。
