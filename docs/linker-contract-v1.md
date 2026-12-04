# Linker v1 local compatibility profile

This document fixes the existing CTF OPS Linker business contract at `1.0`. It is independent of the MCP protocol version. Reference implementation: `linkers/ctf-linker.cjs`; portable examples: `linkers/fixtures/v1.json`; executable checks: `linkers/check.cjs`.

## Transport and discovery

The local checker requires MCP `2025-11-25` over stdio. It sends `initialize`, validates the negotiated version and tools capability, then sends `notifications/initialized`. Tool discovery follows `tools/list.nextCursor` until absent. Duplicate tool names fail. Every tool has an object input schema. The checker validates the named parameters below, not the entire JSON Schema language. Other tool names and optional extension fields are permitted.

Tool data is either one text block containing JSON, or an object `structuredContent` with the same JSON serialized in one text block. An MCP error or `isError:true` fails the current check. Raw server diagnostics are not copied into the report.

Protocol references (checked 2026-11-27): [MCP lifecycle, 2025-11-25](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle), [MCP tools, 2025-11-25](https://modelcontextprotocol.io/specification/2025-11-25/server/tools). This profile does not claim support for the newer handshake-free protocol.

## Capabilities

`get_capabilities({})` returns:

- `linkerContract: "1.0"`, `configured: true`, nonempty `platform`, HTTP(S) `instance` without credentials/query/fragment; `game` is a string or `null`.
- `capabilities.listChallenges: true`, boolean `submitFlag`. Read-only collectors declare `submitFlag:false` and `submissionQuery:false`; a submit tool is required only when `submitFlag:true`.
- Booleans: `challengeDetail`, `submissionQuery`, `dynamicTargets`. Optional booleans `paginatedChallenges` and `unsolvedFilter` default to unsupported when omitted.
- `attachments` is `"local-path"` or `false`; local paths require `challengeDetail:true` and an absolute `staging` path on this host.

An unconfigured server may return `configured:false` and `problem`; the checker fails before accessing the platform. Configuration secrets belong in the server environment, never tool parameters or responses.

## Tools and challenge records

| Tool | Required input schema | Result |
|---|---|---|
| `get_capabilities` | object, no required arguments | capability object above |
| `list_challenges` | optional boolean `details`, `unsolvedOnly` | array of summaries; old callers retain this contract |
| `submit_flag` | required string `id`, `flag`; tool required only when `submitFlag` | submission result below |
| `get_challenge` | required string `id`; required when `challengeDetail` | full challenge |
| `list_challenges_page` | optional integer `limit`, string `cursor`, string `category`, boolean `details`, `unsolvedOnly`; required when `paginatedChallenges` | `{challenges,total,nextCursor}` |
| `get_submission` | required string `id`, `submissionId`; required when `submissionQuery` | submission result |

A summary has nonempty string `id`, `platformId`, `title`, and string `category`. `platformId` is at most 200 characters and identifies the platform instance, deployment path, optional competition, and challenge. Both IDs are unique within a list and stable on repeated reads. If present, `solved` and `dynamic` are booleans, `score` is a finite number, `desc` and `target` are strings, `hints` and `attachmentErrors` are string arrays. `error` is a string indicating a failed detail lookup.

A full detail additionally requires `desc`, `target` and `attachments`. With `attachments:"local-path"`, each attachment is an absolute readable regular-file path on the same host. Without attachment support, the array must be empty. `id` and `platformId` must match the requested summary. Partial errors are valid service results but fail the optional detail check: a successful compatibility report must not hide unavailable files.

Pagination uses a limit of 1–100, default 20. Filtering occurs before pagination and details. `category` matches the complete name after trimming and case folding. Unsupported `unsolvedOnly:true` must fail, rather than treating unknown state as unsolved. `total` is the filtered count; each page has at most `limit` entries. `nextCursor` is a nonempty string until the final page, where it is `null`; an empty page cannot claim a successor. Source/filter/selected-ID changes invalidate a cursor. For an unchanged list, concatenated pages equal the original ordered IDs. Content may change while identity stays stable. See `docs/linkers.md` for restart and error recovery.

## Submission results

Optional collection extensions in the reference implementation: `metadataOnly:true` permits `downloadAttachments:false` on list/detail tools; `preparation:true` describes readiness metadata, not permission to run. Detail records may include `attachmentLinks:[{name,url}]`, `cloudDrives:[url]` and `preparation:{materials,target,allowPartial,sourceUrl?}`. Materials are `unknown/none/required/ready`; target has independent `kind:unknown/none/static/dynamic`, `state:unknown/stopped/starting/running/expired`, and optional epoch-millisecond `expiresAt`. `dynamicTargets:false` means the collector cannot create instances; it can still report a dynamic target. These extension fields are optional for v1 compatibility; the console validates them on import. See [the collection workflow](linker-preparation.md).

`status` is one of `correct`, `incorrect`, `already_solved`, `rate_limited`, `pending`, `unknown`, `error`. Optional `message` is a string, `cached` is boolean, `retryAfter` is a positive finite number of seconds, and `submissionId` is a nonempty string. With submission queries, `pending` requires `submissionId` so the Host can reconcile it.

Only `correct` and `incorrect` judge the submitted candidate. `already_solved` describes the team's earlier state; `unknown` means acceptance is unclear. Neither permits a guessed verdict or automatic resubmission. Preserve candidate text exactly. Linker restarts must not cause a Host to resubmit an unknown result merely because an in-memory cache was lost.

The checker validates these result shapes against offline examples only. It never sends candidate flags and does not certify a real platform's verdict semantics, rate limits or authentication policy.

## What passing means

The checker verifies declarations, current list identity, complete unfiltered pagination when offered, and a second list read. `--details` adds a single full-detail and local-file accessibility check. It does not test every category/solved filter, every attachment, credential leakage in arbitrary extension fields, cross-restart persistence, real model/Host behavior, dynamic targets or submission side effects. An empty list cannot establish detail or per-item identity behavior. Reports explicitly include these limits.

Any list change, cap, timeout, malformed result or incomplete page chain fails with a nonzero exit; rerun against a quiet fixture or stable competition. The 8 MiB frame and outgoing queue / 10,000 summary / 1,000 tool limits are checker resource limits, not limits imposed on extension authors' platforms.
