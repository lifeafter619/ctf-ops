# Comprehensive Console Optimization Plan

**Goal:** Improve the complete CTF operator workflow: recording tasks, dispatching one session per task, receiving trustworthy output, recovering state, and handing work to Agents.

**Constraints:** Native Windows; Node.js 24; zero npm dependencies; preserve existing operator data, custom templates, task directories, and desktop index ownership. Keep the current visual identity and focus UI work on clarity, accessibility, error recovery, and live-output continuity.

## Design and scope

Use the existing single-process architecture and native browser APIs. Fix shared behavior at its source rather than introducing a framework or parallel session orchestrator. Keep one session per challenge; Agents delegate only independent evidence gathering when useful. Root Agent rules own verification, scope and post-flag policy; templates supply context and technique hints.

### Backend and communication

- [x] Recheck capacity after asynchronous model prechecks; coalesce identical in-flight prechecks and retain force-dispatch behavior.
- [x] Validate board/template/config patches before mutation; protect built-in prompt placeholders from custom-field overrides.
- [x] Handle child-process and stdin failures once, reject pending RPCs, and bound unterminated protocol input.
- [x] Bound the delay before state saves under continuous updates; expose persistence failures and retry without silently losing the in-memory state.
- [x] Retain failed log batches within a fixed memory bound, report write failures/truncation, and retry independently for each session.
- [x] Give streamed text an offset so browser reconnection can recover missed output without duplicating output; preserve current SSE buffer limits.

### Frontend

- [x] Coalesce state requests and protect newer SSE changes from older snapshots; use a challenge lookup map on the streaming path.
- [x] Recover terminal output across reconnection and reset its stream offset on redispatch; avoid duplicate full-card refreshes.
- [x] Show connection, state-save and log-write problems with recovery actions; preserve user input on failed operations.
- [x] Make settings keyboard-accessible with focus return, Escape handling, dialog semantics and tab state; handle asynchronous settings failures.
- [x] Improve form labels, action busy states, small-screen targets, long-text behavior and terminal navigation. Retain the established theme and typography.

### Agent architecture, prompts and tools

- [x] Replace the compulsory two-Agent/default search workflow with evidence-first, conditional delegation and an explicit handoff contract.
- [x] Reserve `FLAG:` for verified values and use `CANDIDATE:` for unverified values; align controller, root rules, templates and extraction helpers.
- [x] Render actual absolute task/artifact paths independently of display title and configured session workspace.
- [x] Upgrade only recognized factory template text; preserve custom text. Keep auto-writeup behavior explicit and artifacts under `artifacts/`.
- [x] Clarify maintenance isolation, read-only brain knowledge, allowed memory append exceptions and automatic cleanup instructions.
- [x] Add a native Windows environment check and make Linux/WSL capabilities explicitly opt-in.
- [x] Check module references and helper behavior with safe local tests.

## Verification

Existing baseline: 51 backend tests and 56 browser checks pass. New behavior needs a failing regression before the production change. Use the VM/local-protocol harness for backend tests, a static page server plus intercepted API for browser checks, and fixture-only tests for prompts/helpers. Do not call real models or write desktop state during verification.

- [x] Run focused red/green checks for each group.
- [x] Run the full backend, prompt/helper and browser suites; check layouts at 320–1920 px and both themes.
- [x] Review the final connected code and diff; record verified outcomes and remaining limits.

## Verified problems driving this plan

1. Concurrent dispatch calls can pass the same capacity check before awaiting prechecks.
2. Repeated `saveSoon` calls reset the write timer indefinitely.
3. Board updates change name/fields before validating later properties.
4. Child-process `error` and stdin error events are not handled by ZcClient.
5. Failed log writes discard their pending buffer.
6. Default global instructions conflict with root rules on searching, delegation and flag verification.
7. The post-flag module tells Agents to print unverified candidates as `FLAG:`, while the controller immediately marks that protocol solved.
8. Task paths are derived from title placeholders instead of the saved directory; custom fields can override reserved prompt values.
9. Frontend state refreshes do not guard against older snapshots or repair missed text in nonempty terminals after reconnection.
10. Settings has no dialog/focus lifecycle; asynchronous opening/tab rendering can reject without a usable recovery state.

Further fixes must have a concrete reproduction or directly verified contract violation. No speculative features or blanket rewrite.

## Completed verification and review

- Full command: `node --check console.js`; `node --check probe/ui-check.js`; `node --test probe/regression-test.cjs probe/brain-check.cjs`.
- Latest full suite: 80 tests passed, zero failures, zero skips. Covers partial UTF-8 log writes, rollback tracking, stale reconciliation, concurrency, validation, template compatibility, flag protocol and native environment checks.
- Browser suite: 83 checks passed against a static page server with every API intercepted. Includes 320–1920 px, both themes, slow models, focused provider preservation, ongoing gap recovery, stale settings requests, authentication focus and post-write fresh snapshots.
- Final synthetic lookup benchmark: 4000 tasks, 5 warmup flushes, 30 measured iterations, disk calls stubbed. Idle flush: 38.461 → 0.061 ms; four active sessions: 38.149 → 0.340 ms. These are loop/lookup timings, not end-to-end disk or model latency.
- Factory Web prompt before rendering: 1287 → 975 characters (24.2% shorter); task facts appear once in the new factory envelope.
- Code review exposed and regression tests resolved retired-session deletion during rollback, queued deletion failures, concurrent board overwrite, partial-write duplication, customized legacy prompt fact loss, continuous SSE gap recovery, stale settings object replacement and focused model selection reset.

## Operational notes and limits

Reload the browser after restarting the console; newly dispatched sessions receive the updated factory prompts. Existing customized global templates retain their companion legacy category bodies, and existing sessions keep the prompt they already received.

No real model/session, desktop index, private task artifacts, WSL execution, production deploy, commit or push was performed. Files in `data/` and `tasks/` were not modified. Data/template migration runs at normal console startup and only replaces recognized factory text.

Disk I/O remains synchronous. A prolonged disk outage retains at most 4M characters per pending session; any discarded content is reported. An OS/process crash can still lose the unsaved window, and a disk failure that persists through shutdown cannot be repaired by an in-memory retry. Reconnection restores the latest 8000 characters from the snapshot; older gaps require the full log download. `FLAG:` is an Agent verification claim, not controller-side proof.
