# 平台 Linker（CTFd / GZCTF / Ret2Shell）

`linkers/ctf-linker.cjs` 是一个独立的 stdio MCP Server，实现 Linker 契约 v1：取题、下载附件、交旗。它不属于控制台进程，零依赖，一个进程连一个平台实例。路线与契约见 `docs/superpowers/plans/2026-11-22-mcp-first-extensibility.md`。

## 接法

上层 Agent Host（Claude Code、Codex、Cursor 等）同时连接两个 MCP Server：CTF OPS（`mcp-server.cjs`）和本 Linker。循环由 Host 跑：

1. `get_capabilities` 检查配置；`list_challenges_page(details=true)` 按页取题，附件落到本机暂存目录。
2. 把每页 `challenges` 交给 CTF OPS 的 `import_challenges`：`platformId`、`title`、`desc`、`target`、`attachments`、`preparation`、`attachmentLinks` 原样传，`category` 映射成 `board`。处理完当前页再读取下一页。
3. 在控制台确认材料、靶机与执行位置，审批附件分析或完整解题。网盘附件人工补齐；动态靶机由操作员创建后同步。见 [采集与审批流程](linker-preparation.md)。
4. `wait_for_events` 出候选后，按操作员授权且 `submitFlag:true` 时调 `submit_flag`。
5. 只有 `correct` / `incorrect` 才回填 `judge_flag`。其余状态都不是判定。

Host 的 MCP 配置示例：

```json
{
  "mcpServers": {
    "ctf-ops": { "command": "node", "args": ["C:/path/to/mcp-server.cjs"] },
    "ctf-linker": {
      "command": "node", "args": ["C:/path/to/linkers/ctf-linker.cjs"],
      "env": { "LINKER_PLATFORM": "gzctf", "LINKER_URL": "https://ctf.example.com", "LINKER_GAME": "3", "LINKER_USER": "alice", "LINKER_PASSWORD": "..." }
    }
  }
}
```

凭据只走环境变量，不出现在工具参数或返回里。

| 平台 | `LINKER_PLATFORM` | 必填 | 认证 |
|---|---|---|---|
| CTFd | `ctfd` | `LINKER_URL`、`LINKER_TOKEN` | 个人设置页生成的 Access Token |
| GZCTF | `gzctf` | `LINKER_URL`、`LINKER_GAME` | `LINKER_USER` + `LINKER_PASSWORD`；开了验证码时改用 `LINKER_COOKIE` |
| Ret2Shell | `ret2shell` | `LINKER_URL`、`LINKER_GAME` | `LINKER_USER` + `LINKER_PASSWORD`（Basic），或 `LINKER_TOKEN`（Bearer） |

`LINKER_STAGING` 改附件暂存目录，默认 `<系统临时目录>/ctf-linker`。

提交回执默认保存在 `data/linker-state/submissions.sqlite`，可用 `LINKER_STATE_DIR` 指向持久目录。相同平台、地址、比赛与凭据指纹下，相同题目和原始候选字节跨进程去重；不保存 flag 原文、凭据或平台回显消息。更换凭据会建立新的范围，不能推断仍是同一账号。不要在比赛中删除账本，也不要把多个工作副本配置到不同账本后期待互相去重。

`list_submission_receipts({limit,offset})` 读取分页记录（每页最多 100）。`pending` 用保存的 `submissionId` 查询；`unknown` 表示平台可能已接收，必须人工核对，不能自动重交。已取得提交 ID 后，即使查询报错也不能再次提交；明确的拒绝可重试，限流等待按平台返回时间。账本最多 20,000 条，满后拒绝新候选，保留旧记录。迁移或备份时先停止 Linker，复制整个状态目录（包括仍存在的 WAL 文件）。

`list_challenges`、`list_challenges_page` 和 `get_challenge` 可传 `downloadAttachments:false` 只收集信息和链接；省略时保持原来的自动下载行为。普通附件默认最大 4 GiB，`LINKER_MAX_ATTACHMENT_MB` 可设为 1–4096 MiB；超限会报告附件错误并删除未完成文件。网盘不自动下载。已下载并上传的附件仍需操作员确认齐全，采集结果不等于派发授权。

## 分页导入

