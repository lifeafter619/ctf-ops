# 开发与验证

运行控制台无需 npm 依赖。完整离线测试另需 Python 3 和 Git for Windows；浏览器回归另需 Playwright。

浏览器测试可使用已有安装：

```powershell
$env:PLAYWRIGHT_MODULE = 'C:\Tools\playwright\node_modules\playwright'
node probe/ui-check-run.cjs
```

## 回归验证（probe）

安全的本地回归检查（零 npm 依赖，不调用真实模型，不修改桌面端数据）：

```powershell
node --check console.js; Get-ChildItem server/*.js, web/*.js | ForEach-Object { node --check $_.FullName }
node probe/run-tests.cjs
python -I -B probe/zcode-bridge-check.py
node probe/ui-check-run.cjs
node --expose-gc probe/memory-check.cjs
node probe/performance-check.cjs
node probe/ui-performance-check.cjs
node probe/load-check.cjs
node probe/stream-load-check.cjs
node --expose-gc probe/preparation-performance.cjs
node probe/browser-linker-ui.cjs
```

- `run-tests.cjs`：并行跑全部离线测试。主回归 `regression-test.cjs` 按 `CTF_TEST_SHARD` 拆成多份各占一个进程，其余测试文件各一个进程；总并发最多为可用核数减一（至少一个），避免小型 Windows 运行器过载；单个进程超过 3 分钟按失败处理。仍可用 `node --test probe/<文件>` 单独跑某个文件。
- `regression-test.cjs`：REST、调度并发、RPC 断开、状态与日志重试、流式候选/确认协议、模板升级、附件身份与路径边界、自定义字段合并、SQLite 写入范围。
- `regex-check.cjs`：由主回归调用，也可单独执行；在有父进程超时的隔离进程中验证恶意正则中断、跨会话停用、告警与配置恢复。浏览器驱动另运行 `ui-regex-check.cjs` 检查后台高亮、页面响应和过期结果。
- `brain-check.cjs`：模块引用、验旗工具契约、native 环境巡检。
- `remote-cli-test.cjs`：用隔离 SSH 替身验证诊断脚本的引擎选择，不连接远端或调用模型。
- `linux-hosts-test.cjs`：SSH 别名与 Include 导入、主机输入校验、分配优先级、提示词和测活边界；`ui-linux-check.cjs` 覆盖选择、导入、自动保存及过期检测结果。
- `fresh-install-test.cjs`：在临时中文/空格路径和独立用户目录启动真实服务，验证首次配置、页面和提示词；桌面用替身隔离，不调用真实模型。
- `mcp-test.cjs`：经 stdio 驱动真实 MCP 服务进程，对接隔离控制台：握手、工具清单、推题与附件、模型/推理等级校验、派发、打断、输出分块轮询、判定 flag、比赛全貌、改题/归档/删除/附件、板块/模板/配置与 flag 自检、平台题目幂等同步（platformId、链接附件）与事件等待，以及错误回传。主回归另覆盖「设置 → 接入」的导入接口：用 PATH 替身和假的协议处理器调用，不改动本机真实配置。
- `memory-check.cjs`：隔离进程 + 显式 GC，检查环形缓冲、flag 窗口、日志截断/重试及 RPC 剩余行的保留内存。
- `preparation-test.cjs` / `browser-linker-test.cjs`：已纳入离线总回归，覆盖阶段审批、来源同步保护、同源配对、附件变更与撤销、排队续解及磁盘故障回滚。
- `preparation-performance.cjs`：64 MiB 文件首次/重复校验、峰值文件缓冲、2,000 次就绪与审批摘要计算；临时目录隔离，不读用户附件。
- `browser-linker-ui.cjs`：实际加载 MV3 扩展，使用本地平台夹具验证采集、批量预填、下载上传、阶段续解、页面操作及人工点击确认；无真实平台登录或模型调用。测试扩展副本预授予夹具站点权限，不覆盖浏览器原生授权对话框。
- `performance-check.cjs`：真实控制台/桥接代码配合合成原生服务，对比 `da99a78` 与工作区的 1/4/16 并发续喂；不调用真实模型。
- `ui-performance-check.cjs`：隔离浏览器对比 80/500/1,000 卡片的状态事件、文本增量和状态刷新；不读取题目现场。
- `load-check.cjs`：5,000 卡片调度、512 静默会话、64 路共 64,000 次日志增量、磁盘故障恢复及 16 个并发 HTTP 读者。可传入旧版本源码目录或 Git 版本比较。
- `stream-load-check.cjs`：多路流式输出的两处开销。桥接部分用真实 `DesktopClient` 经真实调试连接对接一个替身渲染页，核对每个会话收到的文本与发出的完全一致、顺序与回合边界不变、增量确实被合并；页面部分用真实页面对接隔离服务，40 张卡片 12 路在流、CPU 降速 4 倍，核对每条增量到达页面、收起的预览不逐帧重排。约 20 秒，不需要桌面和模型。
- 浏览器回归：`node probe/ui-check-run.cjs`（零依赖驱动自起服务，各专项各开一页并行跑、约 20 秒，单项超过 2 分钟按失败处理；包括 `ui-check.js`、`ui-audit`、项目/维护/派发/接入(MCP)/设置(下拉、flag 标签与自动保存)/正则/工作区/提醒/输出/布局/归档/比赛专项，覆盖 320–1920px 布局/主题/竞态/令牌/终端内存上限，截图写 `output/playwright/`；`--mcp-only` 等参数可只跑单个专项）。

需要真实桌面或 app-server 的协议诊断（不属于自动回归）：

| 脚本 | 用途 |
|---|---|
| `native-session-check.cjs` | 独立目录中调用一次真实 Start Plan 回合，核验工具结果、输入回执、新连接恢复及准备/确认/首字耗时；使用独立订阅，可与控制台并存 |
| `capture-sub2.cjs` | 带 deliveryKind 的事件订阅与文本增量捕获 |
| `brain-load-test.cjs` | 验证会话自动加载根规则，调用一次真实模型回合 |
| `model-probe.cjs` | 捕获运行时模型及推理等级清单 |
| `resume-desktop-surface.cjs` | 用指定 sessionId 检查桌面方式恢复会话 |
| `stop-idle-probe.cjs` | 检查空闲会话停止接口的响应 |

## 实测协议要点（细节见 docs/zcode-integration.md）

- 文本增量必须先 `session/subscribe {sessionId, deliveryKind:"desktop-continuous"}`，随后 `session/event` 通知携带 `model.streaming {kind:"text_delta", delta}`；不订阅收不到任何文本。
- 回合边界三信号（任一即可，需去重）：`turn.completed` / `operation-event kind=turn-completed` / `state.updated reason=prompt_completed`。
- `FLAG:` 按完整行识别；最后一行没有换行时在回合结束时补齐检测。控制台记录 Agent 的验旗声明供人工判定，不独立核验。
- 文本 SSE 带 `sessionId`、`streamId`、`offset`，配对用于断线恢复；偏移按 JavaScript 字符串长度计数。
- 首次输出时间取决于模型、网络、上下文及排队，需分别测准备、发送确认和首字耗时，不能用固定延迟判断正常。
- 反向请求自动应答：`session/requestRuntimePreferences` 回 `{nativeSearchEnhancementsEnabled:false}`，其余回 `{}`。
- ⚠ SQLite 的 `LIKE 'sess_%'` 中 `_` 是通配符，前缀过滤必须用 `substr(task_id,1,5)='sess_'`（2026-10-29 事故教训）。
