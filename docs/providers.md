# Provider v1 sessions and isolated Mock Provider

The feature branch provides a local stdio session contract (`providerContract: "1.0"`), a validating client, and a persistent **Mock Provider**. It does not yet route console dispatch to external Agents. `cli` describes the lifecycle being simulated; it is not evidence of support for any real Agent CLI. Desktop sharing and permission requests are unsupported.

## Run the isolated demo

Requires Node 24, matching the repository runtime; no npm install or credentials:

```powershell
node providers/demo.cjs
node --test probe/provider-test.cjs probe/linker-check-test.cjs
```

The demo creates its own temporary state, completes one literal echo turn, interrupts a second turn, reconnects to the same session, prints a JSON report and removes its own temporary directory. It does not start the console or read challenge workspaces.

For a persistent test server, explicitly set an absolute `PROVIDER_STATE_DIR` in the child process environment and launch `node providers/mock.cjs`. The server creates `provider.sqlite` there. The supplied session `workspace` is metadata only; the mock never opens it or executes input. Output is exactly `"[mock] " + text` after a 500 ms mock delay.

One process exclusively owns a state database. A second owner fails; no stale PID lock file needs removal. State contains titles, paths, output text, event history and request receipts in plaintext. Keep test data in a dedicated local directory; there is no history eviction, reset or migration tool in this increment.

## Transport and capabilities

MCP `2025-11-25`, newline-delimited UTF-8 JSON-RPC over local stdio only. Initialize, send `notifications/initialized`, discover `tools/list`, then call tools. Tool success is one JSON text block (a matching `structuredContent` object is also accepted by the client). Tool failure uses `isError: true` and one JSON text block containing `{"error":{"code":"SESSION_BUSY"}}`.

`get_capabilities` returns:

```json
{
  "providerContract": "1.0",
  "providerId": "persistent-provider-id",
  "implementation": "mock",
  "modes": ["cli"],
  "capabilities": {
    "resume": true,
    "interrupt": true,
    "permissions": false,
    "desktopShared": false
  }
}
```

The initial client requires these capabilities and all seven tools. It rejects incompatible versions, extra required arguments, missing tools, unsupported modes, permission flows, and desktop sharing. It does not negotiate remote transports or newer MCP versions. The reusable transport is `mcp-stdio-client.cjs`; Linker business checks remain separate.

## Tools and client API

`ProviderClient.connect(command, args, { env, timeoutMs })` starts the configured executable without a shell. Use an explicitly trusted executable and environment. Always `await client.close()` when finished. The client performs no automatic mutation retry.

| Tool | Client method | Arguments | Result |
|---|---|---|---|
| `get_capabilities` | `client.capabilities` after connect | none | Capability object |
| `start_session` | `start(args)` | `requestId`, `workspace`, `title`, `mode: "cli"` | New idle session receipt, no prompt sent |
| `attach_session` | `attach(sessionId)` | `sessionId` | Current snapshot; never creates |
| `resume_session` | `resume(sessionId)` | `sessionId` | Current snapshot; never creates or replays input |
| `send_input` | `input(args)` | `sessionId`, `requestId`, `text` | Running turn receipt |
| `interrupt_session` | `interrupt(args)` | `sessionId`, `requestId`, `turnId` | Interrupted turn receipt |
| `observe_session` | `observe(args)` | `sessionId`, optional `cursor`, `limit`, `waitMs` | Event page and current snapshot |

Every session snapshot contains `sessionId`, `mode`, `workspace`, `title`, `status`, `turnId`, `cursor`. Status is `idle`, `running`, or `interrupted`. `turnId` is null only before the first input; after termination it remains the latest turn ID. Attach and resume in this profile are read-only aliases. An interrupted session accepts a new input explicitly.

Mutation IDs are unique across the entire Provider database, including different sessions and tools. The transaction persists state, events and the receipt together. Identical retries, including after restart, return the **original** receipt without new effects. An old input receipt can therefore still say `running` after that turn completed; use attach/resume/observe for current state. Reusing an ID with changed arguments returns `REQUEST_CONFLICT`. Failed operations do not reserve IDs.

