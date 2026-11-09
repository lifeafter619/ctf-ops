# Message performance and audit plan

**Goal:** Reduce console-owned send latency and UI stalls without changing task isolation, model choice, delivery guarantees, or native session ownership.

**Scope:** `console.js`, `desktop-client.cjs`, `console.html`, their existing regression suites, and reproducible performance probes. Audit the recent functional commits through `da99a78` and connected routes, persistence, remote transport, and startup. Do not inspect user challenge directories or mutate production state.

**Approach:** Keep the existing zero-dependency architecture. Read compact native session settings before a warm continuation, skip setters only when the actual settings match, resume only when necessary, and keep subscriptions stable. Discard unused snapshot bodies at the bridge boundary. Preserve explicit model errors and never retry an ambiguously delivered prompt. Fix verified alert races and batch UI work per animation frame. Compare the same fixtures against `da99a78`; separate local overhead from unavailable live model latency.

- [x] Add failing cases for repeated subscriptions, independent bridge clients, large ignored snapshots, compact warm continuation, changed configuration, and recovery.
- [x] Implement the smallest native transport and continuation changes, including cleanup of deleted/replaced sessions.
- [x] Add regression cases and fixes for attention filters, per-turn notifications, stale edit/dismiss responses, and candidate notifications.
- [x] Measure 80/500-card state refresh, status/output bursts, long-session bridge serialization, and concurrent send preparation; retain runnable probes.
- [x] Run server/bridge/brain, browser, Python and retained-memory checks; review the final diff independently.
- [x] Write a ranked audit report with verified findings, before/after measurements, and limitations; update stale performance documentation.

The current desktop debugger is unavailable. Live first-token parity requires a later run with the desktop debugger enabled; no existing desktop work will be stopped for a benchmark.

Final validation: 419 Node tests passed, 1 external SSH test skipped; 314 browser assertions, 22 Python tests, and 9 retained-memory cases passed. Independent review reproduced one additional CDP context-loss delivery ambiguity; the three failing cases now pass and the full Node suite was rerun. Measurements and remaining limits are recorded in `docs/audit-2026-11-09-performance.md`.
