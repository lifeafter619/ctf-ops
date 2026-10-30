# Forensics 详细模块

深入 Forensics 时读取。先遵守 `brain/prompt-modules/root/00-decision-quick.md`；复杂时读 `brain/prompt-modules/root/00-decision-and-logic.md`。

## 决策原则
- 题面叙事、文件名、目录名、聊天提示只是弱线索；高权重证据是原始证物、时间线、偏移、协议内容、恢复结果。
- 证据链至少 `Medium`，或动作是样本分类/提取验证时，才上重恢复流程。
- 题面强调表层对象但证物指向别的容器、流量、隐藏层或追加数据时，以原始证物为准；候选 flag 追溯到具体工件、偏移或记录。

## 快速路径
证据分类 → 时间线 → 关键对象 → 恢复/提取 → flag 验证。首轮判样本：磁盘镜像、内存镜像、PCAP、日志、文档、注册表、图片/音频隐写。

## 工具与检查项
- 工具：内存 `volatility3`；流量 `tshark`/Wireshark；磁盘 `sleuthkit`/Autopsy；恢复 `foremost`/`photorec`；元数据 `exiftool`；Office `oletools`；PDF `pdf-parser`/`peepdf`。
- 内存：进程、命令行、网络连接、文件扫描、`malfind`、剪贴板、浏览器痕迹。
- 流量：HTTP、DNS、FTP/SMB、ICMP、TLS、自定义协议。
- 磁盘：回收站、下载目录、浏览器缓存、Shell history、SSH、日志、ADS、journal、未分配空间。
- 文档/隐写：宏、修订、注释层、隐藏页、零宽字符、LSB、调色板、帧差、频谱。

## 收口
通用规则见 `_common.md`。提取链很长时，最终 flag 必须追溯到具体工件路径和命中位置；时间线和环境噪声不能替代原始证据落点。