A distinct input while a turn runs returns `SESSION_BUSY`. Interrupt requires the current running `turnId`; an old or completed turn returns `TURN_MISMATCH`. Replaying a previously successful interrupt returns its original receipt and cannot interrupt a newer turn.

## Events, cursors and recovery

Observe returns `{ session, events, nextCursor, hasMore }`. Events have `sessionId`, contiguous per-session integer `seq` starting at 1, and `type`. The first event is `session.created`. Turn events carry `turnId` and are `turn.started`, `output` (with literal `text`), `turn.completed`, or `turn.interrupted` (with `reason`). Interruption reasons are `requested`, `provider_restart`, and `provider_shutdown`.

No cursor means read from the beginning. Cursors are opaque to callers and scoped to a Provider, session and sequence; internally this profile encodes that tuple as canonical base64url JSON. Malformed, future and foreign cursors return `INVALID_CURSOR`. Reads are replayable; save `nextCursor` after processing a page. A session snapshot's cursor can be ahead of `nextCursor` on a partial page. `hasMore` is true exactly when unread events remain in that snapshot.

`limit` defaults to 100. `waitMs` defaults to zero and is a maximum wait when no events are available; changes may wake it early. Reads never consume history. The client rejects identity mismatches, sequence gaps, inconsistent cursors and invalid page sizes.

After a crash, each persisted running turn becomes interrupted with `provider_restart`; its input is never automatically replayed. Graceful stdin EOF records `provider_shutdown`. Restart keeps Provider identity, sessions, receipts and old cursors. SQLite transactions roll back incomplete writes; disk or schema errors are reported as redacted `STORE_FAILURE`. Tests inject SQL failures and kill real child processes, but do not simulate physical power loss or disk corruption repair.

## Bounds and error codes

Lengths below are JavaScript string code units. Validate arguments before any mutation; unknown arguments are rejected.

| Field/resource | Bound |
|---|---|
| `requestId` | 1–128 ASCII characters matching `[A-Za-z0-9_.:-]+` |
| `title` | Nonblank, at most 200 |
| `workspace` | Absolute local path, at most 2,048; no NUL |
| Provider, session, turn IDs | Nonblank, at most 128 |
| `text` | 1–16,000; preserved exactly, including whitespace and Unicode |
| Cursor | At most 512 base64url characters |
| Observe | `limit` integer 1–100; `waitMs` integer 0–1,000; at most 64 pending waits |
| Persistent mock state | 100 sessions; 10,000 mutation receipts; 2,000 events per session |
| Framing | Mock request frame at most 128 KiB; response frame and queued output at most 8 MiB |

The mock rejects new work at capacity and retains history/receipts. Input acceptance reserves three event slots for start, output and completion, so terminal events fit. Interruption needs only one terminal slot. Receipt retries remain available at capacity. These are fixed test-provider limits, not configurable production sizing.

Known business errors: `INVALID_ARGUMENT`, `INVALID_CURSOR`, `SESSION_NOT_FOUND`, `SESSION_BUSY`, `TURN_MISMATCH`, `REQUEST_CONFLICT`, `LIMIT_REACHED`, `STORE_FAILURE`. `ProviderClient` exposes those as `error.code`. Invalid remote success data uses local `INVALID_RESPONSE`; other transport/protocol errors have redacted messages. Client-facing errors never include remote diagnostics or raw storage exceptions.

## Remaining integration work

Console dispatch/session mapping, actual Agent adapters, permission interaction and native desktop sharing still need implementation and separate acceptance. The tests exercise the mock and malformed peer fixtures; they are not a general third-party Provider certification runner. Community manifests, SDK comparison, remote transport, real runtime acceptance and publication remain on the [MCP roadmap](superpowers/plans/2026-11-22-mcp-first-extensibility.md).
