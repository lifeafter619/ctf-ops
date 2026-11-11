# Closed output memory cleanup

**Goal:** Release rendered output that no longer belongs to a closed dialog's bounded text buffer, while retaining recent output, stream offsets and follow behavior.

**Scope:** `console.html`, the existing browser output regression probe, and this record. Preserve all pre-existing uncommitted changes. Use synthetic fixtures only; do not read challenge directories or call a model.

**Design:** Keep the existing 256 Ki-character open / 32 Ki-character closed buffer policy. When closing finds invalidated rendering, discard obsolete DOM and renderer references; rebuild from the bounded buffer on reopening. This includes a replacement stream received immediately before close. Retain the existing DOM and scroll position if rendering is still valid. A broader renderer rewrite or new buffer accounting would add complexity without a measured need.

**Baseline:** Existing isolated browser benchmark: 1,000-card unchanged refresh median 10.4 ms; 10,000 synthetic deltas median 9.9 ms. These figures are local synthetic measurements, not model or network latency.

- [x] Reproduce retained obsolete DOM after closing long output; cover bounded buffers, reopening and subsequent stream continuation.
- [x] Apply the smallest cleanup at the shared dialog close handler.
- [x] Run focused and full browser checks, relevant Node regression and memory/performance probes.
- [x] Independently review the focused diff, resolve findings, and record evidence and limits.

No dependencies, configuration changes, task-data mutations or commits are required.

## Evidence (2026-11-10)

- Before the fix, the focused browser test failed: the closed buffer accounted for 16,384 characters, but obsolete rendered content still retained 192,092 characters. The closed cap is 32,768 characters. After the fix, the same test passes, including reopening, exact stream continuation, unchanged-buffer reading position and paused follow mode. This is a DOM-retention measurement, not a measurement of process RSS or a claim of unbounded growth.
- Independent review found a replacement-stream race: invalidated DOM could be detached while the renderer still referenced old content. A new test failed with 16,329 retained characters; clearing the invalid renderer reference fixed it. Independent re-review verified 12 assertions across button close, toggle and draft rollback, with no remaining findings in scope.
- `node probe/ui-check-run.cjs --output-only`: 30 assertions passed.
- `node probe/ui-check-run.cjs`: 436 assertions passed, no uncaught page exceptions.
- `node --test probe/regression-test.cjs probe/desktop-client-test.cjs probe/resume-store-test.cjs probe/upload-hash-test.cjs probe/upload-test.cjs probe/launcher-test.cjs`: 526 tests, 525 passed, one existing live remote transport integration test skipped, zero failures.
- Inline application script syntax and `git diff --check` passed (Git reports the existing `.gitattributes` line-ending warning).
- Paired synthetic benchmark with 1,000 cards before the final renderer-reference cleanup: unchanged refresh baseline/working medians 9.1/9.5 ms; 10,000 deltas 9.2/10.0 ms. No CPU speedup is claimed; the change targets retained closed output.
- The running server remains PID 33580 on port 7891. HTTP 200 HTML matches the current file by SHA-256; a browser refresh loads the change without restarting the backend.

Evidence directory: `output/maintenance-20261110-optimization/` (`output-red.txt`, `review-red.txt`, `output-green.txt`, `browser-regression.txt`, `node-regression.txt`, `ui-before.json`, `ui-after.json`).

Limits: no real model generation, real remote transfer or overnight soak test this round. Synthetic tests do not establish competition performance. Existing uncommitted work is preserved.
