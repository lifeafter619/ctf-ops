# ZCode 与 Antigravity 桌面接入

控制台继续负责题目、附件、队列、状态、日志和人工验旗。每题绑定一个桌面执行器和一个原生会话；切换执行器会要求重新派发，不迁移旧桌面的对话。

## 启动与使用

要求 Node.js 24+，对应桌面已登录。默认启动方式保持 ZCode；新增启动方式：

```powershell
powershell -NoProfile -File start-console.ps1 -Desktop antigravity
# 或双击“启动Antigravity控制台.cmd”

# 同时使用两个桌面
powershell -NoProfile -File start-console.ps1 -Desktop both
```

启动器只打开尚未运行的桌面，不会强制结束进程。若桌面已经打开且没有调试端口，先保存工作并正常退出，再运行启动器。ZCode 使用 `127.0.0.1:9231`，Antigravity 使用 `127.0.0.1:9232`；调试端口不应开放给其他主机。Antigravity 安装路径为当前用户的 `%LOCALAPPDATA%\Programs\antigravity\Antigravity.exe`。

录入台或卡片的项目选择中选择“本机 Antigravity”，随后选择该桌面的模型并派发。模型清单从当前登录的桌面读取；“桌面默认模型”解析为其 `defaultOverrideModelConfig`，不是 ZCode 全局默认模型。无法解析默认模型时明确报错，可改选具体模型。展示模式不会替换 Antigravity 的实际模型选择。

Antigravity 权限跟随原生桌面，卡片显示“跟随桌面设置”，不映射 ZCode 的 `yolo/build/plan`。需要确认的工具操作应在桌面处理。Antigravity 当前仅支持本机题目录；现有 SSH 项目仍由 ZCode 承担。两个桌面各有独立并发池，各自采用控制台的 `maxConcurrent`，因此同时使用时总并发可能达到该设置的两倍。

API/MCP 中 `executor: "local"` 仍代表 ZCode，`executor: "antigravity"` 代表 Antigravity。后者的模型形状为：

```json
{"providerId":"antigravity","modelId":"default"}
```

## 插件方案的取舍

结论：现阶段采用“控制台调度 + 桌面适配器 + 可选 MCP 插件入口”。不把整个控制台重写成插件，也不把 MCP 工具接入当成原生会话控制的替代品。

| 方案 | 已核实能力 | 本项目的取舍 |
| --- | --- | --- |
| ZCode extension host | `ctx.sessions` 提供创建、续喂、打断、读取、行订阅；`ctx.models.list` 提供模型 | 适合今后替换 ZCode 的私有桥接。但每题目录需映射原生 project，官方文档限制每插件最多 8 个会话读取订阅、4 个等待，需先验证目录与并发，不在本次扩大迁移范围 |
| Antigravity 插件 / MCP Apps | 打包 MCP、skills、规则、hooks；MCP Apps 可创建新会话，或向视图所在会话发消息 | 公开接口未覆盖任意会话的续喂、停止、完整输出订阅与持久恢复，不能独立承担现有调度契约 |
| Antigravity 原生桥接 | 已登录页面内调用本机 Connect RPC，使用原生 cascade ID | 满足本次生命周期需求，但属于私有接口，按已实测版本提供支持 |

证据：本机 ZCode `4.0.0`、Antigravity `2.36.0` 安装包；官方文档读取日期 `2026-11-29`。安装包中的 Electron 版本 `44.9.1` 不代表 Antigravity 产品版本。公开能力判断置信度 `High`；对其他版本的兼容性未经验证。