`list_challenges_page` 返回 `{ challenges, total, nextCursor }`。`total` 是筛选后的题数；`nextCursor` 为 `null` 时结束。旧 `list_challenges` 仍返回全量数组，已有调用不必改返回值解析。

| 参数 | 行为 |
|---|---|
| `limit` | 每页 1–100 题，默认 20；下一页可以调整 |
| `cursor` | 首页省略；后续原样传上一页的 `nextCursor`，结束后不再调用 |
| `category` | 分类完整名称，忽略大小写及首尾空白；省略表示全部分类 |
| `unsolvedOnly` | 布尔值，默认 `false`；先检查 `capabilities.unsolvedFilter`。Ret2Shell 列表无解题状态，两个列表工具均拒绝 `true` |
| `details` | 布尔值，默认 `false`；`true` 才取当前页详情与附件，详情并发最多 4 |

例如，调用 Linker 的 `list_challenges_page`，参数为 `{"category":"Web","unsolvedOnly":true,"details":true,"limit":10}`。导入该页后，把返回的 `nextCursor` 作为 `cursor` 传入下一次调用，同时保留相同的 `category` 与 `unsolvedOnly`。`limit`、`details` 可以改变。

单题详情失败会在该条返回 `error`，附件失败返回 `attachmentErrors`，其他题继续返回。Host 应先处理这些失败，再导入完整条目；可用 `get_challenge` 重取失败题。检查 `import_challenges` 的逐题结果后再保存游标，失败项保留重试清单；同一 `platformId` 重导只返回已有卡片，不会补齐先前缺失的字段或附件，已有卡片须用 `update_challenge` / `add_attachments` 修复。

游标可跨 Linker 重启恢复。每次调用都会重新读取摘要列表；平台来源、筛选参数、所选题目 ID 集合或顺序变化会拒绝旧游标。收到过期错误时从首页重取，并依靠 `platformId` 幂等导入；使用 `unsolvedOnly=true` 时，题目被解出也可能使游标过期。游标只校验所选题目身份与顺序，不冻结题目内容。

这是工具层分页：筛选、切页后才取详情和下载附件，但各平台适配器每页仍读取摘要全集，尚未实现上游原生分页。`capabilities.paginatedChallenges=true` 表示支持这个工具。

## 题目身份与升级

`platformId` 包含平台、主机及端口、部署子路径、比赛范围和题目 ID。同一主机下的 `/spring` 与 `/autumn` 是不同实例；结尾 `/` 不影响身份。为兼容已导入题目，同主机及端口的 HTTP/HTTPS 地址视为同一实例。

根路径部署、比赛和题目 ID 都不含冒号时，沿用原来的 `平台:主机[:比赛]:题目` ID（超过 200 字符时沿用旧摘要），包括中文和其他特殊字符。子路径部署或比赛/题目 ID 含冒号时，使用完整身份的 SHA-256 摘要。附件也按完整身份摘要分目录，避免不同来源或特殊字符 ID 清洗后重名覆盖。

**从早期分支版本升级**：已导入的子路径赛事，或比赛/题目 ID 含冒号的记录，会得到新的 `platformId`。先核对来源，调用 CTF OPS 的 `update_challenge`，把对应题卡的 `platformId` 更新为新 `list_challenges` 返回的值，再重导；否则可能多建题卡。原题目现场和旧暂存文件不会自动迁移或删除，新目录首次取附件会重新下载。

## 提交状态

| status | 含义 | 处理 |
|---|---|---|
| `correct` / `incorrect` | 平台对这个候选的明确判定 | 回填 `judge_flag` |
| `already_solved` | 队伍此前已解出，不证明这个候选正确 | 对账，不回填 |
| `rate_limited` | 被限流，平台提供时带 `retryAfter` 秒数 | 确认平台未接受请求后按提示重试 |
| `pending` | 已接收未判完，带 `submissionId` | `get_submission` 查询，不重交 |
| `unknown` | 超时、断线或 5xx，平台可能已收到 | 不判定、不重交 |
| `error` | 认证、权限、题目错误，或 CTFd 的 `partial` / `paused` | 看 `message` |

flag 必须是非空字符串，按原文提交，保留首尾空白；不同原文分别计为不同候选。

