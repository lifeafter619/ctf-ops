# 平台 Linker（CTFd / GZCTF / Ret2Shell）

`linkers/ctf-linker.cjs` 是一个独立的 stdio MCP Server，实现 Linker 契约 v1：取题、下载附件、交旗。它不属于控制台进程，零依赖，一个进程连一个平台实例。路线与契约见 `docs/superpowers/plans/2026-11-22-mcp-first-extensibility.md`。

## 接法

上层 Agent Host（Claude Code、Codex、Cursor 等）同时连接两个 MCP Server：CTF OPS（`mcp-server.cjs`）和本 Linker。循环由 Host 跑：

1. `list_challenges(details=true)`：取题，附件落到本机暂存目录。
2. 把结果交给 CTF OPS 的 `import_challenges`：`platformId`、`title`、`desc`、`target`、`attachments` 原样传，`category` 映射成 `board`。
3. `wait_for_events` 出候选后调 `submit_flag`。
4. 只有 `correct` / `incorrect` 才回填 `judge_flag`。其余状态都不是判定。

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

```
node --test probe/linker-test.cjs
node --test probe/mcp-test.cjs
```

前者覆盖三个假平台、身份与附件隔离、提交原文、并发去重和状态映射；后者额外通过真实 Linker 与控制台 MCP 进程验证取题 → 附件导入 → 重复导入。平台 HTTP 服务和控制台数据均为隔离 Fixture，不代表真实赛事或 Agent Host 已完成验收。
