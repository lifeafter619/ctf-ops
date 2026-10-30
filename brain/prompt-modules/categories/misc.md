# Misc 详细模块

深入 Misc 时读取。先遵守 `brain/prompt-modules/root/00-decision-quick.md`；复杂时读 `brain/prompt-modules/root/00-decision-and-logic.md`。

## 决策原则
- Misc 只是表面分类；先根据原始工件识别本质，再决定是否转 Web/Reverse/Crypto/Forensics/Blockchain。
- 当前方向至少 `Medium`，或动作是附件指纹识别时，才继续重投入。
- 题面故事、自然语言提示、显眼关键词常是误导；工件指纹优先。

## 快速路径
附件指纹 → 判定本质（编码/隐写/流量/脚本沙箱/编程/跨方向）→ 工具先扫 → 人工突破关键点。

## 附件指纹与工具
- 指纹：`file`、`binwalk`、文件头尾、`strings`、`exiftool`、追加数据、嵌套压缩、异常扩展名、多文件顺序/命名/配套关系。
- 工具：PNG `zsteg -a`/`pngcheck`；JPEG `steghide`/`jsteg`；音频频谱/`stegolsb`；CyberChef/`xxd`/`base64`；二维码 `zbarimg`；压缩口令 `john`/`hashcat`/`fcrackzip`；分离 `binwalk -e`/`foremost`。

## 重定向
数学/加密 → Crypto；二进制校验 → Reverse；内存/磁盘/PCAP → Forensics；服务/API/认证 → Web；Python/JS/DSL 沙箱、Success/Failure、在线解释器/判题器 → 先按 pyjail/side-channel，再决定转向。转向前写清证据，不因文案强行转。

## Pyjail / Side-channel
先分黑名单阶段：源码字符串、AST、运行期、输出期。若可接触 `code object`、`frame`、`co_names`、`replace`、`function(...)`，优先检查运行期恢复禁用属性名。无直接回显时寻找布尔/长度/异常差异，逐字恢复，不执着一次性打印。

## 收口
通用规则见 `_common.md`。目标是尽快转到真实本质方向；多层编码每层记录中间值来源，避免最后无法解释。
