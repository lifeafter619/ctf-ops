# Regex containment verification plan

**Goal:** Close the confirmed custom-regex hang without removing supported regex syntax or slowing the default streaming path. Existing audit/fix/commit authorization applies.

**Design:** Retain synchronous candidate ordering. Built-in rules and escaped format templates use the existing fast path; arbitrary patterns run only inside fixed trusted Node VM code with a 25 ms budget per rule. Separate budgets preserve other rules in the same feed after a timeout; up to 17 different pathological configured rules can consume 425 ms plus runtime overhead on first encounter. A timed-out pattern stays disabled across sessions until matching configuration changes or the process restarts, and state exposes a visible warning. Regex input is data, never interpolated JavaScript. Browser arbitrary highlighting runs in a single bounded Worker with deadline and stale-result guards; raw text stays readable immediately. Default highlighting stays synchronous. VM and Worker are standard platform features, no dependency.

**Alternatives:** Rejecting rich regex syntax breaks existing configuration; an asynchronous server worker changes candidate/turn ordering. Use bounded synchronous custom scans on the server and asynchronous presentation-only highlighting in the browser.

- [x] Add isolated regressions for pathological patterns, ordinary patterns, cross-chunk matching, warnings, config recovery, browser responsiveness, stale results and bounded queues.
- [x] Implement in `console.js` and `console.html`; update affected memory/browser harnesses only as required.
- [x] Run Node/browser/Python/memory checks; compare synthetic streaming and send overhead with `1a9c582`.
- [x] Obtain independent patch review, document exact limits, and commit verified changes.

**Live boundary:** Read-only probe still finds `127.0.0.1:9231` refused. Do not restart running native sessions. Real desktop/SSH performance remains unverified.

**Independent review:** Removed an unnecessary 256-match scan cutoff and preserved follow-to-bottom after asynchronous mark reflow. A 257-match fixture and browser follow/paused regressions cover both. Reviewer verified the scrolling regression fails with only its fix removed and passes with the fix restored. Updated the load benchmark to select POST-state support from each baseline's actual route, avoiding a legacy-only assumption when comparing modern commits.
