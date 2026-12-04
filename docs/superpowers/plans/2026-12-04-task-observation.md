# Task observation implementation plan

**Goal:** Deliver recoverable Linker receipts, behavior reminders and task exploration summaries while retaining existing execution and human approval.
**Architecture:** Standard Node modules for the bounded journal/graph/monitor logic; existing server parts, MCP transport and vanilla browser UI for integration. No new runtime dependencies.
**Scope approval:** User approved research items 2/3/5 with behavior-first monitoring and no environment probing; implementation proceeds within that authorization.

- [x] Journal: write failing reopen/concurrency/unknown/pending/storage tests in `probe/submission-journal-test.cjs` and `probe/linker-test.cjs`; implement `linkers/submission-journal.cjs`, integrate into `linkers/ctf-linker.cjs`, expose receipt reads and document state location. Run targeted tests.
- [x] Target identity and remote semantics: failing preparation/source/prompt tests; update `challenge-preparation.cjs`, `server/routes-source.js`, MCP/UI fields and `linux-hosts.cjs`/remote appendix. Run preparation/Linux/remote tests.
- [x] Monitor: failing state-machine tests in `probe/task-monitor-test.cjs` and server regression; implement `task-monitor.cjs` and server observer part, hook session events/turns, settings, authenticated snooze route and cards/notifications. Run targeted tests.
- [x] Exploration graph: failing bounded DAG, persistence and stream-report tests; implement `task-graph.cjs` and server graph part, graph routes/MCP tools, dispatch protocol prompt and incremental output ingestion. No generic fact extraction. Run targeted tests.
- [x] UI: add lazy task graph panel, human node reports, stale target warnings, monitoring controls and distinct remote labels using existing UI patterns. Add browser regressions for the actual workflows.
- [x] Review complete connected flows, address findings, run `node probe/run-tests.cjs`, `node probe/ui-check-run.cjs`, Python bridge and relevant load/memory probes. Record outcomes and exact limitations in docs; leave main untouched.

Dependency order: journal independent; target identity before graph; monitor before graph display; graph and monitoring integrated before UI acceptance. Each new module and API uses real-code tests with isolated files and fake platform transport, not user data.
