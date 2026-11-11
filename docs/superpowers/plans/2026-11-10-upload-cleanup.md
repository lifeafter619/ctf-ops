# Failed upload cleanup

**Goal:** Removing a failed upload must release its resumable session and preserve unrelated files. File initialization failures must release open file handles.

**Scope:** `console.html`, `upload-store.cjs`, existing browser/upload probes and this record. Preserve previous uncommitted work. Use isolated synthetic fixtures; no challenge history or model calls.

**Design:** Reuse the existing upload cancellation API for composer and card removal. Remove entries by File identity after cancellation succeeds; preserve the entry if cancellation fails, accept already-missing sessions, and keep the existing deferred-remote-cleanup notice. Block composer submission until removal settles. Extend the chunk writer's existing try/finally to cover initial truncation. No new dependencies or persistent format changes.

- [x] Reproduce composer orphan sessions, concurrent card-removal ordering and initialization-handle leaks.
- [x] Fix shared cancellation behavior and the chunk writer cleanup boundary.
- [x] Verify success/failure, stale indices, submission lock, continuation, cancellation and isolated browser regressions.
- [x] Independently review, address findings, verify activation and record limits.

## Evidence

All three defects failed before their fixes (`Verified`):

- Composer removal left one persistent upload receipt after removing its visible File. A real Chromium client and isolated HTTP server now confirm no receipt remains. Cancellation failure retains the File; submission is disabled during removal; already-cancelled receipts are tolerated.
- Concurrent card removals returned `[second.zip]` instead of the intended `[keep.zip]` when the first request completed before the second. Both response orders now preserve only the unrelated file.
- Injected initial truncation failure left the opened file unclosed. The regression now observes exactly one immediate close, a released upload lock, unchanged offset and a successful subsequent retry.

Validation:

- `node probe/resume-browser-check.cjs`: same-card parallel peak 2, lost chunk acknowledgement recovered, refresh resumed by sending only the remaining 31 bytes, composer cancellation checks passed, no uncaught browser errors.
- `node probe/ui-check-run.cjs`: 437 assertions passed.
- `node --test probe/regression-test.cjs probe/desktop-client-test.cjs probe/resume-store-test.cjs probe/upload-hash-test.cjs probe/upload-test.cjs probe/launcher-test.cjs`: 527 tests; 526 passed, one pre-existing live remote integration skip, zero failures.
- Modified JavaScript/inline-script syntax and `git diff --check` passed; Git reported the pre-existing `.gitattributes` line-ending warning.
- Independent scoped review reported no findings; its separate checks passed 8 upload-store tests and 72 browser audit assertions, including both cancellation response orders.
- Activation: verified zero running/queued tasks, active uploads, pending receipts and persistence errors before restart. Replaced console PID 33580 with the single console PID 36500 on port 7891. HTTP 200 HTML matches the current file by SHA-256; diagnostics report local and all configured executors ready, with model generation explicitly untested. Evidence: `live-verification.json`.

Evidence is under `output/maintenance-20261110-upload-cleanup/`. No actual model requests, real remote transfers, prolonged network degradation, physical disk failure or overnight soak test were performed. Cancellation and file-error tests use isolated fixtures and fault injection. No throughput improvement is claimed.
