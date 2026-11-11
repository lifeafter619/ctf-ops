# Message boundaries and dispatch history

Goal: distinguish current state from old dispatch failures, open live output in a dialog with separate messages, and capture explicit flags at native message boundaries.

Scope: existing desktop bridge, console stream and UI, focused regression probes and usage documentation. Preserve current uncommitted changes, task files and operator verdicts. No new dependencies.

- [x] Reproduce a new public text part beginning with FLAG after a previous part without a newline. Preserve part identity through the desktop bridge; insert a log/flag boundary and bounded message metadata for stream snapshots.
- [x] Show dated dispatch history and label a failed attempt superseded by a later successful dispatch. Keep current status visible.
- [x] Open output with a native dialog; group public assistant messages and system/user notices, preserve streaming, scroll position, escaping and memory limits. Restore original public assistant messages for inactive native sessions, with exact session/stream/offset checks; retain legacy logs if history is unavailable.
- [x] Recover the explicitly reported test candidate from its original public session messages without changing operator verdicts or sending another model prompt.
- [x] Run server/bridge and browser regression probes, inspect desktop/mobile output, review the focused change and document verification limits.

Verification on 2026-11-10:

- Node regression/desktop bridge suite: 489 tests, 488 passed, 0 failed, 1 existing live remote integration skip.
- Browser regression suite: 412 assertions, no failures or uncaught page errors.
- Additional tracker-free history offset regression failed before its one-line correction and passed afterward.
- Reviewed and fixed delayed continuation echoes, uncertain-dispatch labeling, dialog reparenting/draft rollback, expired authentication focus, and stale history/stream races.
- Live native session history confirmed the reported explicit flag in its own assistant message. With the console stopped and port exclusively held, backed up challenge records and restored only the reported task's pending candidate, review status and alert.
- Started the updated console and verified the real task has one visible pending candidate, ten separate assistant messages, correct historical failure labeling, matching history/stream offsets, and desktop/mobile layout without page errors.
- Evidence and screenshots: `output/maintenance-20261110-message-view/`. Existing unrelated uncommitted changes preserved; no dependencies added.

Limit: no new model generation, remote exploit, or competition submission was performed. Operator confirmation still controls solved status. Historical message restoration is bounded to the recent public assistant rows; the full original log remains downloadable.
