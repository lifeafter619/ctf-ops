# 发布验证记录

核对日期：2026-12-03。默认分支：`main`。公开仓库：[lifeafter619/ctf-ops](https://github.com/lifeafter619/ctf-ops)。许可证：MIT。

本次已经完成源码改动、本机自动化验证及 GitHub 公开发布，可以交给同学进行安装试用；尚未完成第二台实体电脑上的真实模型验收。以下结果只覆盖列明的条件。

## 本次交付

- 多台 Linux 主机：读取本机 SSH config 的具体别名、手填别名或主机地址、系统预设及自定义版本。
- 分配优先级：单题覆盖、题型分配、全局默认；支持单台、多台、显式不使用和继承。
- 提示词预览与新派发使用相同的主机信息；现有 MCP 配置与改题工具支持主机池和分配。
- SSH 登录检测、发行版/架构/内核识别、检测时间；连接改变后丢弃过期结果。检测要求正常主机指纹校验和非交互认证。
- Windows 启动器发现安装位置、支持显式指定路径和 `-CheckOnly`，不再依赖作者的 D 盘目录。
- 简明安装 README、开发文档、MIT LICENSE 和 Windows GitHub Actions 工作流。

## 已验证

环境：原生 Windows，Node.js `24.20.0`，Python `3.13.15`。启动器测试调用系统 `powershell.exe`；测试不修改用户全局环境。

| 检查 | 命令 / 方法 | 结果 |
| --- | --- | --- |
| 服务、MCP、启动器、规则与 Linux 主机回归 | `node probe/run-tests.cjs` | 646 个用例通过 |
| 完整浏览器回归 | `node probe/ui-check-run.cjs` | 627 项断言通过，无未捕获页面异常 |
| Python 桥接 | `python -I -B probe/zcode-bridge-check.py` | 30 个测试通过 |
| 新安装模拟 | 上述离线测试中的 `fresh-install-test.cjs` 和 `launcher-test.cjs` | 临时源码目录、独立用户目录、中文及空格路径、自定义安装位置；服务启动、配置持久化、页面和提示词可用 |
| Windows 短路径与目录隔离 | `brain-check.cjs` 和 `launcher-test.cjs` | 接受 `RUNNER~1` 等 8.3 路径；仍拒绝符号链接、junction 和越界目录 |
| SSH 测活边界 | `linux-hosts-test.cjs` 与 REST / 浏览器回归 | SSH 替身覆盖成功、失败、超时、输出过大、系统未识别及过期结果；未连接真实主机 |
| 自动保存竞态 | 浏览器回归 | 切换设置页时保留在途编辑；删除被拒绝后恢复主机，后续编辑可继续保存 |
| 静态检查 | Node / PowerShell 语法、Markdown 本地链接、工作流 YAML 解析、`git diff --check` | 全部通过；启动脚本保留 Windows PowerShell 所需的 UTF-8 BOM |
| 发布文件范围 | 跟踪文件与所有本地分支的历史路径、凭据模式扫描 | 发布前扫描当时可达的 84 个提交、759 个 blob；未发现运行数据目录或私钥文件。凭据模式命中均为本机协议测试夹具，不等同于完整安全审计 |

自动化结果置信度：**High**，限于上述替身与本机环境；新电脑真实使用的兼容性判断：**Medium**，还需下面的实机验收。

## GitHub 发布状态

仓库为 **Public**，默认分支为 `main`。发布时已有的 6 个本地分支已分别推送并核对远端提交：

- `main`
- `feat/agent-plugins-and-ctf-linkers`
- `feat/antigravity-desktop`
- `feat/autosave-settings-mcp-sync`
- `fix/main-audit-performance`
- `fix/qax-cup-audit-followup`

这些分支保留各自历史；其他分支的功能没有自动合并到 `main`。没有本地标签需要同步。

Windows GitHub Actions 已实际运行，并据此修复短路径兼容问题、测试启动限时和测试进程并发过高的问题。提交 `fce7771` 的 [Windows checks 运行记录](https://github.com/lifeafter619/ctf-ops/actions/runs/47119642327) 已通过：`windows-latest`、Node.js 24、Python 3.12.10，646 项离线测试及 30 项 Python 桥接测试全部成功。后续文档提交的状态以仓库 Actions 页面为准。

## 实机试用时的验收步骤

1. 在另一台 Windows 电脑安装 Node.js 24+、zcode，使用自己的账号完成桌面普通对话。
2. 下载源码 ZIP，解压到可写目录；双击 `启动控制台.cmd`，确认无需作者的用户目录或配置即可启动。
3. 在设置里选择自己的模型，通过“检查派发条件”；派发一道小型本地测试题，确认输出、续喂与停止可用。
4. 若使用 Linux，在终端先登录并核对 SSH 指纹，再导入两台主机；确认测活与系统识别显示正确。
5. 分别设置 Web / Pwn 主机，检查提示词预览；再测试单题多选和不使用。派发时确认 AI 在所选主机的本题工件目录工作。
6. 重启控制台，确认配置和选择保留；安装更新时检查对应提交的 Windows CI 结果。

当前未运行真实模型或真实 SSH 验收。现有 `docs/zcode-integration.md` 的协议实测属于历史记录，不能当作每个新桌面版本的兼容保证。

## 文档依据

核对官方文档时采用下列一手资料；这些资料描述各自产品行为，不等同于本项目实机测试。

- [ZCode：安装说明](https://zcode.z.ai/en/docs/install)
- [Microsoft：Windows OpenSSH 配置文件](https://learn.microsoft.com/en-us/windows-server/administration/openssh/openssh-server-configuration#openssh-configuration-files)
- [OpenBSD：ssh_config，Host / Include / Match](https://man.openbsd.org/ssh_config)
- [Node.js 24：SQLite API](https://nodejs.org/docs/latest-v24.x/api/sqlite.html) 与 [文件系统 API](https://nodejs.org/docs/latest-v24.x/api/fs.html)
- [Open Source Initiative：MIT License](https://opensource.org/license/mit)
