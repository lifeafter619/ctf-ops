# Linux hosts and Windows release readiness

User approved the settings-based host pool on 2026-12-03 and extended it to per-board/per-challenge assignments, SSH health checks, and OS detection.

## Design

- Keep the native zcode session on its selected project. Linux machines are optional tools described in the prompt, separate from existing remote executors.
- Store a host pool in local config. Import explicit SSH aliases from the current user's config; never import credentials or execute config during discovery. Preserve SSH alias semantics at connection time.
- Resolve assignments in this order: explicit challenge list, board list, global defaults. Null/absent inherits; an empty list explicitly selects no hosts. Include all selected enabled hosts in the dispatch preview and actual prompt.
- Add a connection check for saved hosts. Use fixed read-only SSH commands, batch authentication, normal host-key validation, a time limit and bounded output. Report connection and OS detection separately, invalidate stale results when connection details change, and retain timestamps. Offer editable Ubuntu/Kali/Debian/Fedora/Arch presets.
- Reuse existing settings/card/form styles and autosave; expose the same configuration and challenge fields through MCP.
- Remove machine-specific installation defaults. Discover zcode from explicit CLI/executable path, saved config, running processes and normal install locations; provide an interactive file fallback and a non-launching check mode. Check Node >=24 before startup.
- Rewrite the README around a fresh Windows install, first launch, model selection, optional SSH and troubleshooting. Document zero runtime npm dependencies, optional developer test tools and remaining desktop-version compatibility limits.

## Implementation plan

- [x] Add meaningful failing tests for SSH alias discovery, validation, assignment precedence, safe command generation, health parsing and stale probe handling.
- [x] Add a small server fragment/module for host helpers; wire config, boards, challenges, prompt rendering and MCP.
- [x] Add host settings, defaults/board assignments and per-challenge/composer selection. Add browser coverage using the existing isolated UI harness.
- [x] Add launcher tests for custom paths, fresh config, Node checks and non-launching diagnostics; implement discovery and preserve restart/error handling.
- [x] Write installation/usage docs and portable Windows CI. Check the tracked release tree for local paths and accidental runtime files without reading challenge directories.
- [x] Run offline regressions, targeted browser checks and clean-export startup checks; review changes before completion.

## Verification boundaries

Use temporary directories, fake SSH/desktop processes and isolated servers. Do not send real model requests or probe user hosts automatically. Actual clean-machine and real SSH compatibility require a separate real environment; distinguish simulated checks from those validations.

## Completion evidence

- 2026-12-03: 645 offline tests, 627 browser assertions and 30 Python bridge tests passed.
- Review findings resolved: cross-render save queue, server and client stale-probe handling, composer retry assignments, and failed-deletion rollback across drawer renders.
- User chose MIT. Added LICENSE and documented `ctf-ops` as the recommended repository name.
- See [release readiness](../../release-readiness.md) for the exact verification scope and remaining real-machine acceptance steps.
