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

## 提交状态

| status | 含义 | 处理 |
|---|---|---|
| `correct` / `incorrect` | 平台对这个候选的明确判定 | 回填 `judge_flag` |
| `already_solved` | 队伍此前已解出，不证明这个候选正确 | 对账，不回填 |
| `rate_limited` | 被限流，带 `retryAfter` 秒数 | 到时再试 |
| `pending` | 已接收未判完，带 `submissionId` | `get_submission` 查询，不重交 |
| `unknown` | 超时、断线或 5xx，平台可能已收到 | 不判定、不重交 |
| `error` | 认证、权限、题目错误，或 CTFd 的 `partial` / `paused` | 看 `message` |

同一候选已有明确判定时返回上次结果（`cached: true`），不再消耗提交次数。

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
```
