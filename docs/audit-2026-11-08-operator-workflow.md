# Operator workflow verification — 2026-11-08

## Delivered behavior

Fresh dispatches now require initial inexpensive probes and an explicit research decision. Worthwhile research goes to at most one child using available Exa/Context7 or other configured MCP tools, while the parent continues solving. Default, custom and remote dispatch prompts are covered by regression tests.

The top workspace switch separates fast intake from categorized existing tasks. Successful start or queue admission reveals the task; upload/start failures retain drafts and reuse the created task. Keyboard entry, preserved model/project choices, candidate verdict buttons and uncertain-delivery actions have browser coverage. Delayed verdict/action replies cannot overwrite a newer session.

Default execution uses the desktop host's native sessions and account model services. Flag output creates candidates; only operator acceptance marks solved. Followup receipt reconciliation, explicit retry, stop/reconnect and active solve timing are covered. The current host's legacy message reader rejects newer CLI fields, so history and receipt checks use its V4 conversation rows.

## Evidence

| Check | Result |
| --- | --- |
| Node regression + brain + desktop client | 389 passed; 1 opt-in live remote test skipped |
| Python SSH bridge contracts | 22 passed |
| Browser suite | 264 passed; no uncaught page exceptions |
| Memory retention | All 9 bounded-buffer checks passed |
| Native title pending | Create + dispatch + state completed in 32 ms in an isolated HTTP fixture; no SQLite backup on native path |
| Real desktop model | Start Plan / GLM-5.3-Flash completed isolated terminal-tool turns and streamed the requested reply |
| Native recovery | User receipt, assistant text and tool results recovered through a fresh connection; native resume/ensureReady returned without error |
| Console startup | Port 7891 serves the new workspace UI; native desktop connected and Start Plan exposed through the model API; startup error log empty |

Reproducible commands are in README. `probe/native-session-check.cjs` uses a real model turn in `output/native-check-*`, checks exact input and terminal output, resumes through a fresh connection and compares the recovered history. It must run without the console because both install the same renderer bridge. Generated screenshots, fixture workspaces and reports stay under ignored `output/`.

## Limits

Real remote model/tool replay remains untested in this continuation. The old five-second stall was not reproduced on user data; the measured responsiveness result applies to the native path and isolated HTTP fixture. The bridge depends on internal services of the installed desktop version; upgrades can require adaptation. No challenge artifacts, unrelated memory edits or generated Python caches are included in the commit.
