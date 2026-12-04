# CTF OPS

给 CTF 队伍用的 AI 做题控制台：录入题目和附件，一键交给 zcode Agent；在网页中查看输出、补充线索、确认 flag、导出 writeup。需要 Linux 的题，可以把指定的虚拟机或 SSH 主机随提示词交给 AI 使用。

**面向原生 Windows。控制台零 npm 运行依赖，无需 Docker、WSL 或前端构建。** AI 能力来自你自己的 zcode 登录或模型渠道；本项目不提供模型额度。

本开发分支新增 [协议 / 浏览器采集、材料审批与自动派发](docs/linker-preparation.md)：支持预填或普通附件自动下载，网盘人工补齐，动态靶机分阶段解题，以及 Misc 本机、其他题型远端的派发规则。

**本分支的两个启动入口：**

| 双击脚本 | 实际运行 | 数据位置 |
| --- | --- | --- |
| `启动控制台.cmd` | 本地 `main` 的基础版 | `.launch/main/data`、`.launch/main/tasks`、`.launch/main/exports` |
| `启动测试版.cmd` | 当前 `feat/agent-plugins-and-ctf-linkers` 测试版 | 当前目录的 `data`、`tasks`、`exports` |

两个入口需要 Git 和完整仓库。基础版首次启动会创建独立的 `.launch/main` 工作目录，以后跟随本地 `main` 更新，不自动联网拉取；不会切换当前开发目录的分支。两版的数据、配置和控制台令牌分别保存，已有数据仍留在测试版，不自动复制；基础版首次使用需重新配置。请先关闭一个控制台窗口再启动另一个，启动器会阻止两个入口同时运行。关闭控制台不等于停止 zcode 中的解题会话，需停止的题目请先在对应版本操作。

以下通用安装说明适用于 `main` 发布版；本测试分支的 ZIP 副本没有 Git 历史，需用 `powershell -NoProfile -ExecutionPolicy Bypass -File .\start-console.ps1` 直接运行当前代码，不能切换基础版。自定义路径和检查参数也可配合 `-Edition Main` / `-Edition Test` 使用；未指定时运行当前目录。

## 1. 安装软件

