# CTF 工具环境盘点与补装建议（2026-10-30）

结论先行：**基础层已够用**（Windows Python 3.13 已装 28 个 CTF 库 + node + git-bash 工具链 + WSL Ubuntu-24.04）；**重型工具分层补装**——Web/取证走 Windows 单文件 exe 与 pip，Pwn/动态调试走 WSL。巡检随时可跑：`bash brain/tools/env-check.sh`。

## 现状清单

### Agent 运行环境（重要前提）
派发的 zcode 会话跑在 **Windows 本机**，shell 是 Git Bash。每个会话自动挂载全部已配置 MCP（实测 18 个），其中对 CTF 有用的：`ida`（二进制静态分析）、`playwright`（浏览器/抓包）、`exa`/`tavily`/`firecrawl`（搜索）、`context7`（库文档）、`readgzh`（微信文章）、`fofamap`。Agent 缺本地工具时会自己 pip 装，但预装能省大量回合。

### Windows 本机（native）
- **已可用**：python 3.13 + pip；node；file/strings/xxd/od/unzip/tar/curl/openssl（git-bash）；gdb/objdump/readelf/nm（MinGW 版，主要面向 PE）；`vol`/`volshell`（volatility3，内存取证）；podman CLI。
- **Python 库已装 28 个**：pwntools 4.15、pycryptodome(x)、sympy、z3-solver、gmpy2、capstone、unicorn、lief、pefile、pyelftools、pillow、requests、httpx、beautifulsoup4、lxml、pyjwt、volatility3、py7zr、pyzipper、oletools、**rapidocr-onnxruntime**（模板里的 OCR 约定有真实依赖了）、numpy/scipy/matplotlib、libnum、yara-python、frida。
- **缺失**：见下"补装清单"。

### WSL Ubuntu-24.04（已安装，默认停止态，调用即启动）
- **已可用**：python 3.12（pwntools/sympy/z3/capstone 可导入；缺 pycryptodome、gmpy2）、gdb + gdb-multiarch、ROPgadget、one_gadget、binwalk、foremost、exiftool、tshark、gcc/make/patchelf、unzip/zip/file/curl/wget、podman。
- **缺失**：ropper、seccomp-tools、checksec、r2、upx、steghide、zsteg、zbarimg、volatility3、sqlmap、nmap、web 模糊测试器（ffuf/gobuster/dirsearch/nuclei）、john/hashcat、sage、qemu-user。

### 旧框架（D:\vshare\ctf）环境为何不能直接搬
旧环境绑定 Linux VM：`/mnt/hgfs/vshare/ctf`（VMware HGFS，不支持 symlink）+ `/home/lf619/.codex/memories/ctf-native-envs`（Sage/Foundry/Samba 原生路径）。安装脚本里的路径全是 VM 专属，只能借鉴思路（wheelhouse 离线缓存、prefix 安装、Docker wrapper 隔离 HOME），在新环境重新落地。

## 补装清单

### P0 —— 建议立即补（小成本，覆盖 80% 题型）

**Windows pip 一批**（派发会话最常用，缺了 Agent 就要自己装）：
```bash
pip install ropper ROPgadget checksecpy pyzbar stegano xdis dpkt web3 androguard RsaCtfTool
```
- `ropper`/`ROPgadget`：native 找 gadget；`checksecpy`：native 缺 checksec 的替代；`pyzbar` 自带 Windows DLL（二维码）；`xdis` 跨版本 pyc 反汇编（旧框架 memory 里有实战记录）；`RsaCtfTool` 是仓库安装，`pip install rsactftool` 若无此包则 `git clone` 后用。
- 注意：uncompyle6/decompyle3 不支持 Python 3.13 宿主，跨版本反编译统一走 `xdis pydisasm`。

**Windows 单文件 exe**（放 PATH 或 `brain/tools/bin/` 并加入 PATH）：
- ExifTool（exiftool.exe）、UPX、7-Zip（7z.exe）、SQLite3 CLI、Sysinternals strings64（可选）。
- Go 单二进制 web 工具：ffuf、gobuster、dirsearch(pip)、nuclei —— 直接下 release 丢 PATH。

**WSL apt/pip 一批**（Pwn 与 Linux 专属取证）：
```bash
wsl -d Ubuntu-24.04 -- bash -c "sudo apt update && sudo apt install -y radare2 ropper upx-ucl steghide zbar-tools qemu-user-static nmap sqlmap john hashcat gobuster seclists"
wsl -d Ubuntu-24.04 -- bash -c "pip3 install --user pycryptodome gmpy2 pwn initools 2>/dev/null; pip3 install --user seccomp-tools 2>/dev/null || true"
```
- `seccomp-tools` 是 Ruby gem：`sudo apt install -y ruby && sudo gem install seccomp-tools`。
- `checksec`：WSL 里 `pip3 install --user checksecpy` 或下载 bash 版 checksec.sh。
- pwntools 在 WSL 里打 ELF 进程交互才完整；Windows 的 pwntools 写脚本/静态构造 OK，`process()` 打 Linux ELF 不行——**AGENTS.md 已指引：ELF 动态调试与 pwntools 打本地进程走 WSL**。

### P1 —— 按方向需要再补

| 方向 | 组件 | 方式 |
| --- | --- | --- |
| Crypto 深水 | SageMath | WSL 里 mamba/conda 装（`conda create -n sage -c conda-forge sagemath`）；旧 `install-sage-workspace.sh` 思路参考，路径全部要改 |
| Pwn 深水 | pwninit、glibc-all-in-one、qemu 交叉调试 | WSL 手工装 |
| 取证深水 | stegseek（强爆 steghide）、testdisk/photorec、bulk_extractor | WSL apt / podman 镜像（旧框架 `build-bulk-extractor-image.sh` 思路可复刻到 podman） |
| Windows/AD 题 | impacket-suite、NetExec | `pip install impacket`；NetExec 走 WSL pipx |
| 移动题 | jadx、apktool、android build-tools | Windows exe 下载；WSL 亦可用 |
| 内网/MB | msf（旧框架走 Docker 镜像） | podman 拉 `metasploitframework/metasploit-framework`，wrapper 思路照旧 |

### P2 —— 观望
- Burp + burp-cn-mcp（旧框架有 wrapper）：重型 web 手工测试才需要，playwright + mitmproxy(pip) 先顶。
- 离线 wheelhouse：本机网络可用，暂不需要；比赛日如需离线，照旧框架 `pip download -d wheelhouse` 思路重建。

## 给 Agent 的调用约定（已写进 AGENTS.md / 03-tool-policy）
1. 优先 native：Windows Python + git-bash + MCP 覆盖大部分静态分析、crypto、misc、web 手工。
2. Linux 专属（ELF 动调、pwntools process、r2 深度、binwalk、qemu）：`wsl -d Ubuntu-24.04 -- bash -s < 脚本` 或 `wsl -d Ubuntu-24.04 -- bash -c '...'`；仓库在 WSL 侧路径 `/mnt/c/Users/lenovo/Desktop/ctf-web-zcode`。
3. 动手前先跑 `bash brain/tools/env-check.sh` 确认本轮要用的工具在哪个环境。
