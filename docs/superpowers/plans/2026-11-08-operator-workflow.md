# Operator Workflow Implementation Plan

The operator authorized continuing the existing changes, verification and a Git commit. At most one child agent may run at a time.

## Completed implementation

- [x] Inspect installed desktop host and CLI contracts without changing global configuration or reading challenge artifacts.
- [x] Route default sessions through desktop native services; discover account providers including Start Plan, preserve selected models, and update titles through the task service.
- [x] Match remote workspaces by exact host, user, port and root; preserve native stop/reconnection and fix retained SSH bridge response shapes.
- [x] Store ranked candidates and operator verdicts; preserve same-session followups and revision guards; respect automatic writeup settings.
- [x] Persist pending/sending/sent/failed/uncertain actions, verify exact user receipts and require explicit retry for uncertain delivery. Do not promise exactly-once delivery without a receipt.
- [x] Count active solving time, exclude review/writeup/downtime, and filter console output to public assistant text.
- [x] Separate New challenge and Working challenges, retain drafts/files/configuration, reveal started or queued tasks, improve buttons and keyboard entry, and map legacy bulk third-column input to target.
- [x] Reject delayed verdict/action replies after redispatch or newer live updates.
- [x] Add initial probes, explicit search decisions, one bounded research child using configured MCP, and immediate parent continuation to actual default/custom/remote dispatches and root modules.
- [x] Bypass synchronous index writes/backups on default native dispatch. An isolated HTTP regression completes create, dispatch and state while title synchronization remains pending (32 ms measured). Retained headless indexing remains unchanged; no worker was needed for the default path.

## Verification

- [x] Node syntax checks; regression, brain and desktop tests: 389 passed, 1 opt-in real remote test skipped.
- [x] Python bridge tests: 22 passed.
- [x] Browser suite: 264 checks passed, no page exceptions; desktop/mobile screenshots inspected.
- [x] Bounded-memory checks passed.
- [x] Real Start Plan / GLM-5.3-Flash fixture: streamed answer, terminal output, exact user receipt, native history and fresh connection resume.
- [x] Independent review by one child agent; fix reported backend and UI races.
- [x] Update usage, architecture and historical integration notes; record evidence and limits.
- [x] Final startup check: port 7891 serves both workspace tabs, native desktop connected, Start Plan available, no startup errors logged.

The requested Git commit contains only the related implementation, tests and documentation; unrelated memory edits and generated caches remain excluded.

## Explicit limits

No real remote model/tool replay was run in this continuation; remote routing and protocol behavior use isolated tests. The prior five-second creation stall was not re-created against user task data. The current native path is measured and guarded by a regression; the old headless path is outside that latency claim. Desktop integration uses the installed renderer's internal service interface and needs a smoke check after upgrades.
