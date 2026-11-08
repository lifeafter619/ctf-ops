# CTF project roots implementation plan

**Goal:** Create new challenges under the existing local-ctf and remote-ctf projects and keep their zcode sessions usable from the desktop.

**Architecture:** Keep the console state in this repository. Pin each challenge's local storage root and session workspace at creation so configuration changes cannot move existing data. Reuse the SSH executor and supervisor with a zcode bridge for the existing remote project. Resolve project identities from the project registry, including empty projects.

**Scope:** console.js (paths, index lookup, executor selection), console.html (settings), remote/zcode.py (app-server bridge and narrow remote index writes), remote/health.py, regression tests and operating documentation. No migration of existing challenges or edits to zcode project/host/schema tables. Index writes require a consistent backup and an exact owned session ID.

- [x] Add failing tests for external workspace CRUD/attachments, pinned legacy paths, empty project indexing and zcode executor selection.
- [x] Implement local directory and project identity fixes; run targeted regressions.
- [x] Add the remote zcode bridge with isolated protocol/database tests; reuse SSH transfers, cancellation and artifact recovery.
- [x] Configure the two verified projects after backing up console config; verify both filesystems, create/resume protocol, index integrity and native-row preservation.
- [x] Run complete regression checks and document any verification limits.

**Verified on 2026-11-08:** 302 regression tests passed, one optional live test for the older executors skipped; 191 browser assertions passed with no uncaught page errors. The remote bridge has 11 isolated Python checks. Both configured zcode projects previously completed real attachment reads and two model turns in the same session. Both task indexes passed `PRAGMA quick_check`; project, host, schema and core session database records were not manually modified. Remote desktop-mode session resume also passed. Test sessions and directories remain as evidence; no test cards were persisted into console state. Desktop task-list clicks and live execution on the older box-b/box-c executors were not checked.

**Correction after the reported desktop failure (2026-11-08):** The earlier remote resume probe omitted the desktop workspace identity, so its success did not establish desktop usability. The bridge now sends and persists that identity. The reported legacy session was backed up and claimed through the CLI's supported migration interface; two fresh desktop processes initialized it successfully, and the user confirmed it opens and accepts input. A newly created session also passed real model execution, complete identity checks, fresh desktop resume and V4 subscription. Current verification totals and remaining limits are recorded in [the follow-up audit](../../audit-2026-11-08.md).

**Commit audit:** Fixed legacy workspace reassignment, equivalent Windows path matching and ambiguous project lookup, stale project choices in open entry forms, concurrent backup pruning, verified-result loss in large output chunks, and mismatched runtime/index profiles under explicit environment settings. Each behavior has an isolated regression. The production console and its owned app-server were stopped at the user's request; final checks use temporary databases, protocol stubs and an isolated browser fixture.
