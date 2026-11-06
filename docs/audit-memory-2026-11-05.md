# Console memory and efficiency audit — 2026-11-05

**Goal:** Reproduce and repair resource leaks, unnecessary work and related lifecycle bugs without new dependencies or changes to persisted data.

**Scope:** `console.js`, `console.html`, their existing regression probes and README. Work uses temporary task fixtures and intercepted browser APIs; production tasks, credentials and desktop indexes are excluded.

**Design:** Keep the zero-dependency server and native page. Reuse existing session lifecycle, periodic log flush, SSE and terminal renderer. Preserve durable logs, stream offsets, active-turn guards, incremental line continuation and the existing 4000-line display limit. Fix each confirmed root cause with a regression that fails before the implementation changes.

## Tasks

- [x] Reproduce V8 backing-string retention in the ring buffer and flag window using a dedicated `--expose-gc` process. Copy only bounded retained text, preserve UTF-16 code units and verify retained candidate values and deduplication too.
- [x] Reproduce terminal-session retention after a failed log write and subsequent periodic retry. Repair cleanup after successful flushes without removing a tracker needed for a pending redispatch rollback or losing unsaved logs.
- [x] Exercise SSE with no subscribers and with response-owned buffers, including heartbeats. Skip serialization when no clients exist and enforce the existing buffer bound for both the response and socket.
- [x] Exercise child-process disconnect and restart with an empty challenge list. Broadcast state refreshes at actual connectivity transitions so a connected browser can observe recovery without manual refresh. Resume the queue from the existing spawn callback, removing per-death polling timers.
- [x] Exercise immediate child startup failure while queued work is being initialized. Keep the task queued through repeated failures, prevent duplicate slot reservation, and preserve FIFO order across concurrent recovery attempts.
- [x] Count terminal line creation for a large newline batch, and render more than 4000 short markers. Avoid creating text rows that will immediately be discarded and apply the existing DOM bound to marker rows too. Verify partial-line continuation and caret preservation.
- [x] Cover additional backing-string retention in capped failed logs, partial-write remainders, trailing-surrogate detection and RPC remainders. Use real code with isolated filesystem/process stubs and verify UTF-8 retry offsets.
- [x] Run focused regressions, then `node --test probe/regression-test.cjs probe/brain-check.cjs`, `node probe/ui-check-run.cjs`, syntax checks and `git diff --check`. Record measurable changes and limitations here and summarize them in README.

## Confirmed findings and repairs

All findings below were reproduced before their corresponding fixes (`Verified`).

| Path | Trigger and prior behavior | Repair |
| --- | --- | --- |
| Server ring buffer, flag window and retained matches | Small string slices or retained regex matches kept large input strings alive. V8's legacy last-match state could retain the input even after copying matches. | Copy retained UTF-16 text; detach large flag windows and clear the legacy match input after large-window trimming. Ordinary small deltas keep the existing fast path. |
| Browser terminal cache | Trimming a large item kept its original backing string alive. | Detach the bounded tail through JSON serialization, preserving lone surrogates. |
| Log retry cleanup | Periodic flush passed an explicit session ID, bypassing the terminal tracker's release marker after a successful retry. | Mark the tracker releasable whenever the flushed ID is the challenge's current session. |
| Failed logs and partial writes | Capped logs and partially written remainders kept consumed input alive; the trailing-surrogate regex also retained large thought-only logs. | Copy retained tails/remainders and check the final UTF-16 code unit without regex. |
| RPC stdout | A small incomplete line retained a much larger already-consumed batch. | Detach the remainder once after consuming complete lines. |
| SSE | No subscribers still incurred serialization; buffer checks covered only the socket. | Return before serialization when empty; check response-owned and socket buffers for both events and heartbeats. |
| Child lifecycle | Empty consoles could miss offline/recovery updates; each death created another recovery polling timer. | Broadcast connectivity transitions and resume the queue directly from the spawn callback. |
| Queue startup failure | Immediate child death after dequeue rolled queued work back to `draft`; concurrent retries could also reverse FIFO order. | Keep queued IDs in place while initialization is pending, remove them only after session creation succeeds or terminal rollback, and preserve them through transport failures. |
| Terminal DOM | Large text batches created rows immediately discarded by the 4000-row cap; short marker rows bypassed the cap. | Skip discarded text rows before creating DOM nodes and enforce the cap for markers too. |

## Measurements

Local Windows, Node `v24.20.0`, installed Chromium. These are isolated probes, not whole-process or production-load guarantees.

| Probe | Before | After |
| --- | --- | --- |
| Server ring: 16 Mi ASCII characters plus one high surrogate, retaining 8192 characters | About 32 MiB retained heap | About 0.017 MiB heap plus external-memory growth |
| Browser: same input, retaining 131072 characters | About 32.009 MiB retained heap | About 0.259 MiB retained heap |
| Partial log retry: 16 Mi ASCII characters, retaining 1024 characters | About 16 MiB retained heap | About 0.002 MiB heap plus external-memory growth |
| Open-turn log flush: 16 Mi ASCII characters plus high surrogate, retaining one character | About 32 MiB retained heap | About 0.001 MiB heap plus external-memory growth |
| RPC: complete 7 Mi-character JSON value followed by 64-character remainder | About 7 MiB retained heap | About 0.002 MiB heap plus external-memory growth |
| No-subscriber SSE: 10000 deltas of 4 Ki characters, median of five rounds | 13.795 ms | 0.054 ms |
| Flag detection and ring append: 10000 short deltas, median of nine rounds | 5.34 ms | 5.39 ms |

The failed-log cap intentionally retains 4 Mi UTF-16 code units. Its detached string can use about 8 MiB outside V8's ordinary heap; the memory probe includes `heapUsed + external`, rather than claiming those bytes were eliminated. GC deltas may be negative when earlier allocations are reclaimed. The probes exercise retained memory after GC, not peak allocation while processing an input.

## Validation record

- Baseline: 206 Node regressions pass. All tests use isolated fixtures.
- Final: 218 Node regressions pass, zero failures/skips; 159 browser assertions pass with no uncaught page errors. The added regressions cover queued work surviving repeated immediate child exits and concurrent FIFO recovery.
- `node --expose-gc probe/memory-check.cjs`: nine bounded-memory scenarios pass, with UTF-16 preservation, candidate deduplication, log retry and real stdout-handler checks. The regular regression command invokes this probe in its own process.
- All 12 retained JavaScript/CJS files and the inline browser script pass syntax checks; `git diff --check` passes.
- Independent review approved the final code. Additional isolated review checked 39 partial UTF-8 byte boundaries, 24 RPC chunk sequences and 48 renderer continuation sequences.

## Limits

- No production tasks, credentials, runtime data or desktop indexes were inspected or changed. Test fixtures use temporary paths and intercepted network requests.
- No live model calls, live app-server restart or prolonged production-load test was performed. The app-server's own memory footprint is outside these measurements.
- No new dependencies, persisted formats or public API changes. No push or deployment was performed.
- Restart the console and reload the page to load the repaired code. A previously leaked allocation belongs to its existing process/page and is not retroactively reclaimed by changing files.
