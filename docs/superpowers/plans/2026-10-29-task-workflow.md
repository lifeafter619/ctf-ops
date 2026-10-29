# Task workflow implementation plan

**Goal:** Make existing challenges easier to find, organize and inspect without changing agent execution or adding dependencies.

**Architecture:** Keep `console.js` and `console.html`. Reuse authenticated REST routes, in-place card updates, existing board ordering and temporary-directory regression tests. Search is local to the browser; moving a challenge updates its category, metadata and template selection while preserving its directory, attachments and session.

**Tech stack:** Native JavaScript, Node 24 built-ins, Playwright browser fixture.

## Scope and behavior

- Add a search input, status filter and clear button. Match title, description, URL, custom fields, attachment names and flag, case-insensitively. Counts distinguish visible matches from all tasks. Filtered cards retain their DOM and terminal state; empty results give a clear message. Explicitly hidden boards remain hidden.
- Add a board selector in challenge details. Validate the destination and its required fields before mutation; preserve existing field values, session, flag, attachments and directory. Reset the old board's template selection. Disallow transfer during active turns, dispatch, queueing or upload.
- Add move-up/move-down controls in board settings using the current ordering endpoint. Validate integer bounds before applying an update; controls must fit narrow screens.
- Restore the latest log text from disk when a session is not tracked and seed recovered sessions with that text. Read a bounded UTF-8 tail rather than the full file. Add authenticated full-log download and attachment download; file paths come from the task record, not a request path. Return 404 for missing files and reject paths outside the task directory.

## Tasks

- [x] Write failing REST tests for transfer, rejected transfer, ordering, restored logs and authenticated binary downloads in `probe/regression-test.cjs`. Run `node --test probe/regression-test.cjs` and inspect failures.
- [x] Implement shared file handling and task-transfer validation in `console.js`, including all relevant state, metadata and queue callers. Run REST regression tests.
- [x] Extend `probe/ui-check.js` with search/filter, preserved output, transfer, ordering and download checks. Run using Playwright `browser_run_code_unsafe` with the absolute filename and verify the missing-feature failures.
- [x] Add controls and interactions in `console.html`. Keep keyboard access, loading/error feedback, responsive layout and current color tokens. Verify 320–1920px layouts with the existing browser fixture.
- [x] Update README, review the connected changes, run `node --check console.js`, the backend suite and the browser suite, and run `git diff --check`.

Verification: 37 backend tests and 55 browser assertions pass. The review also covered hidden-board transfers, Windows junction escapes, Unicode filename truncation and log read failure/recovery. Commit the verified change locally.

## Limits

No bulk agent dispatch, automatic flag submission, new backend framework or external deployment. No paid model calls or writes to the real desktop index during verification. Runtime files stay excluded from Git.
