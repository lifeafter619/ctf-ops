# zcode focus and repository audit

**Goal:** Audit the recent changes and all maintained execution paths, fix reproducible bugs, and pause custom SSH Claude/Codex execution while retaining code, configuration and history.

**Design:** Keep local zcode as the default and retain the existing native zcode remote-project integration. Enforce the pause at routing, queue and health-check boundaries; expose historical ownership without silently choosing a different engine. No migration or deletion of existing challenge data, no new dependencies, and no changes to desktop credentials or live sessions.

**Scope:** `console.js`, `console.html`, `remote/`, `brain/tools/`, launch scripts, `probe/`, and operating documentation. Review the latest seven commits through `312aadd`; inspect older connected paths as necessary. Assume one operator with concurrent challenges and browser tabs. Exclude actual `tasks/`, `data/` and host configuration from inspection and mutation.

- [x] Confirm pause-versus-removal scope with the operator; map callers and obtain a clean test baseline (327 passed, one optional live test skipped).
- [x] Add failing regression cases for paused engines, preserved historical records, queue recovery and configured-engine changes.
- [x] Apply the smallest fixes at shared boundaries; retain isolated tests of dormant engine implementations.
- [x] Audit backend lifecycle, storage, API boundaries, frontend state flows, bridge and brain scripts; reproduce and fix concrete findings.
- [x] Run the complete isolated regression suite, Python bridge checks and browser checks; review the final diff.
- [x] Update usage and architecture documents, and record findings, evidence and untested live integrations.

**Validation:** `node --check console.js`; `node --test probe/regression-test.cjs probe/brain-check.cjs`; `python -B probe/zcode-bridge-check.py`; `node probe/ui-check-run.cjs`. Existing regression tests already run the memory check in a child process. Test data and protocol stubs must remain isolated from production.
