# Forensics 技术记忆

> 格式：触发条件 → 技术手法 → 验证闭环。AI 自主做题时按触发条件匹配。

## GameStream / Moonlight 流量重组
- **触发**：流量中出现 `TCP 47984/48010 + UDP 47998/47999/48000` 端口组合
- **手法**：识别为 Moonlight / NVIDIA GameStream；视频主通道在 `UDP 47998`，重组时先去 RTP 16B、再去 NV_VIDEO_PACKET 16B，帧首包额外去 8B frame header；先做协议识别再决定重组规则
- **闭环**：重组出可播放 H.264 视频；文字内容用抽帧 + OCR 提取，但 UUID/hex 串最后做人工复核（OCR 易错 1~2 位）
