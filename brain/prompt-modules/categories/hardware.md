# Hardware 详细模块

深入 Hardware 时读取。先遵守 `brain/prompt-modules/root/00-decision-quick.md`；复杂时读 `brain/prompt-modules/root/00-decision-and-logic.md`。

## 决策原则
- 题面故事、设备名、文件名、接口标签只是弱线索；高权重证据是固件结构、波形参数、抓包内容、日志、协议字段和可复核提取结果。
- 证据链至少 `Medium`，或动作是对象识别/文件系统/波形指纹检查时，才投入重协议还原、仿真或真机交互。
- 题面强推接口/芯片但离线工件指向别处时，以原始工件为准；候选 flag 要回到固件路径、偏移、波形片段、包号或日志行复核。

## 快速路径
对象识别 → 接口判断 → 固件/波形/日志离线还原 → 协议解析 → flag 提取。

## 工具与检查项
- 工具：`binwalk`、`ghidra`、`tcpflow`、`yara`、`volatility3`、设备侧动态时 `frida`。
- 固件：`file`/`binwalk -e`/entropy，squashfs/jffs2/ubifs/cramfs，配置、密钥、口令、启动脚本、CGI/Lua、调试口。
- 总线/接口：UART 波特率/帧格式，SPI/I2C 时钟/片选/地址，JTAG/SWD，USB HID/bulk，RF/SDR 调制/频率/采样。

## 推进
优先级：离线可提取内容 → 配置/脚本/日志 → 协议帧/波形还原 → 仿真/真机交互。每步说明确认的是文件系统、密钥/口令、帧格式、编码参数、设备状态还是 flag。多解释时优先用校验和、长度字段、重复帧或第二样本交叉验证；真机/仿真无新增就回退离线工件。

## 收口
通用规则见 `_common.md`。优先离线固件/日志/抓包还原，协议结论尽量用第二样本或交叉字段确认。