同一进程内，同一题和同一候选的并发提交会合并；已判定、待定、结果不明和已解出状态会复用缓存（`cached: true`），不再次提交。`get_submission` 的明确结果会更新缓存。缓存只保存在内存，**Linker 重启后不会保留**：Host 必须保存候选原文、题目身份、提交状态及 `submissionId`，恢复后先查询或对账，不能因缓存消失而重交未知结果的候选。

## 边界

- 附件返回本机路径：Linker 与 CTF OPS 的 MCP 进程须在同一台机器上。
- 动态靶机不会自动开启。`dynamic: true` 的题需先在平台上开靶机，再用 `get_challenge` 取 `target`。
- GZCTF 开启接口加密时，登录密码与 flag 按其前端同样的方式加密（X25519 + AES-256-GCM），无需额外配置。
- Ret2Shell 限制每个账号 5 分钟内约 10 次提交，超过冻结 5 分钟。
- CTFd 只支持令牌认证；普通参赛者令牌能否取题和交旗取决于该赛事的可见性设置。
- 三个平台的路由和字段取自各自源码，由 `probe/linker-test.cjs` 的假平台覆盖。**尚未对真实实例跑过。**

## 测试

### 第三方 Linker 兼容性检查

在仓库根目录运行，`--` 后给出已审查的 Linker 可执行文件和参数，凭据仍通过该进程的环境变量传入：

```powershell
node linkers/check.cjs -- node linkers/ctf-linker.cjs
node linkers/check.cjs --details --timeout-ms 60000 -- node linkers/ctf-linker.cjs
```

默认仅检查能力、工具参数、全量摘要、完整分页和重复读取身份；`--details` 额外取第一道题的详情、下载其附件并检查本机文件可读。检查器从不调用 `submit_flag` / `get_submission`，也不启动控制台或模型。零依赖，使用本机 stdio；开发者可在终端或 CI 中直接运行。

输出是 JSON：`ok`、`profile`、`protocolVersion`、题数、页数、`checks` 与 `unchecked`。通过退出码为 `0`，不兼容、平台错误或列表变化为 `1`，命令用法错误为 `2`。失败只报告检查阶段/字段，不复制服务端错误正文、stderr 或附件路径。例如：

```json
{"ok":false,"profile":"linker-v1-read","error":"page.count: expected all challenges before final null cursor"}
```

以上为错误字段节选；完整报告还包含已完成检查和未验证项。未配置时先失败；空比赛不会被当成已验证详情或逐题身份。平台解锁/隐藏题目或改顺序时，选择稳定时间重跑，不能把不完整分页当成成功。

资源上限：单帧及待写队列各 8 MiB、10,000 道题、100 页题目、100 页工具清单、1,000 个工具；达到上限且仍有数据时失败。每次请求默认超时 30 秒，`--timeout-ms` 可设 100–600,000 毫秒。结束时先关闭 stdin，必要时终止直接子进程；检查器不接管插件自行启动的后代进程。Windows 下应传 `.exe` 或 `node script.cjs`，不经过 shell 启动 `.cmd` 包装器。

业务字段与输入输出规则见 [v1 契约](linker-contract-v1.md)，可复制样例见 `linkers/fixtures/v1.json`。当前为 **读取兼容性检查**：提交状态只在离线样例和三个假平台回归中验证；真实判题语义、所有筛选组合、全部附件、跨重启身份、动态靶机和 Agent Host 协作列在未验证项中。检查器不保证任意扩展字段没有秘密，也不是插件安全沙箱；被指定的程序以当前用户权限运行。

### 离线回归

```
node --test probe/linker-check-test.cjs
node --test probe/linker-test.cjs
node --test probe/mcp-test.cjs
```

检查器回归覆盖成功/失败报告、工具清单分页、契约与身份错误、坏帧/尾部残帧、超时/退出、附件检查和错误正文隐藏。`linker-test.cjs` 覆盖三个假平台、分页筛选、当前页附件、游标恢复与过期、身份隔离、提交原文、并发去重和状态映射，并运行新检查器核验实际 Linker 进程。`mcp-test.cjs` 通过真实 Linker 与控制台 MCP 进程验证逐页取题 → 附件导入 → 重复导入，以及批量附件清洗、截断后重名时不丢文件。平台 HTTP 服务和控制台数据均为隔离 Fixture，不代表真实赛事或 Agent Host 已完成验收。
