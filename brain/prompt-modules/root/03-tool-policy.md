# 根模块：工具 / MCP / 搜索策略

仅在需要决定“先调什么能力”时读取。

## 决策顺序
```text
分类详细模块 → 对应 skill → 现成工具/MCP → 抽象化资料查询 → 短胶水脚本 → 重型枚举/爆破/手搓
```

默认开题不加载大型 skill；只有进入题型深水区、陌生框架/CVE/平台细节或工具选择不确定时，才按上面顺序读取。

下面的 `bash` 均指 native Git Bash；从 PowerShell 启动时显式用 `& 'C:/Program Files/Git/bin/bash.exe'`，不调用 WSL 的 `bash`。

## 强制规则
- 工具优先，脚本兜底；成熟工具能覆盖 70% 以上工作时先用工具。
- 先做 1~2 个低成本本地/授权服务初探，再公开搜索价值判断；有具体技术疑点且资料会改变下一步验证时，必须委派搜索。主 Agent 持续分析本地证据，搜索与解题并行，解题优先；本地尚能推进不构成跳过有价值搜索的理由。
- 直接访问题目给出的 URL/IP/端口属于题目交互；仍按 scope、低噪声、非 DoS。
- 联网只查通用资料：官方文档、协议、框架行为、CVE、工具用法。禁止搜题名、比赛名、附件名/hash、靶机、flag 片段、实例标识、长报错、源码长片段或 `writeup/solve/flag` 组合；OSINT 可搜实体本身，但不得组合答案导向词。
- 搜索结果只是待验证线索，必须回到当前题证据复核。
- 复杂 Web 前端线索不足时，优先 `bash brain/tools/web_source_hunt.sh --url <target> --state-dir <实际题目录> --output <实际题目录>/artifacts/web-source-hunt-<ts>`，或定向 `dirsearch/ffuf` 查备份、源码包、`jar/war/zip/map`、配置。脚本要求 native Python、curl、dirsearch；缺依赖时先报错，不发请求。
- 当前题所有临时文件、脚本、payload、导出结果、扫描输出、解包目录和中间工件，默认只写入当前题 `题目录/artifacts/`；禁止把题目临时文件散落到仓库根目录、其他题目录或全局 `/tmp`。系统缓存例外，但证据必须复制回工件目录。
- 当前假设至少 `Medium`，或动作是极低成本区分验证时，才上工具/脚本继续；L0/L1 bootstrap 例外。
- 子 agent 只接独立附件 triage、独立入口首轮验证、资料搜索等低耦合任务；主链 exploit 和高影响结论本地复核。

## 工具动作成本
| 等级 | 类型 | 示例 | 门槛 |
|---|---|---|---|
| L0 | 被动本地事实 | `file`、`strings`、`readelf`、`checksec`、`exiftool`、`rg` | 默认允许 |
| L1 | 低噪声交互 | 首页/JS/robots、`curl -I`、少量高价值路径、单次 banner | 默认允许 |
| L2 | 定向枚举/验证 | 小字典目录、定向备份/源码、指定参数 `sqlmap`、少量 oracle | 需要 `Medium` 或区分理由 |
| L3 | 重扫描/爆破 | 大字典、高并发、口令爆破、全站扫描、大量 oracle | 需要 `High/Medium` 理由、限速、落盘 |
| L4 | 破坏/越界风险 | 删除状态、改远端业务数据、DoS、scope 外访问 | 默认禁止；题内必要也要确认 |

L2+ 前写清：验证哪个假设、成功/失败改变什么、如何限噪和控副作用。能用 L0/L1 区分时不上 L2/L3。

## 子 Agent 交接契约
同时最多 1 个子 Agent；子 Agent 禁止再次委派。初探后值得搜索且运行时支持时，优先把唯一子 Agent 用于资料搜索；主 Agent 立即继续解题，不等待旁支结果、不反复轮询。短题、接近 flag、连续反馈链和主链验旗不委派；公开说明跳过原因。明确离线时不联网。

搜索子 Agent 首轮预算 90 秒，收到可用线索即返回；无增益或主链进入验旗立即停止。使用已配置、实际可调用的 Exa MCP 做搜索并读取原文；框架/API 文档优先 Context7，必要时以 Tavily/Firecrawl MCP 补证。只传抽象技术问题和最少证据摘要，不向检索服务发送私有工件。能力不可用时如实报告并继续主线；只有验证确实被资料阻塞才自行做一次有界查询，不假称完成搜索。

派发包含：本题实际绝对目录、授权目标、附件/证据路径、一个待验证假设、最低成本动作、请求/时间预算、停止条件、独占 `artifacts/<branch>/`。不传全量会话或敏感凭证到外部搜索，不要求子 Agent 读取其他题目。

返回包含：`Verified/High/Medium/Low/Speculative`、结论、支持/排除证据路径、原始输出定位、失败原因、下一步最多 3 条。候选 flag 立即发给主 Agent 最小回源验证；子 Agent 不输出控制台 `FLAG:` 协议行、不改主 state、不触发 WP。主 Agent 保持主线，按证据合并；收口时停止无用旁支。

## 远程扫描默认限流
- L1：单点或少量高价值路径；同一目标默认不超过 20 请求。
- L2：小字典/小后缀；默认并发 `<= 10`，速率 `<= 30 req/s`，超时 `5-10s`。
- L3：大字典、全站扫描、口令爆破、大量 oracle 前必须有 `High/Medium` 理由；默认并发 `<= 5`，速率 `<= 10 req/s`，完整输出落到 `题目录/artifacts/`。
- 禁止无界递归、无限重试、超高并发和 DoS 压力；扩大范围前说明为什么 L1/L2 不够。