- [Google Antigravity, 2026-11-29 访问, Build plugins](https://antigravity.google/docs/build-plugins/)
- [Google Antigravity, 2026-11-29 访问, MCP Apps / Additional host actions](https://antigravity.google/docs/mcp-apps/)
- [Google Antigravity, 2026-11-29 访问, MCP](https://antigravity.google/docs/mcp/)
- [ZAI, 2026-11-29 访问, Plugin development](https://github.com/zai-org/zcode-plugins/blob/main/docs/PLUGIN_DEVELOPMENT.md)
- [ZAI, 固定提交 b95ebaffeab641907b38652f45c1502bd762972d, Extension host §§17–18](https://github.com/zai-org/ZCode/blob/b95ebaffeab641907b38652f45c1502bd762972d/docs/plugins/extension-host.md)

产品接口说明以各自官方文档和安装包为一手证据；未获得另一独立厂商对这些私有行为的兼容性保证。

## 生成本机插件包

```powershell
node build-desktop-plugins.cjs
```

输出在 `output/desktop-plugins/`：ZCode 包为 `zcode/`，对应 `marketplace.json`；Antigravity 包为 `antigravity/`。两包直接复用当前仓库的 `mcp-server.cjs`，通过已有工具创建题目、派发、读取输出和人工判定。启动控制台后，可先调用 `get_status`、`list_models` 核对连接。

Antigravity 官方 CLI 提供以下本地校验、安装方式（本机没有可用 `agy`，本次未执行安装或官方 validator）：

```powershell
agy plugin validate --strict ./output/desktop-plugins/antigravity
agy plugin install ./output/desktop-plugins/antigravity
agy plugin list
```

ZCode 可按其插件管理界面的本地 marketplace 导入流程选择生成的目录。两种包都已通过真实 stdio `initialize` 和 `tools/list` 自检；这不等于桌面插件安装验收。

生成包引用 Node 和此 checkout 的绝对路径，不复制 token、题目或运行数据；移动目录后需重新生成。插件拥有控制台操作员对应的工具权限，包括修改、派发、停止和删除题目，适合控制会话使用，不宜让不可信题目内容取得控制权限。包并非可移植发布制品。

## 恢复与输出行为

- 创建前保存预分配的 `ag:<UUID>`；确认丢失时核对同一空会话后复用，不自动新建另一会话。原生返回的工作目录必须与题目录匹配。
- 发送前保存输入标识；确认丢失时保留原会话和输入，不自动重发。后续通过匹配的原生输入回执或确认停止解除等待。
- 输出来自公开回复字段，排除 thinking、内部签名等内容。活跃会话约每秒轮询，闲置约每 10 秒轮询，最多 4 路读取；不是原生逐 token 推送，延迟包含 RPC 耗时。
- 保存步骤索引和文本指纹，重连后补读；可变步骤被重写时追加“回复已更新”标记。先写日志再保存对应游标，写盘失败时延后推进。进程崩溃发生在日志写入与游标保存之间仍可能重放少量末尾内容，不宣称 exactly-once。
- 停止调用原生取消并等待整个会话空闲，再补齐末页公开输出。未确认空闲则返回失败，不假报停止。
- 历史接口最多读取最近 2000 个原生步骤，返回最后 200 条公开消息。完整工具详情仍在原生桌面查看。

## 验证与范围

原生烟测 `probe/antigravity-native-check.cjs` 是手动测试，会创建一个独立会话并调用真实模型，默认不包含在离线测试中：

```powershell
node probe/antigravity-native-check.cjs
node probe/antigravity-native-check.cjs default
```

测试目录位于 `output/audit/ag-native-<时间>/`。测试读取随机内容文件来验证工作目录、同一 ID 续喂、显式/默认模型、断开桥接后新连接恢复、无旧输出重放、恢复后续喂，以及停止后的空闲状态；原生会话和测试工件保留供复核。

`2026-11-29` 在 Antigravity `2.36.0` 已通过上述流程：显式 `gemini-3.8-flash-low` 两轮，以及从原生配置解析的默认模型一轮。显式模型测试的工作目录读取回合约 `7.32s`、续喂 `4.18s`、恢复后续喂 `3.91s`；默认模型对应约 `9.93s`、`4.99s`、`4.97s`。这些是单机功能验收时间，包含模型、网络与轮询，不是性能对照实验。报告见忽略目录下的 `antigravity-native-final.log` 和 `antigravity-native-default.log`。

最终离线回归 `658` 项、浏览器 `620` 项断言、Python bridge `30` 项均通过；内存、负载和流式输出检查也通过。记录见 `output/audit/antigravity-*.log`。实机定位并回归的额外条件包括创建时必填 `source`、进入会话后的页面地址识别、默认模型显式解析、`DONE` 状态错误步骤判定和原生工作目录核对。

本次未操作已有题目录或运行数据；没有实测长时间 CTF、多层子 Agent 的取消、SSH 服务器，也没有安装桌面插件。Antigravity 未来更新可能改变私有协议；出现未知状态、目录不匹配或原生方法错误时停止操作并报告，升级后应重跑原生烟测。
