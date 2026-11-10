# Recent changes and message latency audit

**Goal:** Verify recent commits and the maintained console as a whole, fix reproducible defects, reduce measured console overhead, and commit the verified changes.

**Scope:** Console HTTP/UI, native desktop bridge, scheduler, persistence, remote runners, startup, brain tooling and their existing probes. Use isolated fixtures; do not inspect challenge directories or alter running desktop sessions.

**Design:** Retain the zero-dependency architecture and native session ownership. Keep warm message admission at one native send. Recover a destroyed renderer bridge through the existing reconnect path. Check title synchronization ordering and UI refresh costs before optimizing them. Preserve uncertain delivery, model selection, concurrency limits and manual verdicts.

- [x] Inspect recent commits and establish the existing Node/browser/send baselines.
- [x] Reproduce bridge recovery and independent review findings with failing tests.
- [x] Fix shared causes and check affected callers; measure UI and message overhead against `f63671d`.
- [x] Run Node, browser, Python, memory and load checks and review the final diff independently.
- [x] Record verified findings, measurements and unverified live behavior; prepare the verified changes for commit.

**Validation:** `node --test probe/regression-test.cjs probe/brain-check.cjs probe/desktop-client-test.cjs`; `node probe/ui-check-run.cjs`; `python -B probe/zcode-bridge-check.py`; `node --expose-gc probe/memory-check.cjs`; existing performance/load probes against `f63671d`; `git diff --check`.

**Live limitation:** The installed desktop is running without the local `9231` debugger. Live model timings and comparison with its composer are unavailable until that interface is enabled; synthetic measurements cannot establish live parity.

**Result:** 463 Node tests passed, one live SSH test skipped; 319 browser assertions, 22 Python tests and nine memory cases passed. Streaming UI work fell by 66–71% in repeated isolated benchmarks. Warm sends remain one native call. Final report: `docs/audit-2026-11-10-review.md`.
