# Follow-up Reliability Improvements

**Goal:** Continue improving the existing operator workflow without changing the zero-dependency architecture or private runtime data.

## Scope

- `console.js` and `probe/regression-test.cjs`: delayed request bodies must not operate on deleted challenges/boards; old connectivity probes must not remove newer in-flight probes after restart; malformed model configuration must fail before mutation.
- `console.html` and `probe/ui-check.js`: a late task-edit response must not revert newer live status/flag/session data; failed state refresh must not keep continuation controls disabled; attachment and stop/delete actions must prevent duplicate requests.
- `feedChallenge` and its event handlers: a late RPC error must not undo output or tool events already observed; explicit session expiry still releases the turn slot.
- `README.md`: document the resulting behavior and safe regression command.

## Implementation

Use the existing VM protocol harness and intercepted browser fixtures. Establish focused failures first, fix shared code once, and run focused checks. Revalidate object identity immediately after reading request bodies. Compare the saved probe promise with the current map value before deleting it. Merge task-edit responses while preserving live fields changed since request start. Restore continuation controls in a `finally` path regardless of refresh success. Reuse `runAction` for asynchronous actions whose repeated invocation can delete a different attachment after array indexes shift.

## Verification

- [x] Add and run focused failing backend/browser tests.
- [x] Implement the smallest complete fixes and pass those tests.
- [x] Run full backend/brain and browser suites, syntax checks, and `git diff --check`.
- [x] Review the connected changes and record verified results and remaining limits.

No real models, desktop index mutations, private task artifacts, WSL, dependency installation, or runtime-data edits are needed.

## Verification results

- `node --check console.js` and `node --check probe/ui-check.js`: passed.
- `node --test probe/regression-test.cjs probe/brain-check.cjs`: 88 passed, zero failures or skips.
- `probe/ui-check.js`: 88 browser checks passed with all APIs intercepted, including both themes and 320–1920 px layouts.
- New backend cases demonstrate stale probe isolation, deleted-object request rejection, invalid configuration rejection, canonical remaining attachment indexes, and late send errors preserving observed service state while expired sessions close their turn slot.
- New browser cases demonstrate late edit response protection, control recovery after failed state fetch, per-task attachment deletion serialization, and immediate attachment-index updates when the follow-up read fails.
- The new backend changes received targeted read-only review with no remaining findings. Frontend changes were checked against their connected handlers and the browser regressions.

The static fixture server was stopped after verification. No real model calls, desktop-index edits, private task-artifact reads, runtime-data changes, WSL execution, commits or pushes were performed. These tests do not establish real-model or desktop integration behavior under production load. RPC timeouts with observed service activity preserve the current state and do not automatically resend the content.