| 软件 | 如何准备 |
| --- | --- |
| **Node.js 24.x 或更新版本** | 从 [Node.js 官网](https://nodejs.org/en/download) 下载 Windows 安装包；安装后重新打开终端，执行 `node -v` 确认版本 |
| **zcode 桌面版** | 按 [官方安装说明](https://zcode.z.ai/en/docs/install) 安装，登录或配置自己的模型渠道，先在桌面中完成一次普通对话 |
| 浏览器 | 使用 Edge 或 Chrome |

按需要安装：

- **SSH 连接 Linux**：Windows“可选功能”中的 **OpenSSH 客户端**，`ssh -V` 能输出版本即可；Linux 机器需要启动 SSH 服务。
- **做题工具**：Python 3、Git for Windows（提供 Git Bash），以及各题型需要的工具。控制台不会替你安装它们。
- **开发和测试**：见 [开发与验证](docs/development.md)。只使用控制台不必安装 Playwright。

## 2. 下载并启动

1. 在本仓库 GitHub 页面选择 **Code → Download ZIP**，解压到有写入权限的目录，例如 `C:\CTF\ctf-ops`。也可以用 Git 克隆 `main`。不要直接在压缩包里运行。
2. 双击根目录的 **`启动控制台.cmd`**。
3. 在窗口中复制带 token 的本机地址，用浏览器打开。
4. 到 **设置 → 常用** 选择自己账号可用的默认模型，再到 **设置 → 连接 → 检查派发条件**。
5. 新建比赛，粘贴题名、描述、靶机地址，拖入附件，点击 **创建并开跑**。

使用 Git 下载源码：

```powershell
git clone --branch main https://github.com/lifeafter619/ctf-ops.git
Set-Location ctf-ops
```

启动器会查找已运行的 zcode、常见安装目录和安装记录；没找到时会提示填写 `ZCode.exe` 路径。**无需把软件装在 D 盘，也无需复制作者的 `data/` 或个人配置。**

若 zcode 已在运行但未启用调试端口，先保存桌面中的工作并完全退出 zcode，再双击启动器。启动器使用本机 `127.0.0.1:9231` 连接桌面，不会强制结束已有桌面进程。

自定义安装目录可在 PowerShell 中指定：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\start-console.ps1 -ZcodePath 'E:\Apps\ZCode\ZCode.exe'
```

只检查 Node 和安装路径，不启动软件：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\start-console.ps1 -CheckOnly
# 自定义目录也可同时传入 -ZcodePath
```

上述参数不修改系统环境变量或全局执行策略。正常启动后路径保存在 `data/config.json`。以后优先用启动器；桌面已经通过启动器打开时，也可运行 `node console.js`。直接运行 Node 不负责查找或启动桌面。

## 3. 配置 Linux 做题环境

在 **设置 → 连接 → Linux 做题环境** 添加主机，支持多台：

- **读取本机 SSH config**：从 `%USERPROFILE%\.ssh\config` 导入具体的 `Host` 别名，点击所需主机加入。连接时沿用本机密钥、跳板机等设置；不把私钥或整个配置文件发给 AI。
- **手动添加**：填写名称、IP/域名、用户、端口、系统与版本。系统框可选 Ubuntu、Kali、Debian、Fedora 等预设，也可自行填写。复杂身份/跳板机配置请使用 SSH 别名。
- **检查连接并识别系统**：通过 SSH 验证登录并读取 Linux 发行版、架构和内核；分别显示连接结果、系统识别结果和检测时间。手填版本不会冒充检测结果。

首次连接先在 PowerShell 中执行 `ssh 别名`（手填主机则用 `ssh -p 22 用户@地址`），核对主机指纹并确认能登录。网页检测不弹密码框，需要密钥或 ssh-agent 可用，不会跳过主机密钥校验。检测结果是历史快照。

**分配优先级：单题选择 → 题型分配 → 全局默认。**

| 用法 | 配置方式 |
| --- | --- |
| 只有一台 Linux | 第一台添加时自动设为全局默认，新题默认写入这台机器 |
| Web 与 Pwn 用不同机器 | 在“默认分配”里为 Web、Pwn 分别勾选主机 |
| 一道题需要多台机器 | 在录入台或题目卡片展开“Linux 环境”，取消“跟随默认”，勾选多台 |
| 某题不需要 Linux | 取消“跟随默认”后取消全部主机 |
| 暂时不用某台机器 | 关闭“启用”；仍被题目显式选择的机器需先解除分配才能删除 |

选中的所有主机会合并进提示词，由 AI 按任务选择用途和顺序。配置对**下一次新派发**生效；已有会话不会自动收到新配置，可以通过续喂告知变化。远程工件按题目 ID 隔离，并保留本机附件原件。

这是本机 Agent 可使用的 Linux 工具环境；已有的“远程机器 / zcode 远程项目”用于把整个 Agent 会话派到远程项目。SSH 别名属于控制台所在的 Windows 用户，不能假定远程 Agent 拥有同一份配置。

## 4. 日常使用

- **录入与并发**：批量建题、附件上传、按题型分组、并发排队、逐题模型与提示词。
- **指挥与收尾**：实时输出、续喂、打断、候选 flag 人工判定、自动 writeup、按比赛导出。
- **MCP**：在“设置 → 接入”查看配置；Linux 主机池和分配可通过现有配置、改题和预览提示词工具管理。
- **理论题**：独立的文本/图片问答，不占 CTF 解题并发。

详细说明：[操作手册](docs/usage.md) · [远程项目](docs/remote-executors.md) · [Agent 规则](docs/agent-brain.md) · [实现细节](docs/internals.md)。

## 5. 常见问题

| 现象 | 处理 |
| --- | --- |
| `node` 找不到或版本太旧 | 安装 Node.js 24+，重新打开终端 |
| 找不到 zcode | 用 `-ZcodePath` 指向实际 `ZCode.exe`，不要填写快捷方式 `.lnk` |
| 缺少 `resources/glm/zcode.cjs` | 安装包结构与当前桥接不兼容；记录桌面版本及报错后反馈 |
| 桌面未连接 | 保存工作、完全退出 zcode，再运行启动器 |
| 默认模型不可用 | 在“设置 → 常用”选择自己渠道中已有的模型 |
| 7891 端口被占用 | 检查是否重复启动，或修改 `data/config.json` 的 `port` 后重启 |
| SSH 指纹或认证失败 | 在本机终端手动登录、核对指纹、检查密钥/ssh-agent；配置中不存密码 |
| SSH config 没列出所有主机 | 导入支持 `.ssh` 内普通 `Include` 和具体别名；不枚举通配符或执行 `Match`，遗漏的别名可手动填写 |
| 双击窗口报错 | 窗口会保留；查看 `data/console-errors.log`，分享前删除 token、主机地址和题目内容 |

## 数据、更新与兼容性

- `data/` 保存 token、配置与题目索引；`tasks/` 保存附件和现场；`exports/` 保存 writeup。它们都被 Git 忽略；分享源码不要打包自己的运行目录。
- 更新前停止控制台并备份以上目录。Git 用户可拉取 `main`；ZIP 用户用新源码覆盖程序文件，保留自己的运行目录。
- 服务默认监听 `0.0.0.0:7891`，以 token 控制访问，**不要把端口暴露到公网**，截图需遮住 token。
- 本项目使用 zcode 桌面内部协议，桌面升级可能需要适配。验证涵盖原生 Windows、Node 24、离线协议替身、中文路径、自定义安装位置和独立用户目录；尚未在第二台实体电脑完成真实模型派发验收。详见 [发布验证记录](docs/release-readiness.md)。

## 目录

```text
启动控制台.cmd / start-console.ps1  Windows 启动与安装自检
console.js / server/               Node 服务与派发逻辑
console.html / web/                网页界面，无构建步骤
linux-hosts.cjs                    SSH 导入、主机校验、系统探测与提示词
mcp-server.cjs                     MCP 服务
linkers/                          平台取题、附件与交旗
mcp-stdio-client.cjs / providers/  MCP 传输与 Provider v1 Mock（未接入派发）
brain/ / AGENTS.md                 Agent 规则与工具
probe/                            隔离回归测试
docs/                             操作、开发和协议说明
```

## Linker 与 Provider

- [平台 Linker](docs/linkers.md)：CTFd / GZCTF / Ret2Shell、分页取题、附件和提交边界。
- [行为提醒与执行图](docs/task-observation.md)：监视设置、提交恢复、靶机身份及两类远程环境。
- [Linker v1 契约](docs/linker-contract-v1.md)：能力声明与兼容性检查。
- [Provider v1](docs/providers.md)：持久化 Mock 与会话生命周期。

## 许可证

[MIT](LICENSE) · Copyright © 2026 CTF OPS contributors。
