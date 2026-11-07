# 远程执行器（Remote Executors）

> 把多台 Linux 服务器（Claude Code / Codex headless CLI）并入控制台调度：静态题分流到远程并发解，本机 zcode 继续跑 Web 等依赖本机工具链的题。
> 实现于 console.js 的 `RemoteCliExecutor` + 执行器路由层（M1-M4，2026-11-07）。

## 1. 架构

```
console.js
 ├─ 执行器 local ：本机 zcode app-server（常驻进程 + 多会话）
 └─ 执行器 ssh:N ：每台服务器一条配置（host/user/keyPath/engines/maxSlots）
      每题一个远程工作区  ~/ctf/<题目录名>/
      派发 = scp 类推送(tar over ssh) + spawn ssh 跑 headless CLI
      回合 = 一个 ssh 进程；stdout 逐行 JSON → 翻译成控制台事件
      退出 = 回合结束 → 自动 tar 拉回产物 → artifacts/remote-<执行器>/
```

与 local 的关键差异：

| 维度 | local（zcode） | ssh（claude/codex） |
|---|---|---|
| 进程模型 | 常驻 app-server，多会话 | **一个回合一个 ssh 进程** |
| 会话号 | app-server 的 `sess_*` | 控制台自生成 `r_*`；引擎原生 id 存 `remoteSid` |
| 续喂 | `session/send` 同进程 | 新进程 `--resume <remoteSid>`（claude）/ `exec resume`（codex） |
| 停止 | `session/stop` RPC | kill 本地 ssh（远程 CLI 随连接断开收 HUP） |
| 模型预检 | `provider/testModelConnectivity` | 跳过；用 ssh 探活（60s 周期） |
| 桌面索引 | 直写 tasks-index.sqlite | 不写（`sess_` 前缀红线天然隔离） |
| 回合结束信号 | 三信号去重 | 进程退出码 |

并发闸**按执行器分池**：`maxConcurrent` 管 local，每台服务器自己的 `maxSlots`（4C8G 建议 1-2）；一台满载不影响其他池出队。

## 2. 安全边界

- SSH 私钥只存路径（`data/config.json`），内容不读不回显；`data/` 已 gitignore。
- 远程命令注入防线：题目录名与附件名必须匹配 `^[A-Za-z0-9_\-. ]{1,80}$`（`remoteSafeName`），不合法拒绝派发并提示改名；提示词一律经 stdin 传递，不进命令行。
- executor 配置的 host/user 走字符白名单校验（`validateExecutors`），prompt 永不拼进远程 shell。
- `AGENTS-REMOTE` 规则内置在 console.js（`REMOTE_AGENTS_MD`），随工作区推送到每题目录的 `AGENTS.md`——claude/codex 都会自动加载；含 `FLAG:`/`CANDIDATE:` 行协议与隔离规则。
- 远程产物拉回只收**新增文件**（排除 AGENTS.md 与推送的附件本体），落到本题 `artifacts/remote-<执行器>/`，不覆盖本地现场。

## 3. 部署清单（每台服务器过一遍）

### 3.1 控制台机（Windows）

```powershell
ssh-keygen -t ed25519 -f data\id_ctfops -N '""'   # data/ 已 gitignore,密钥不进库
```

### 3.2 服务器（Linux）

```bash
# 建专用用户 + 装运行时
sudo useradd -m ctf && sudo -u ctf -i
# Node ≥ 20(claude/codex 依赖)
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt install -y nodejs
# 两个引擎
sudo npm i -g @anthropic-ai/claude-code @openai/codex
# 登录(按各自账号体系;API key 或订阅登录二选一)
claude login          # 或 export ANTHROPIC_API_KEY=...
codex login           # 或 export OPENAI_API_KEY=...
# headless 冒烟 —— 跑通即达接入条件
claude -p hi
codex exec "say hi"
```

### 3.3 接入控制台

1. 控制台机把公钥 `data/id_ctfops.pub` 追加到服务器 `~ctf/.ssh/authorized_keys`（权限 600，目录 700）。
2. 验证：`ssh -i data/id_ctfops ctf@<host> uname -a`（免密直通）。
3. 控制台设置 → 派发 → 远程执行器 →「+ 添加服务器」：id（如 `srv1`）/ 用户 / 主机 / 私钥路径（`data/id_ctfops`）/ 引擎勾选 / 槽位 → 保存。
4. **重启 console.js**（执行器配置重启生效）。
5. 跑探针校准协议：`node probe/remote-cli-probe.cjs srv1 both`——确认两引擎事件形状与 resume 行为；若 codex 形状与解析器不符，按探针输出调整 `parseCliStreamLine` 的 codex 分支。

### 3.4 静态题工具链（可选，按 tool-inventory.md 清单）

```bash
pip install --user pwntools pycryptodome sympy z3-solver capstone pyelftools
sudo apt install -y gdb binwalk foremost exiftool tshark
```

## 4. 使用流程

1. 题目录入照旧（附件落本地 `tasks/<题名>/`）。
2. 卡片「高级 · 模式 / 模型 / 执行器」选远程执行器（徽标 `@srv1` 显示当前归属），可再选引擎 claude/codex。
3. 派发：控制台把附件 + AGENTS.md 推到服务器 `~/ctf/<题目录>/`，spawn 引擎进程，卡片终端实时流式输出（claude stream-json / codex exec --json → 统一翻译）。
4. flag 协议不变：`FLAG: <值>` 独占一行 = 已验旗 → solved；`CANDIDATE:` 仅疑似。
5. 续喂照旧一句话；远程走 `--resume`，同引擎会话上下文延续。**控制台重启会把远程 running 题标 interrupted（ssh 进程已死），续喂即可带上下文恢复。**
6. 回合结束自动拉回产物；也可随时看卡片「动态」时间线里的 `artifacts-pulled` / `artifacts-pull-failed`。

## 5. 协议实现状态

| 引擎 | 流式 | 事件形状 | resume | 状态 |
|---|---|---|---|---|
| claude | `--print - --output-format stream-json --verbose` | `system/init`(session_id)、`assistant`(content[].text)、`result` | `--resume <id>` | 按官方文档实现，**待真机探针确认** |
| codex | `exec --json -` | `item.completed`(agent_message) 兜底 | `exec resume <id>` | 按公开形状兜底，**必须先跑探针**再投产 |

权限模式：claude 用 `--permission-mode bypassPermissions`（CTF 无人值守场景）；远程机器即沙箱。

## 6. 故障排查

| 症状 | 处置 |
|---|---|
| 设置页执行器 ●○ 灰点 | ssh 探活失败：跑 `ssh -i <keyPath> <user>@<host> true` 手查（密钥权限/网络/BatchMode 禁密码） |
| 派发报「含远程执行器不允许的字符」 | 题名/附件名含引号等 shell 元字符，按提示改名 |
| 派发报「推送附件失败」 | 看 console.js 控制台输出的 ssh stderr 尾行；多为磁盘满或远程目录权限 |
| 回合立刻退出 + ⚠ 横幅 | 引擎未登录/版本不符：服务器上手动跑 `claude -p hi` 验证 |
| 续喂报「缺少可恢复的引擎会话 id」 | 首回合没捕获到 session_id（事件形状与解析器不符）→ 跑 remote-cli-probe.cjs 对照 |
| 产物没拉回 | 「动态」时间线看 artifacts-pull-failed 原因；手动 `ssh host "tar -C ~/ctf/<题> -cf - ." | tar -xf -` 验证 |
