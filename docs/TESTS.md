# What the tests cover

`npm test` runs 87 tests in 8 files (Node's built-in runner, no network: Bitbucket and Forge storage are mocked).
Each row is something a judge can see in the demo, the README or the verdict feed, and the tests that pin it.

| What you see | Where | Tests |
|---|---|---|
| PR #1 pass, #2 held §2.1/§2.2, #3 held §3.4, #4 pass after a non-author approval | gate-demo, video, feed | [demo-prs.test.js](../test/demo-prs.test.js): all 3 (facts copied from the public API, policy copied from the demo repo) |
| The policy block in `MERGE-POLICY.md` parses; defaults when it is missing (reading it from the destination commit is not unit-tested) | README, settings page | policy.test.js: "policy block parsing and defaults", "info-string form and first-line comment form", "mini yaml handles quotes, comments and nested lists"; demo-prs.test.js: "gate-demo policy file parses" |
| §2.1 protected paths need a human approval | PR #2 | policy.test.js: "protected path is held without an approval and released with one", "directory globs and extension globs"; push12.test.js: "glob: \*\*/ matches any depth" |
| §2.2 major, added or removed dependencies need a human (npm, PyPI, Cargo, Go) | PR #2, #4 | policy.test.js: 17 tests by ecosystem (requirements, `package.json`, `pyproject.toml` PEP 621/735/Poetry, `Cargo.toml`, `go.mod`, unparsable files); push11.test.js and push12.test.js: setuptools dynamic files, renames, moved `pyproject.toml`, npm and Cargo ranges; push13.test.js, push15.test.js, push16.test.js: files moved or swapped between projects |
| §3.4 size limits | PR #3 | policy.test.js: "size limits"; demo-prs.test.js: "a non-author approval ... never the size limit" |
| §3.5 drafts are held | README | policy.test.js: "drafts are held" |
| §3.6 a non-author approval releases §2.1/§2.2 | PR #4 | demo-prs.test.js: "a non-author approval releases §2.1 and §2.2"; push16.test.js: approval revoked or granted without a new push (the author's own approval being ignored is not tested directly) |
| §4.1 Jira key in the branch or title, status when one is supplied | Explainer in Jira | policy.test.js: "jira rule: key presence and optional status", "jira key detection" |
| A held verdict's message cites its rules (`rules=[...]`) | merge-checks panel, card | policy.test.js: "verdict message cites rules" (one held message; a message past 1,800 characters is cut and can lose the `rules=` tail, the structured `rules` field keeps it) |
| A stored verdict names the commit it judged: after an unseen push the feed and agent answer held · §5.1, and a check whose re-read shows a new head, or fails, never passes | feed `headCommit` and `head` fields | [head-sha.test.js](../test/head-sha.test.js): all 13 (the card resolver calls the same `currentVerdict` but is not called in a test) |
| A slow check of an older snapshot never overwrites a newer verdict | card after rapid pushes or approvals | push13.test.js: "a check of an older snapshot that finishes last", "push14: old check reads, stalls, then writes after two newer ones"; push15.test.js: 429 retries, same `updated_on` ordering; push16.test.js: late approved response |
| `?jira=KAN-1` lists the pull requests of a work item whose latest stored verdict still carries that key | Explainer agent in Jira | push12.test.js: "feed ?jira=: updatedAt comes from the records returned", "a record re-linked to another work item"; push13.test.js: "PR re-linked ABC-1 -> ABC-2 -> no key" |

Unit tests exercise the evaluator and stored-verdict reads. They do not render UI Kit, test agent wording, or
exercise MCP transport. The Gate video shows the card, settings and an MCP call through the companion app. The
Explainer video shows Rovo chat in Jira.
