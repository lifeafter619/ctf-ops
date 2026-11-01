# Runtime Performance and Stability Implementation Plan

> **For agentic workers:** Use executing-plans to implement the steps in order. Review the final change before completion.

**Goal:** Reduce periodic log-flush work and apply SSE backpressure protection to heartbeat traffic.

**Architecture:** Preserve the existing single-process, zero-dependency console and synchronous log writes. Skip sessions with empty log buffers; lazily build one challenge-ID map per flush and flush each pending session by its own session ID. Apply the existing SSE write-buffer bound to heartbeats as well as event messages.

**Tech Stack:** Native JavaScript, Node.js 24, node:test, existing VM-based regression harness.

## Scope and evidence

- `console.js`: `flushAllLogs`, its timer/shutdown/death callers, and the SSE heartbeat interval.
- `probe/regression-test.cjs`: expose existing flush and timer callbacks in the isolated harness; test bounded task visits, exact log contents, session ownership, orphan cleanup, and heartbeat connection cleanup.
- `README.md`: explain the log-flush behavior and heartbeat protection.
- No runtime configuration, dependencies, Agent prompts, task data, or desktop index changes.

Baseline: the existing 48 regression tests pass. A synthetic benchmark with stubbed disk writes, 30 iterations, and 4000 tracked tasks measured about 40 ms per idle flush and per flush with four active sessions. The current loop performs one linear challenge lookup for every tracked session, even when its buffer is empty.

Alternatives: a permanent challenge index needs invalidation on load/create/delete; asynchronous disk writes need ordering and shutdown changes. A per-flush map is the smallest change that bounds lookup work without adding persistent state.

## Task 1: Bound log-flush lookup work

- [x] Add tests that count challenge-array element reads without timing thresholds. Empty buffers must cause zero reads; pending buffers must require at most one full pass over challenges.
- [x] Cover current and previous session buffers for one challenge, exact append order, no duplicate writes, and discarded buffers belonging to missing challenges.
- [x] Run `node --test --test-name-pattern='log flush' probe/regression-test.cjs`; verify failures in the existing implementation.
- [x] Implement the minimal loop:

```js
let challenges;
for (const [sid, s] of sessions) {
  if (!s.logBuf) continue;
  challenges ||= new Map(store.challenges.map(c => [c.id, c]));
  const c = challenges.get(s.challengeId);
  if (c) flushLogBuf(c, sid); else s.logBuf = '';
}
```

- [x] Run the focused tests and repeat the same synthetic benchmark. Keep synchronous writes and existing error handling.

## Task 2: Bound heartbeat backpressure

- [x] Capture disabled interval callbacks in the existing harness without starting actual timers.
- [x] Add a failing test that invokes the 25000 ms heartbeat callback with one blocked client, one healthy client, and one throwing client.
- [x] After each heartbeat write, apply the same `socket.writableLength > SSE_MAX_BUFFERED` check used by `sseSend` and call `sseDrop` when exceeded.
- [x] Run `node --test --test-name-pattern='SSE' probe/regression-test.cjs`; confirm healthy clients remain connected.

## Completion checks

- [x] Update the relevant README behavior descriptions.
- [x] Run `node --check console.js` and `node --test probe/regression-test.cjs`.
- [x] Review the final diff and run `git diff --check`.
- [x] Report benchmark conditions and fresh test results. Synthetic timings exclude disk I/O; real zcode sessions and desktop data are not exercised.

## Verification results

The three new regression tests failed before the production changes and passed afterward. `node --check console.js` passed, and `node --test probe/regression-test.cjs` passed all 51 tests.

Synthetic timings on Node.js 24.20.0, in milliseconds per flush (5 warmup flushes, 30 measured iterations, disk appends stubbed):

| Tasks | Idle before | Idle after | Four active before | Four active after |
| --- | ---: | ---: | ---: | ---: |
| 250 | 0.196 | 0.037 | 0.211 | 0.083 |
| 1000 | 2.788 | 0.024 | 2.784 | 0.113 |
| 4000 | 40.075 | 0.035 | 39.977 | 0.300 |

These timings describe lookup and loop overhead, not end-to-end disk or real-session latency. The operation-count tests provide a deterministic regression guard: zero challenge-element reads for idle buffers and at most one pass when buffers are pending.

Final code review: Approved with no actionable findings. The reviewer independently passed syntax and diff checks; the primary agent ran the full suite and benchmark.
