# Linker v1 compatibility checker implementation plan

**Goal:** Let an extension author run a bounded, reproducible check against an explicitly selected local Linker, with a machine-readable report that distinguishes verified behavior from untested capabilities.

**Authorization:** The operator requested autonomous feature development on `feat/agent-plugins-and-ctf-linkers`. Continue in the existing isolated worktree. Do not call real platforms, submit candidates, or modify historical challenge data. Routine design choices and local commits are already authorized.

**Architecture:** A standalone CLI launches the supplied executable without a shell. A small stdio client implements only the repository's MCP `2025-11-25` baseline. Versioned business validators check capability declarations, challenge identity, pages, details and offline submission-result examples. Default live checks call summary tools only; `--details` explicitly enables one detail read and checks local attachments. Output is a JSON report and an exit code, never raw server content, credentials, flags or paths.

**Alternatives:** A documentation-only contract cannot detect incompatible implementations. Integrating Provider dispatch now adds runtime/session ownership before a reusable verification boundary exists. Choose the executable Linker contract/checker increment identified in the roadmap; Provider remains separately scoped.

**Tech stack:** Existing Node standard library and `node:test`, zero added dependencies. This is a project compatibility profile, not a complete MCP implementation or JSON Schema validator.

## Contract and limits

- Require contract `1.0`, configured platform identity, mandatory list/submit tools and schema parameter types; optional paged listing, details, local attachments and submission-query tools must agree with declared capabilities.
- Preserve the current array return from `list_challenges`. Require nonempty string IDs, unique `id` and `platformId` (at most 200 characters), titles and string categories. Optional fields have fixed types. Unknown extension fields remain allowed.
- Page requests use `limit=100`; compare ordered identities with the full array, check stable total, finite progress, no duplicate IDs, page bounds and final `nextCursor=null`. Fail clearly if the list changes during checking; do not silently retry across snapshots.
- Compare identity across a second full-list call. With `--details`, read the first challenge, require matching identity and detail fields, reject per-item errors, and verify each returned local path is an accessible regular file. No file bytes are printed.
- Submission result examples cover all seven documented statuses, but the live checker never calls `submit_flag` or `get_submission`. Mark submission semantics, restart stability, other accounts, real Host interoperability and unselected details as untested.
- Transport: initialize/initialized, paginated `tools/list`, bounded UTF-8 newline framing (preserve U+2028/U+2029), per-request timeout, reject malformed frames/errors/exits, answer server pings and reject unadvertised server requests, close stdin then terminate a stuck direct child. Drain stderr without printing or retaining it.
- Limits: 8 MiB per frame and queued writes, 10,000 challenge summaries, 1,000 tools, 100 tools/list pages, 100 challenge pages. No truncated run may report success. CLI timeout defaults to 30 seconds per request; allow `--timeout-ms` 100–600,000 for slow detail downloads and deterministic timeout tests. The checker does not retry tool calls.
- Accept the existing single JSON text block and object `structuredContent` with matching JSON text. Do not join arbitrary text blocks into a fabricated JSON response. Keep protocol/tool failures distinct from contract validation errors.
- Successful output identifies the profile and counts, explicit `checks` and `unchecked` lists. Failures return exit 1 with a redacted actionable stage/field; usage errors return 2. Empty competitions skip detail behavior and report that limitation.

## Files and sequence

- [x] Write `docs/linker-contract-v1.md` and `linkers/fixtures/v1.json` as the normative business contract and portable examples. Review scope before implementation.
- [x] Add `probe/linker-check-test.cjs` and `probe/fixtures/linker-server.cjs`: run the real checker process against fixture servers; observe failures before production implementation.
- [x] Add `linkers/contract-v1.cjs`, `linkers/stdio-client.cjs`, `linkers/check.cjs`. Verify success for text and structured results, default no-detail behavior, opt-in attachments, pagination, exit/error/timeout/framing handling and secret-free failure output.
- [x] Extend existing platform fixtures in `probe/linker-test.cjs` to run the checker against actual CTFd/GZCTF/Ret2Shell Linker processes. Keep checker submissions disabled, using only local HTTP fixtures; validate existing submission regression outputs against v1.
- [x] Wire `probe/run-tests.cjs`, document author usage and coverage limits, reconcile the roadmap's older list/pagination wording.
- [x] Run focused tests, full regression suite, syntax/diff checks; independent read-only review; fix findings and commit the verified feature. No independently applicable common bug was found for backporting.

## Verification

Commands: `node --test probe/linker-check-test.cjs probe/linker-test.cjs`; `node probe/run-tests.cjs`; `node --check` on changed JavaScript; `git diff --check`.

No real-platform or Agent Host claim follows from fixture success. This checker is not an installation sandbox and cannot certify third-party code safety. A server supplied on the command line runs with the current user's permissions.

Results on native Windows / Node v24.20.0 (2026-11-27):

- New checker suite: 48 tests. Full `node probe/run-tests.cjs`: 695 tests passed in 17.9 seconds, 19 processes.
- All changed JavaScript passed `node --check`; `git diff --check` passed. The CLI demonstration `node linkers/check.cjs --details -- node probe/fixtures/linker-server.cjs` returned `ok:true`, 2 challenges / 2 pages and explicit unchecked capabilities.
- Independent design and final code reviews approved. Array URL coercion, malformed `required` values and unbounded ping replies were reproduced before correction and now have real-process regressions. Trailing bad/partial frames and nonzero exits after a valid final result also fail instead of reporting success.
- No real-platform access, real submissions, model/Host invocation, Provider implementation, publication or historical challenge-data changes.
