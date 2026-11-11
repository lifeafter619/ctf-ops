# Resumable concurrent attachments

Goal: resume verified browser chunks and interrupted SSH transfers, with bounded concurrency and no premature dispatch or success.

Architecture: 8 MiB SHA-256 chunks identify each file. Persist manifests separately and stage bytes beside the final task file. One writer per manifest, one unfinished manifest per case-folded destination; bounded active requests, sessions and reserved bytes. Keep active-operation promises separate from persistent pending state. Remote partial files use OS locks, prefix verification and atomic replacement. Browser workers hash bounded chunks and four file workers transfer concurrently; SSH has two slots per executor.

- [x] Add failing store/protocol tests: restart, lost acknowledgement, corruption, cancellation, destination conflict, empty file and parallel files.
- [x] Implement `upload-store.cjs`, integrate routes/guards/state in `console.js`, retain raw upload compatibility.
- [x] Add remote interrupted-transfer tests; implement locked prefix resume in `remote/attachments.py` and selective sync in `console.js`.
- [x] Implement browser hashing/retry/resume, parallel batches and persistent pending/cancel UI in `console.html`; adapt fixtures.
- [x] Independent connected-code review, full regression and real remote interrupted/large/concurrent transfer checks.
- [x] Update audit/docs with measurements and limits.
- [ ] Activate only while console is idle. Automatic approval review rejected the restart command with `blocked by policy`; existing PID 29292 remains running the prior backend. Manual console restart is required.

No model prompts, historical task inspection, global configuration changes or new dependencies. Maintenance fixtures only. Pending partials are retained for explicit resume/cancel; admission limits prevent unbounded accumulation. A page reload requires selecting the same local file again.
