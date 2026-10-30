#!/usr/bin/env bash
# CTF 工具环境巡检：native(Git Bash/Windows) + WSL(Ubuntu) 两套环境一次看完。
# 用法: bash brain/tools/env-check.sh [WSL发行版名]   （默认 Ubuntu-24.04）
set -u

WSL_DISTRO="${1:-Ubuntu-24.04}"

echo "== native (Git Bash / Windows PATH) =="
for c in python pip node file strings xxd od 7z unzip tar curl wget openssl sqlite3 \
         gdb objdump readelf nm checksec ROPgadget ropper one_gadget seccomp-tools \
         r2 rabin2 upx binwalk foremost exiftool steghide zsteg zbarimg vol \
         tshark sqlmap nmap ffuf gobuster dirsearch feroxbuster nuclei \
         john hashcat sage java jadx apktool docker podman wsl; do
  if command -v "$c" >/dev/null 2>&1; then echo "OK  $c"; else echo "--  $c"; fi
done

echo
echo "== python 库 (native) =="
python - <<'PY' 2>/dev/null || echo "python 不可用"
import importlib.metadata as md
for n in ["pwntools","pycryptodome","sympy","z3-solver","gmpy2","angr","capstone","unicorn",
          "lief","pefile","pyelftools","pillow","httpx","pyjwt","web3","volatility3",
          "dpkt","pyshark","py7zr","pyzipper","oletools","rapidocr-onnxruntime","libnum",
          "yara-python","xdis","frida","androguard","qiling","stegano","pyzbar"]:
    try: print(f"OK  {n}=={md.version(n)}")
    except Exception: print(f"--  {n}")
PY

echo
echo "== WSL ($WSL_DISTRO) =="
if command -v wsl >/dev/null 2>&1; then
  MSYS_NO_PATHCONV=1 wsl -d "$WSL_DISTRO" -- bash -s <<'WSLEOF' 2>&1 || echo "WSL 发行版不可用"
for c in python3 pip3 gdb gdb-multiarch checksec ROPgadget ropper one_gadget seccomp-tools \
         r2 rabin2 upx binwalk foremost exiftool steghide zsteg zbarimg \
         tshark volatility3 vol sqlmap nmap nikto ffuf gobuster dirsearch nuclei \
         john hashcat sage unzip zip file strings xxd curl wget gcc make patchelf qemu-x86_64 docker podman; do
  if command -v "$c" >/dev/null 2>&1; then echo "OK  $c"; else echo "--  $c"; fi
done
python3 -c "import pwn, Crypto, sympy, z3" 2>/dev/null && echo "OK  pylibs pwn/Crypto/sympy/z3" || echo "--  pylibs pwn/Crypto/sympy/z3（部分缺失）"
python3 --version
source /opt/miniforge3/bin/activate sage 2>/dev/null && sage --version 2>/dev/null | head -1 || echo "--  sage（conda 环境未找到）"
WSLEOF
else
  echo "本机无 wsl"
fi
