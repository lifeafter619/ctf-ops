# Reversible archive and competition grouping

User scope: archive individual challenges or an entire competition, hide archived records from the home list, restore either way, and assign challenges to a competition in their settings.

Design: store `contest` (trimmed name, at most 120 characters, empty means unassigned) and `archived` on each challenge. Existing records default to active/unassigned. Keep category boards, task paths, attachments, sessions, verdicts and logs intact. Competition names come from existing records; no separate catalog or directory migration.

The list gets active/archive and competition filters. Cards expose archive/restore and a competition field; creation and bulk import use the selected competition. A selected named competition enables archive/restore for its whole group, independent of search/status filters. Bulk dispatch includes only visible active drafts. Switching views retains unsent edits and messages.

One archive API handles a challenge id or exact competition name. Validate every member before changing any, save the group atomically, and roll back on persistence failure. Active turns, queued work, dispatch, uploads and artifact retrieval block archiving. Archived challenges cannot dispatch/feed or automatically continue; restoring resumes existing pending approved continuations through the scheduler.

Implementation and validation:
1. Add isolated API regression tests for retention, legacy defaults, grouping validation, atomic bulk changes, busy tasks, persistence failures and execution guards.
2. Implement server fields and archive operation, then integrate controls, filters, stats, composer, bulk import and bulk dispatch.
3. Add browser regression coverage for single/group archive/restore, settings, draft preservation, API failures and narrow layouts; update usage docs.
4. Focused review, full relevant regressions, idle-only console restart and aggregate readiness check. Do not inspect real challenge contents or run model requests.

Validation completed:
- API regressions: 9 tests, including atomic rollback, initialization conflicts, legacy defaults, restoration with pending uploads and retained sessions/files.
- Combined Node regressions: 536 tests; 535 passed, 1 existing live remote integration skip.
- Browser regressions: 472 assertions passed, no uncaught page errors; includes 35 archive/group checks and delayed edit response regression. Resumable upload browser check also passed.
- Independent review identified two issues (restore blocked by uploads; stale editing response overriding archive state); both reproduced and fixed. Existing upload guard behavior remains the default; archive/restore validates changed members separately.
- Desktop/mobile screenshots inspected. Syntax and whitespace checks passed (existing `.gitattributes` line-ending warning only).
- Console restarted after confirming no active/queued tasks, uploads or persistence errors. Current HTML matches disk, archive endpoint validates requests, legacy fields normalize, and local/remote readiness checks pass. No live challenge was archived and no model generation was requested.

Evidence: `output/maintenance-20261111-archive-contests/`.
