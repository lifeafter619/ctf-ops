# Remote uploads and agent output

Goal: display one actionable flag result, deliver browser attachments to the selected remote project before reporting success, and distinguish subagent output. Preserve existing uncommitted work and user tasks.

Approach: reuse raw HTTP streaming, SSH/tar and Python standard libraries. Stage and hash files, atomically install verified remote bytes, skip unchanged transfers, and bound active uploads and SSH transfers. Keep main and child output identities separate without exposing reasoning or changing operator verdicts.

- [x] Reproduce duplicate accepted results in `probe/ui-output-check.cjs`; use one candidate/result component in `console.html`, with legacy-result fallback.
- [x] Add focused regressions in `probe/upload-test.cjs`: remote completion gate, failure, route changes, admission, interrupted HTTP uploads and upload/artifact ordering. Retain existing transport/backpressure regressions and add isolated Python checks for remote integrity, atomic replacement and unsafe paths.
- [x] Update `console.js` and `remote/attachments.py`: immediate remote synchronization, incremental transfer, bounded concurrency, idle timeouts, durable failure visibility and cleanup. Keep dispatch/feed synchronization as a final correctness check.
- [x] Verify installed desktop protocol locally; cover bridge/server/browser identity preservation and child-to-parent turn isolation.
- [x] Add persistent, keyboard-accessible panel resizing and accessible top-center notices; verify desktop/mobile layouts.
- [x] Fix startup error envelopes, overlapping probes and pending-state projection; render standalone remote rules with explicit task paths.
- [x] Run browser drag/drop, actual remote large-file transfer and synthetic concurrent-task load checks. Record measurements and limits in `docs/audit-2026-11-10-uploads.md`; update user/internals/remote docs.
- [x] Start the updated console and verify local and remote native readiness without model generation.

Validation uses temporary local/remote maintenance directories, synthetic attachments and existing native connections only. Do not send model prompts or inspect challenge histories. No claim of absolute reliability: report the actual tested sizes, concurrency, network coverage and remaining limitations.
