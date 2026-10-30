# CTF 工具环境盘点与补装建议（2026-10-30）

> **P0 已于 2026-10-30 全部装齐并逐项验证通过**，实录见文末「安装实录」。P1 按方向需要再补。

结论先行：**基础层已够用**（Windows Python 3.13 已装 28+ 个 CTF 库 + node + git-bash 工具链 + WSL Ubuntu-24.04）；**重型工具分层补装**——Web/取证走 Windows 单文件 exe 与 pip，Pwn/动态调试走 WSL。巡检随时可跑：`bash brain/tools/env-check.sh`。Agent 可读的工具调用说明在 `brain/prompt-modules/root/03-tool-policy.md`「本机工具位图」一节。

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
| Crypto 深水 | SageMath | ✅ **已预装无需装**：WSL `/opt/miniforge3/envs/sage`（v10.7，实测 factor/det 正常）。调用：`wsl -d Ubuntu-24.04 -- bash -lc 'source /opt/miniforge3/bin/activate sage && sage ...'` |
| Pwn 深水 | pwninit、glibc-all-in-one、qemu 交叉调试 | WSL 手工装 |
| 取证深水 | stegseek（强爆 steghide）、testdisk/photorec、bulk_extractor | WSL apt / podman 镜像（旧框架 `build-bulk-extractor-image.sh` 思路可复刻到 podman） |
| Windows/AD 题 | impacket-suite、NetExec | `pip install impacket`；NetExec 走 WSL pipx |
| 移动题 | jadx、apktool、android build-tools | Windows exe 下载；WSL 亦可用 |
| 内网/MB | msf（旧框架走 Docker 镜像） | podman 拉 `metasploitframework/metasploit-framework`，wrapper 思路照旧 |

## 空间账本（2026-10-30 实测）

现状：C 盘 401G 总量剩 63G（85% 用），D 盘 552G 剩 46G（92% 用）。WSL 虚拟盘 `ext4.vhdx` 19G 在 C 盘（内部实际用 17G）。

| 安装项 | 落点 | 实测/估算体积 |
| --- | --- | --- |
| A. Windows pip 批 | C 盘 site-packages | ~150-200MB（web3+androguard 是大头） |
| B. Windows exe（不含 nuclei） | PATH 目录（可放 D 盘省 C 盘） | ~90MB；加 nuclei+模板 ~300MB |
| C. WSL apt 批（实测 62 包） | C 盘 vhdx 增长 | **457MB**；含 qemu-user-static 到 **587MB**（qemu 仅跨架构 pwn 需要，可砍） |
| D. SageMath | — | **0，已预装 5.4G 环境**（WSL 内，早前已装好） |

推荐组合 A+C(不含 qemu) ≈ **650MB**，全部装齐也只在 1GB 量级——工具安装本身对 C 盘 63G 余量没有压力。

真正值得回收的空间（按收益排序）：
1. **D:\vshare\ctf 旧 VM 离线环境 ~4.3G**（.ctf-pydeps 2.1G / .ctf-tools 1.1G / .ctf-wheelhouse 620M / .ctf-prefix 519M）——旧 VM 专属，新体系已不使用；另 archive 308M + 旧题目录 ~1.5G 可按需清。最多回收 ~5.8G（D 盘）。
2. **C 盘 Temp 3.4G**（`%LOCALAPPDATA%\Temp`，常规 Windows 临时文件清理）。
3. **pip 缓存 691M**（`pip cache purge`）。
4. **WSL 内部 ~6G**：conda 包缓存 3.5G（`conda clean -a`）+ Go 构建缓存 1.2G（`go clean -cache`）+ /var/log 835M + apt 缓存 ~600M。⚠ vhdx 删文件不会自动缩，要让 C 盘真正回血需 `wsl --shutdown` 后 `Optimize-VHD -Mode Full`（管理员）或 diskpart compact；不 compact 也可当作未来安装余量。

Sage 已预装这个发现同时把 P1 最大的安装项变成了零成本。

## 安装实录（2026-10-30，P0 全量完成并验证）

