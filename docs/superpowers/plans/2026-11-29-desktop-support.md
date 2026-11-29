# Desktop dispatch development plan

**Goal:** Audit and improve the main baseline before adding native Antigravity desktop dispatch.

**Architecture:** Keep the existing console, task lifecycle and durable native session ownership. Fix reproducible defects on `fix/main-audit-performance`, then create the Antigravity feature branch from the verified repair commit. Choose plugin versus direct native integration from official documentation and the installed applications, not from assumed IDE compatibility.

**Tech stack:** Native Windows, Node 24 standard library, existing offline harness and Playwright probes. No dependency or global configuration changes planned.

## Baseline and audit

- [x] Confirm clean `main` at `fb2a6b2`; identify the independent existing plugin worktree without changing it.
- [x] Run offline baseline: 633 tests passing; browser baseline: 614 assertions passing.
- [x] Run isolated queue, recovery, HTTP, memory and streaming probes; results in ignored `output/audit/`.
- [x] Trace dispatch, reconciliation, session output, persistence, upload, state API and browser update paths.
- [x] Add failing regressions for saturated ring-buffer copying, short output reads, HEAD stream lifecycle, and stalled upload writes.
- [x] Fix only reproduced cases in `server/sessions.js`, `server/routes-challenges.js`, and `upload-store.cjs`; preserve callers, offsets and recovery semantics.
- [x] Verify with `node probe/run-tests.cjs`, `node probe/ui-check-run.cjs`, memory/load/stream probes and syntax checks: 638 offline cases, 614 browser assertions, 30 Python bridge cases pass.
- [x] Record before/after measurements and audit limits in `docs/audit-2026-11-29.md`.

## Native desktop support

- [x] Research official Antigravity/ZCode plugin capabilities and confirm shipped versions; document independent-session control versus UI/skill packaging.
- [x] Verify Antigravity discovery, native session creation, followup, stop, model selection, event transport and reconnect using isolated smoke workspaces on installed 2.36.0; both explicit and advertised default model paths passed.
- [x] Create `feat/antigravity-desktop` from repair commit `647e2c6`. Implement the adapter and expose its availability in existing UI/API/MCP routing.
- [x] Add offline transport/lifecycle tests and browser selection checks; 658 offline cases passed, including lost acknowledgements, durable receipts, checkpoint ordering, final stop output, native workspace matching and completed-during-disconnect recovery.
- [x] Document installation, limitations, evidence and plugin recommendation in `docs/desktop-support.md`; generated both local MCP plugin bundles and verified their stdio handshake/tool discovery. Official plugin CLI validation and desktop installation were not performed because `agy` is unavailable and plugin installation is outside this implementation's acceptance scope.

Existing CTF `tasks/`, runtime `data/`, unrelated worktrees and desktop credentials are outside the audit fixture scope. Real native smoke tests must use a separate workspace and disclose any unverified behavior. No claim of universal absence of bugs is possible.
