# Dispatch and launcher repair

Goal: make local and native remote dispatch use the configured reasoning level and actual desktop project, expose actionable failures, and allow recorded keyboard shortcuts with Enter dispatch by default.

Scope: `console.js`, `desktop-client.cjs`, `console.html`, Windows launchers, their existing probes, and usage documentation. Preserve challenge data and desktop sessions. No dependencies or global settings changes.

- [x] Reproduce launcher parsing in an isolated directory; preserve CRLF and quote paths. Keep normal startup quiet and retain diagnostic output in files.
- [x] Add regression cases for initial `model.options.reasoningLevel`, a remote host with no local project row, and exact live desktop routing. Use live project identity; reject ambiguous hosts/projects.
- [x] Check desktop routing and available model/reasoning options before dispatch and in the diagnostics UI. Label untested model generation honestly. Retain readable errors and original details.
- [x] Record and save dispatch/save/search shortcuts. Default dispatch to Enter; protect IME, multiline input, repeated keydown and unrelated controls.
- [x] Run server/bridge regression probes, the launcher fixture and browser probes. Review connected callers and document any live integration limits.

Validation on 2026-11-10:

- `node --test probe/regression-test.cjs probe/desktop-client-test.cjs probe/launcher-test.cjs`: 487 tests, 486 passed, 0 failed, 1 skipped (existing live remote integration test).
- `node probe/ui-check-run.cjs`: 375 assertions passed; no uncaught page errors.
- JavaScript syntax checks and `git diff --check` passed.
- Follow-up review reproduced and fixed stale diagnostics, pending remote configuration, reasoning value loss, missing background error logs, lost project identity across JSON serialization, changed transfer destinations, creation configuration races, ambiguous remote send acknowledgements, and queued redispatch during native recovery. Each non-trivial fix was preceded by a failing regression case.

Live integration limit: a direct `DesktopClient.connect()` still reports `ECONNREFUSED` on the required local debugging port `9231`. Real local model generation and real remote dispatch were not verified. Existing desktop work was preserved. After finishing current work, quit zcode and the old console normally, launch `启动控制台.cmd`, then use Settings → Dispatch to check the saved configuration. These checks do not generate a model reply.