### 落点与体积
| 内容 | 位置 | 体积 |
| --- | --- | --- |
| Windows pip 批：ropper 1.13.13 / ROPgadget 7.7 / checksec.py 0.7.5 / pyzbar / stegano / xdis 6.3.0 / dpkt / web3 8.0 / androguard 4.1.4 | `AppData\Roaming\Python\Python313`（用户 site-packages，与既有 pwntools 同区） | 用户区共 ~915M（含既有库） |
| 单文件工具：7za 23.01 / exiftool 13.60 / ffuf 2.3.0 / gobuster 3.8.2 / nuclei 3.11.1 / sqlite3 3.54 / upx 5.3.0 | `C:\Users\lenovo\.ctf-bin` | 199M |
| nuclei 模板库 | `%USERPROFILE%\nuclei-templates` | ~88M |
| WSL apt 批：radare2 / upx / steghide / zbar / qemu-user-static / nmap / sqlmap / john / gobuster / ruby + seccomp-tools 1.7.1 gem + unar | WSL vhdx（C 盘） | ~600M |
| WSL python：pycryptodome（Crypto 命名空间）/ gmpy2 | WSL `~/.local` | ~20M |
| SageMath 全局包装器 `/usr/local/bin/sage` | WSL | 0（复用既有 5.4G conda 环境） |

**PATH 生效条件**：已追加到用户 PATH 的两个目录 `C:\Users\lenovo\.ctf-bin` 与 `...\Roaming\Python\Python313\Scripts`（ROPgadget/pwntools CLI 所在）。**只对改动后新启动的进程生效**——重启 console.js 后新派发的 Agent 会话可直接用短名；旧进程/当前会话请用绝对路径调用。

### 验证结果（全部通过）
native：ropper/ROPgadget/checksec（PE 与 ELF 双测）/pydisasm/pyzbar/dpkt/web3/androguard/stegano/xdis 导入全绿；frida 17.23.3 在 websockets 被升到 17.3 后实测仍正常。ctf-bin：7 个 exe 版本输出正常。WSL：gdb-multiarch/r2/nmap 7.94/sqlmap 1.8.4/john/steghide 0.5.1/zbarimg/upx/qemu-x86_64-static 8.2.2/seccomp-tools 1.7.1/unar/sage 10.7 包装器全绿；pwntools `import pwn` ✓、`from Crypto.Cipher import AES` ✓、gmpy2 ✓。

### 安装坑（后续维护必读）
1. **PyPI 无 `checksecpy` 包**，正确名字是 `checksec.py`；且 pip 事务式解析会因单个包名错误中止整批安装。
2. **checksec-py 硬钉 `lief==0.16.6`**：它安装时会把已有 lief 降级。已回退并保持 0.16.6——升级 lief 前先看这个 pin。
3. **web3 8.0 把 websockets 升到 17.3**，frida-tools 声明要求 <14；实测 frida CLI 正常，但若将来 frida 抽风，先怀疑这里。
4. **WSL 的 PEP 668**：裸 `pip3 install` 被拒，用 `pip3 install --user --break-system-packages` 或 apt 同名包；**apt 的 `python3-pycryptodome` 装的是 `Cryptodome` 命名空间**（pycryptodomex 变体），要 `Crypto` 命名空间必须走 pip。
5. **qemu 二进制在 noble 上带 `-static` 后缀**（`qemu-x86_64-static`），不是裸 `qemu-x86_64`。
6. **seccomp-tools 是 Ruby gem**，需要 `ruby-dev` 才能编译 racc 依赖，裸 ruby 装不上。
7. **`wsl.exe` 传参坑**：`wsl -- bash -c 'for c in ...; do $c ...'` 这类循环变量会被吞成空，复杂命令一律 `bash -s` + stdin heredoc 传入。
8. **exiftool.exe 必须和 `exiftool_files/` 目录放在一起**（它的 perl 运行库），只拷 exe 会坏。
9. 7-Zip 装的是 extra 包的 `7za.exe`（不支持 rar）；rar 解压统一走 WSL `unar`。

### 遗留（P1，按需再补）
pwninit、glibc-all-in-one、stegseek、testdisk/photorec、impacket/NetExec、jadx/apktool、msf(podman)、Burp。

### P2 —— 观望
- Burp + burp-cn-mcp（旧框架有 wrapper）：重型 web 手工测试才需要，playwright + mitmproxy(pip) 先顶。
- 离线 wheelhouse：本机网络可用，暂不需要；比赛日如需离线，照旧框架 `pip download -d wheelhouse` 思路重建。

## 给 Agent 的调用约定（已写进 AGENTS.md / 03-tool-policy）
1. 优先 native：Windows Python + git-bash + MCP 覆盖大部分静态分析、crypto、misc、web 手工。
2. Linux 专属（ELF 动调、pwntools process、r2 深度、binwalk、qemu）：`wsl -d Ubuntu-24.04 -- bash -s < 脚本` 或 `wsl -d Ubuntu-24.04 -- bash -c '...'`；仓库在 WSL 侧路径 `/mnt/c/Users/lenovo/Desktop/ctf-web-zcode`。
3. 动手前先跑 `bash brain/tools/env-check.sh` 确认本轮要用的工具在哪个环境。
