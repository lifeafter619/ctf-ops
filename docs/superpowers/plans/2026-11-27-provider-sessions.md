# Provider session lifecycle implementation plan

**Goal:** Execute a complete, durable Provider session lifecycle over MCP using an explicitly identified Mock Provider, and provide a validated client that future console integration can use.

**Authorization:** The operator requested continued autonomous development. Work in `feat/agent-plugins-and-ctf-linkers`; no real models, native desktop state, platform accounts or historical challenge directories. Existing authorization covers design choices, local commits and necessary common-bug backports.

**Design choice:** Implement the roadmap's Provider contract + Mock Provider first. Direct console dispatch would otherwise combine protocol uncertainty with existing zcode session ownership, scheduling and persistence. A vendor-specific adapter would also need real credentials/runtime acceptance. This increment delivers a runnable lifecycle and durable retry/reconnect semantics; it does not claim a real Agent integration.

**Architecture:** Reuse the tested stdio transport by moving it from `linkers/stdio-client.cjs` to `mcp-stdio-client.cjs`. Keep Linker validation separate. Add `providers/client.cjs` for capability/tool validation and typed session/event checks, `providers/mock.cjs` for the standalone MCP server, and `providers/mock-store.cjs` for transactional state. SQLite is already used in this repository and requires no added dependency. State lives only in an explicitly configured absolute `PROVIDER_STATE_DIR`.

## Business behavior

- `get_capabilities` exposes contract `1.0`, stable `providerId`, `implementation:"mock"`, modes `["cli"]`, and resume/interrupt support. Permissions and desktop sharing are explicitly false; the initial client rejects providers needing those unsupported flows.
- Tools: `start_session`, `attach_session`, `resume_session`, `observe_session`, `send_input`, `interrupt_session`; discovery schemas define required inputs. All lifecycle calls return a session snapshot (`sessionId`, `mode`, `workspace`, `title`, `status`, nullable `turnId`, opaque `cursor`). Resume and attach never create sessions.
- Start creates an idle session without sending a prompt. `send_input` creates one running turn, persists acceptance, then a timer produces literal mock output and completes. Text is data; it is never executed. A second distinct input while running returns `SESSION_BUSY`, deterministically. Interrupt names the expected `turnId`, preventing a delayed cancellation from stopping a newer turn.
- Mutating tools require a client-supplied `requestId`. A durable transaction atomically writes the request receipt, session change and events. Retrying identical arguments returns the original receipt without repeating effects, including after restart. Reusing the ID with different arguments returns `REQUEST_CONFLICT`. Receipts are acknowledgements, not current state; callers resume/observe for current state. Failed operations do not reserve IDs.
- Events have monotonically increasing per-session integer sequence and types `session.created`, `turn.started`, `output`, `turn.completed`, `turn.interrupted`. Every turn event carries `turnId`. `observe_session` returns bounded events, a next cursor and `hasMore`; cursors bind provider identity, session identity and sequence. Future/foreign/malformed cursors fail. Event reads are replayable and do not consume events.
- On startup, previously running mock turns become interrupted, with a durable recovery event; never automatically replay input. Clean EOF also interrupts active turns. Old cursors remain valid because the journal is retained.
- Keep one owner for each mock state database using SQLite exclusive locking; a second process must fail without altering the first. SQLite transactions handle partial writes. File/schema failures fail closed without raw paths or prompt data in protocol errors.
- Bound the mock: 100 sessions, 10,000 accepted mutation receipts, 2,000 events per session, 16,000 code units per input. Reserve space for terminal events before accepting input; reaching a limit fails instead of deleting history/receipts. Observe limit 1–100 and wait 0–1,000 ms, at most 64 concurrent waiters. No unbounded response frame or pending write queue.
- Validate before transactions: request IDs match `[A-Za-z0-9_.:-]{1,128}`; titles are nonblank and at most 200 code units; workspace paths are absolute and at most 2,048 code units; provider/session/turn IDs are nonblank and at most 128 code units; cursors are at most 512 ASCII characters. Reject unknown arguments. Preserve input text exactly. These bounds keep mutation receipts below the 8 MiB transport frame cap.
- The common transport remains MCP `2025-11-25` only. Tool errors remain redacted in the Linker report; preserve an error's tool result internally so the Provider client can extract only known error codes. No automatic retry of mutations.

## Files, tests, execution

- [x] Review this design and write the executable contract documentation in `docs/providers.md`.
- [x] Add failing isolated tests in `probe/provider-test.cjs`: lifecycle, literal Unicode output, replay, lost acknowledgement, concurrent input, stale interrupt, cursor isolation, crash/restart and durable IDs, exclusive ownership and storage limits.
- [x] Move the stdio client and update Linker caller/tests. Add Provider contract/client and a persistent mock store/server. Reuse repository stdio/test patterns; do not add an SDK or a general schema framework.
- [x] Add an isolated `providers/demo.cjs` command that creates its own temporary state, drives two turns with interrupt/resume and exits with a concise JSON report. It never connects to real models. Clean only its own temporary directory.
- [x] Add negative client fixtures: incompatible capabilities, missing tools, malformed session IDs/state, event gaps and mismatched event/cursor boundaries must be rejected.
- [x] Wire `probe/run-tests.cjs`, README and roadmap. Run focused tests and full regression, syntax/diff checks, independent review, fix findings and commit on the feature branch.

## Verification

Run `node --test probe/provider-test.cjs probe/linker-check-test.cjs`, `node providers/demo.cjs`, `node probe/run-tests.cjs`, syntax checks and `git diff --check`. All process/storage testing uses temporary fixture directories. Final report must explicitly state that Provider dispatch is not yet connected to the console and real CLI/desktop/permission acceptance remains incomplete.

## Results (2026-11-27)

- Implemented and independently reviewed: 47 Provider cases plus the existing 48 Linker checker cases. Review findings about metadata bounds, turn transitions, terminal snapshots and the sequence-2 page boundary have regression coverage.
- Existing database identity/table loss and unsupported schema versions now fail closed without rewriting the database. SQL-trigger fault tests confirm atomic rollback of state, events and receipts.
- Final `node probe/run-tests.cjs`: **742 tests passed, 20 processes**. Changed JavaScript passed syntax checks; `git diff --check` and the isolated demo passed.
- The first full run had two failures in existing HTTP fixture tests (MCP import and Linker attachment staging). Both passed focused reruns and three subsequent full runs. Added diagnostic assertions; the original intermittent cause was not reproduced or claimed fixed.
- No new production fix applies independently to `main`: this increment is Provider/Linker feature code. The prior attachment fix remains backported as `fb2a6b2`.
- Real Agent CLI/desktop/permissions, console Provider dispatch, third-party certification, physical power loss and remote publication remain outside this increment.