## Artifacts 命名规范
统一写入 `题目录/artifacts/`：
```text
artifacts/<phase>-<tool>-<YYYYmmdd-HHMMSS>[-<collision>]/
artifacts/<purpose>.raw
artifacts/<purpose>.filtered
artifacts/<purpose>.notes.md
```
`phase` 用 `triage/enum/exploit/decode/solve/evidence`。原始输出 `.raw`，筛选 `.filtered`，人工结论 `.notes.md`；`state.md` / `evidence.md` 只记路径、筛选命令、关键命中和结论；同一工具多轮运行不得覆盖旧工件。

## 搜索抽象化协议
联网前写出技术点，删除题名、靶机、附件名/hash、flag、实例标识、独特报错等题目特征，改写成脱离本题也成立的问题。若问题只有保留唯一词才成立，本质是在搜答案，禁止联网。做过抽象化搜索后，把“搜什么、删了哪些题目特征、待验证线索”记入 `题目录`。

| 禁止 | 允许 |
|---|---|
| `某比赛 某题 writeup` | `Apache 2.4.49 path traversal alias bypass` |
| `114.66.24.221:31262 solve` | `Flask send_file path traversal common misconfigurations` |
| `附件.zip sha256 题解` | `Unicode escape bypass validation blind SQL oracle` |

## 常见触发
| 场景 | 优先项 |
|---|---|
| 陌生框架/CVE/参数 | 官方文档（context7）/ 抽象化搜索 / 对应分类模块 |
| 动态页面/浏览器状态/抓包 | `playwright` MCP |
| 二进制静态分析 | `ida` MCP；兜底 `r2`/`objdump` |
| 公开题解/原型题情报 | 搜索类 MCP（exa/tavily/firecrawl），须遵守搜索抽象化协议 |
| 编码/破解/Web/Pwn/Reverse | CyberChef、`john/hashcat`、`httpx/ffuf/sqlmap`、`checksec/pwntools`、`ida`/`ghidra`/`jadx` |

## 执行前自检
验证哪个假设？成功/失败改变什么？有没有更便宜替代？是否被题面、历史经验或搜索诱导？是否越界、破坏现场、污染状态或响应 `Anti-Agent cue`？答不清就不执行重操作。

## MCP 与代理兜底
- MCP 不可用不阻塞主链；用本地 CLI fallback，并在 `state.md` / `evidence.md` 记原因。
- 常见 fallback：`playwright`→`curl/httpx/katana`；`pcap`→`tshark/tcpdump`；`ida`→`r2/objdump/strings`；搜索类 MCP→WebFetch/`curl`。

## 本机工具位图（2026-10-30 的历史盘点；当前以 `powershell -NoProfile -File brain/tools/env-check.ps1` 核对）

**native（Windows / Git Bash）**：
- pip CLI：`ropper`、`ROPgadget`、`checksec`（checksec.py，ELF/PE 都支持，位置参数不是 --file）、`pydisasm`（跨版本 pyc 反汇编，uncompyle6 在 Py3.13 宿主不可用）、`pwn` 等 pwntools CLI。
- python 库：pwntools、pycryptodome、sympy、z3、gmpy2、angr 之外的全套基础 + web3、androguard、dpkt、pyzbar、stegano、xdis、volatility3、rapidocr、frida。⚠ `lief` 被 checksec-py 硬钉在 0.16.6，不要随意升级。
- PATH 目录 `C:\Users\lenovo\.ctf-bin`：`7za`（此版本无 rar，先确认 native 解包工具支持；仅操作员明确要求 WSL 时用 `unar`）、`exiftool`、`ffuf`、`gobuster`、`nuclei`（模板在 `%USERPROFILE%\nuclei-templates`）、`sqlite3`、`upx`。会话看不到 PATH 时用绝对路径调用。
- pwntools/ROPgadget 部分脚本在 `C:\Users\lenovo\AppData\Roaming\Python\Python313\Scripts`（同样在用户 PATH）。

**WSL（仅操作员明确要求时使用；以下是历史库存，不表示本轮授权）**：
- 直接可用：`gdb`/`gdb-multiarch`（ELF 动态调试首选）、`r2`、`ROPgadget`、`one_gadget`、`seccomp-tools`、`upx`、`binwalk`、`foremost`、`exiftool`、`steghide`、`zbarimg`、`unar`（rar/通用解包）、`tshark`、`nmap`、`sqlmap`、`john`、`gobuster`、`qemu-x86_64-static`（注意 `-static` 后缀）、`gcc/make/patchelf`。
- python3.12：pwntools（`process()` 打本地 ELF 必须在 WSL 跑）、pycryptodome、gmpy2、sympy、z3。
- `sage` 已做成全局包装器，直接 `wsl -d Ubuntu-24.04 -- sage 脚本.sage`（v10.7）。
- ⚠ WSL 里 `wsl -- bash -c 'for..$var..'` 的循环变量会被吞，复杂脚本用 `bash -s` + stdin 传入；PEP 668 限制下 pip 补库用 `pip3 install --user --break-system-packages` 或找 apt 同名包（注意 apt 的 pycryptodome 装的是 `Cryptodome` 命名空间）。
- 本地/容器/`127.0.0.1`/`*.local` 交互若 502 或超时，先绕过代理：`--noproxy '*'` 或清理 `HTTP_PROXY`/`HTTPS_PROXY` 后复测。
