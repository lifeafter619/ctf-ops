# Linker collection and dispatch implementation plan

**Goal:** Import challenges through protocol or browser collection, require human handling for cloud drives, analyze available attachments while dynamic targets are unavailable, and approve deterministic local/remote execution.

**Architecture:** Preserve existing challenge/session status and add optional preparation metadata for imported challenges. A small pure module validates requirements, detects drive URLs, computes readiness and approval fingerprints. Server code owns approvals and scheduling. Browser collection only writes drafts and cannot approve or dispatch. Existing manually entered challenges remain compatible. Reuse streaming uploads, MCP, executor pools and existing session continuation.

**Scope:** Work only on `feat/agent-plugins-and-ctf-linkers`, merge `main` into it. Native Windows. No live contest credentials or model calls are required for fixtures. Cloud drive authentication/download and dynamic instance creation remain manual; synchronize instance state/address afterward. Do not change the main branch or local user configuration.

## Tasks and checks

- [x] Merge main; resolve README, Linux prompt imports, and test-runner conflicts; run complete offline baseline before commit.
- [x] Add `challenge-preparation.cjs` and `probe/preparation-test.cjs`. Test bounded domain-based cloud-drive detection, strict input validation, unknown requirements, independent target kind/state, expiry, attachment-only vs full phase, approvals and deterministic routes. Keep computation linear and bounded; no repeated disk or network checks in status rendering.
- [x] Integrate persistence/import/update in `server/core.js`, `server/http.js`, `server/routes-challenges.js`, `mcp-server.cjs`; extend Linker capabilities/fixtures/contract while preserving v1 clients. Protocol import supports metadata-only collection; idempotent synchronization must preserve manual data and invalidate approvals only when execution inputs change.
- [x] Add shared preparation checks in dispatch, session continuation and queue activation. Bind human approval to inputs, phase and executor; recheck after async work and before dispatch. Existing session receives phase/target update; repeated sync cannot redispatch. Attachment analysis must finish idle without claiming solved or occupying a slot. Explicit full/analysis approval, batch approval, and default/board/contest routing.
- [x] Add card preparation controls, external attachment links, material confirmation, target kind/state/expiry and approval/start actions. Add route settings using existing UI patterns. Preserve accessibility and unknown/manual overrides. Add UI regression cases.
- [x] Build `browser-linker/` extension: user-authorized page extraction, per-origin selector profile, preview and draft import, ordinary authenticated attachment fetch/upload with bounded chunks; cloud drives always manual. Connect to console through narrowly scoped token pairing and bounded Agent browser commands. Never expose console token to a page or accept arbitrary executable page instructions. Persist only configuration, not page snapshots/files. Add fixture browser tests and usage documentation.
- [x] Audit repository entry points/auth/persistence/transfers/scheduling/MCP/UI/providers and new workflows. Fix demonstrated bugs with regressions, review new code with one independent reviewer, and document actual coverage/limits.
- [x] Run all offline tests, Python bridge checks, browser suites, new extension E2E and preparation throughput/heap checks; run existing memory/load/UI performance probes. Record results, resource bounds and unverified real-platform assumptions in docs.

## Acceptance matrix

| Scenario | Expected |
| --- | --- |
| Known drive URL, missing required material | Draft waits for human; no automatic drive download |
| Dynamic target stopped, readable attachments | Human may approve analysis; no target access promised |
| Dynamic target stopped, black-box challenge | No solver session, queue or slot |
| Pure-text challenge explicitly has no requirements | Full phase available |
| Unknown requirements | Needs review; never guessed ready |
| Instance ready after analysis | Approve full phase and continue existing session |
| Expired/changed instance while queued | Recheck prevents stale target execution |
| Repeated import or repeated approval request | No duplicate challenge/session |
| Content/files/route change after approval | Approval invalidated |
| Remote route unavailable | Wait/error, no silent local fallback |
| Browser import | Draft only; source identity stable; secrets remain outside page |
| Restart | Preparation, route, human confirmation survive; no unintended automatic replay |

## Validation commands

`node probe/run-tests.cjs`; `python -I -B probe/zcode-bridge-check.py`; `node probe/ui-check-run.cjs`; `node --expose-gc probe/memory-check.cjs`; `node probe/load-check.cjs`; dedicated preparation and extension checks. Use isolated temporary directories and fixture services; do not read user challenge data. No new runtime dependency.

## Decisions

- User approved the design and autonomous implementation on 2026-12-04; no additional design or execution approval is needed.
- Continue in the existing feature branch/workspace, consistent with the user's earlier request to consolidate worktrees.
- Benchmarks establish measured behavior on this machine, not a claim of globally optimal performance or certification of arbitrary contest sites.

## Completion evidence

Implementation, independent review, regression coverage and resource measurements are recorded in `docs/linker-validation-2026-12-04.md`. Usage and platform-specific limits are in `docs/linker-preparation.md`. Real contest credentials, live models and real SSH executors were not used; those external integration boundaries remain explicit.
