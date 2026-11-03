# Console audit and regression plan

**Goal:** Audit and fix defects that affect challenge entry, attachments, dispatch, continuation, stopping, streaming, verified flag handling, recovery, and local agent tooling.

**Architecture:** Keep the existing native JavaScript frontend and zero-dependency Node server. Reuse temporary-file HTTP/RPC regression fixtures and the API-isolated browser checks. Do not inspect historical challenges or modify production data, desktop indexes, credentials, or configuration.

**Tech stack:** Node 24 built-ins, Python, native PowerShell, existing Playwright tooling.

## Scope and acceptance

- Local console used by one operator, including concurrent tasks and multiple browser tabs.
- Inspect `console.js`, `console.html`, relevant documentation, `brain/prompt-modules/`, `brain/tools/`, and `probe/`.
- Reproduce each reported defect before fixing it and retain a meaningful regression test.
- Preserve attachments, logs, task/session identity, customized templates, and user input on failures.
- Run all safe server/brain checks and browser checks. Real model calls and desktop index mutation are excluded from automated regression.
- Deliver a dated audit report with verified findings, fixes, validation commands, and material limits.

## Execution

- [x] Establish baseline: `node --check console.js` and `node --test probe/regression-test.cjs probe/brain-check.cjs` (108 passed; browser baseline 96 passed).
- [x] Review full server flows, request validation, storage boundaries, scheduler, RPC, streaming, and recovery.
- [x] Independently review frontend flows and local brain/tool contracts; review this plan before implementation.
- [x] For each confirmed issue, add a failing case in the existing appropriate probe, observe the failure, implement the smallest fix, and rerun affected checks.
- [x] Run `probe/ui-check.js` using the existing browser against locally served HTML with intercepted API traffic; inspect console errors and responsive screens (109 assertions passed).
- [x] Obtain independent review of the final diff and resolve material findings.
- [x] Run the complete safe regression suite and syntax/reference checks, record results in `docs/audit-2026-11-02.md`, and report remaining limits (128 tests passed, zero failures/skips).

No new feature, dependency, broad refactor, historical challenge scan, or real-model batch is needed for this maintenance request.

## Operator-requested second review

- [x] Reproduce and fix stale writeup callbacks, external-turn redispatch interleavings, initialization process-death rollback, and delivered-writeup timeout duplication.
- [x] Reproduce and fix quick-upload retry metadata overwrites/deleted-task recovery, invisible failed field drafts, and overlapping board acknowledgements.
- [x] Repeat stable safe suite: 143/143 tests pass; repeat browser fixture: 113 assertions pass.
- [x] Run a real browser against temporary real HTTP/SSE console routes with a local deterministic protocol fixture: 11 end-to-end checks pass, zero page errors.
- [x] Record all fixes and remaining production/model limits in the audit report; retain raw TAP results.

## Third review and bounded real runtime check

- [x] Check configured runtime/workspace paths and desktop schema without reading historical challenges.
- [x] Reproduce missing bundled provider config on the actual CLI; fix child-only cached configuration fallback with regression coverage and independent review.
- [x] Reproduce and fix same-SID stale reconciliation and orphan PID identity checks.
- [x] Verify actual zcode create/model/mode/subscribe/send/text/end/close in an independent workspace with no tools or private task data.
- [x] Repeat safe tests (153 pass), browser checks (113 pass), and local HTTP/SSE end-to-end checks (11 pass); preserve evidence and note cleanup-policy rejection.
