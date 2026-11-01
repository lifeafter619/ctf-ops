# Multi-tab and Streaming Reliability Plan

**Goal:** Improve continued task editing, attachment identity, download authorization, and bounded terminal memory.

Keep native JavaScript and existing APIs. Preserve older API clients where possible. Work only on console.js, console.html, their existing regression fixtures, and documentation; no runtime data or real models.

- [x] Reproduce stale attachment indexes, token changes, overlapping task edits, stale snapshots after successful edits, and terminal marker memory growth.
- [x] Guard attachment GET/DELETE by an optional expected filename. New frontend links and delete requests send that identity; stale indexes fail without accessing another file. Block attachment deletion during dispatch/precheck/queue and validate both original and canonical paths. Delete an in-task link without deleting its target.
- [x] Refresh attachment download authorization when the current token changes, using the existing render signature.
- [x] Serialize writes to one task in the frontend. Preserve service-owned live fields when edit responses arrive, and keep newly saved fields when an older state snapshot completes. Submit only changed custom fields and validate their merged values in the backend.
- [x] Count actual marker text against the terminal memory cap, including single oversized markers and mixed large items.
- [x] Run full backend/brain/browser tests and syntax/diff checks. Review targeted code and document the verified results.

No dependency, framework, background service, commit, push or production action is required.

## Verified results

- `node --test probe/regression-test.cjs probe/brain-check.cjs`: 94 tests passed, zero failures.
- Playwright `probe/ui-check.js`: 95 checks passed, zero failures and no uncaught browser errors. All API traffic used fixtures.
- `node --check` passed for the server and all three JavaScript probe files; `git diff --check` passed.
- Regressions failed before their fixes for outside-link deletion, partial custom-field updates, overlapping custom-field UI edits and oversized terminal items. The targeted backend review found the original-path deletion gap; it is covered by a regression and the shared path validator.

## Limits

- Link resolution uses controlled `realpathSync` fixtures; this round did not create real Windows symlinks or junctions.
- Optional attachment names preserve old API clients, which still use index-only requests. Filename checks identify an attachment, not a version of its content.
- Edits to different custom fields merge; competing changes to the same field use the server's last processed value.
- The frontend peer review was unavailable due to rate limits; primary review and browser regressions completed.
- No production service restart, real-model request or desktop index mutation. Browser terminal truncation does not replace the existing downloadable server log.
