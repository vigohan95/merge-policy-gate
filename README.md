# Merge Policy Gate

A Bitbucket Cloud custom merge check that holds a pull request until the repository's written policy holds,
and says exactly which rule it relied on. One file in the repository, `MERGE-POLICY.md`, is the contract;
the gate reads it from the **destination** branch, so a pull request cannot loosen the rules it is judged by.

```
Merge Policy Gate: held · §2.1 protected paths changed without a human approval: Dockerfile ·
§2.2 dependency changes need a human approval: httpx (major) · rules=[§2.1, §2.2, §3.4, §3.5] policy=MERGE-POLICY.md
```

Built on Forge for Codegeist 2026. Companion app: **Merge Gate Explainer**, a Rovo agent for Jira that reads
this gate's verdicts and explains them in plain words (a Forge app cannot hold Bitbucket workspace scopes and
Jira site scopes at once, so the agent is a second app; see [docs/DRILL-2026-10-29.md](docs/DRILL-2026-10-29.md)).

## See it without installing

The demo repository [hanvigo-dev/gate-demo](https://bitbucket.org/hanvigo-dev/gate-demo/pull-requests/?state=ALL) is
public and has the gate installed with its own [MERGE-POLICY.md](https://bitbucket.org/hanvigo-dev/gate-demo/src/main/MERGE-POLICY.md).
Signed out, you can read each pull request's diff and the policy file; the gate's card and the merge-checks panel do not
render signed out. The verdict itself is readable without signing in, as JSON from the verdict feed
(URL in the Devpost entry, see [JUDGES.md](JUDGES.md) step 5), and on screen in the demo video. Each pull request is one case:

| PR | Change | Verdict |
|---|---|---|
| [#1](https://bitbucket.org/hanvigo-dev/gate-demo/pull-requests/1) | `src/app.py` +4 −1 and one line in `docs/NOTES.md` | pass, merged (the negative control) |
| [#2](https://bitbucket.org/hanvigo-dev/gate-demo/pull-requests/2) | adds `Dockerfile`, `httpx` 0.27.0 → 1.0.0 | held · §2.1, §2.2 |
| [#3](https://bitbucket.org/hanvigo-dev/gate-demo/pull-requests/3) | one 520-line fixture file | held · §3.4 |
| [#4](https://bitbucket.org/hanvigo-dev/gate-demo/pull-requests/4) | only `httpx` 0.27.0 → 1.0.0 | pass after a non-author approval on 2026-12-11, no new push (held · §2.2 before) |

[test/demo-prs.test.js](test/demo-prs.test.js) replays these four pull requests offline (files, line counts and the
`requirements.txt` diff copied from the public API on 2026-12-06) against a copy of that policy file and checks the rules
each one breaks. A new commit on #2 or #4 triggers a re-evaluation on the new head; the stored verdict is updated when
that run's write succeeds. Newly stored verdicts carry the commit they judged (`headCommit` in the feed, from
2026-12-12); if the head has moved past it and the check has not run yet, the feed, the agent's last-verdict action and the card answer
`held · §5.1` instead of the old verdict. Older records have no commit; the feed says how they were matched in
`head.basis`, the card labels the oldest ones (matched by check time), and none of them releases a merge. The demo
video is on [YouTube](https://youtu.be/KTduOmG2KX0).

## What the gate checks

| Rule | Meaning | Default |
|---|---|---|
| §2.1 | Protected paths need a human approval | `Dockerfile`, `.dockerignore`, `bitbucket-pipelines.yml`, `.github/**`, `MERGE-POLICY.md`, `LICENSE` |
| §2.2 | Dependency files may change automatically only for patch or minor bumps; major, added, removed need a human | `requirements.txt`, `requirements-dev.txt`, `pyproject.toml` (PEP 621, PEP 735, Poetry), `package.json`, `go.mod`, `Cargo.toml` at the repository root; other paths can be listed in `dependency_files` |
| §3.4 | Size limits | 400 changed lines, 20 files |
| §3.5 | Drafts are held while `block_drafts` is on | on |
| §3.6 | A human approval is an *Approved* review from someone other than the author | 1 required to release §2.1/§2.2 |
| §4.1 | A Jira work item key (`KAN-12`) in the branch name or title | optional (`jira_required: false`) |
| §5.1 | Held when the gate cannot decide for the current head: an error, a stored verdict for an older commit, or a stored pass on a pull request that now has fewer non-author approvals than it recorded or has become a draft | always |

Stored policy verdicts include the evaluated rule IDs and the policy source. Long merge-check messages may be truncated.

## Install in five minutes

1. A workspace admin enables **Workspace settings → Workflow → Custom merge checks**, then installs the app on the
   workspace (`forge install --product bitbucket` while the app is in development, or from the Marketplace listing).
2. In the repository: **Repository settings → Workflow → Custom merge checks → Add check → Merge Policy Gate**,
   pick the branches. Tick *Required* on Premium plans to make a `held` verdict block the merge button; on Free and
   Standard the verdict shows on the merge-checks card and in the pull request's checks list.
3. Commit `MERGE-POLICY.md` to the default branch. Start from the template below or ask the Rovo agent for it.
   Without the file the defaults above apply and the verdict says `policy=default`.

### MERGE-POLICY.md

````markdown
# Merge policy

- §2.1 Protected paths are never merged without a human approval.
- §2.2 Dependency files may change automatically only for patch or minor bumps.
- §3.4 Size limits keep automatic merges reviewable.
- §3.5 Drafts do not merge while block_drafts is on.

```yaml
# merge-policy
protected_paths: ["Dockerfile", ".dockerignore", "bitbucket-pipelines.yml", ".github/**", "MERGE-POLICY.md", "LICENSE"]
dependency_files: ["requirements.txt", "requirements-dev.txt", "pyproject.toml", "package.json", "go.mod", "Cargo.toml"]
dependency_bumps:
  auto: ["patch", "minor"]
  human: ["major", "add", "remove"]
limits:
  max_changed_lines: 400
  max_changed_files: 20
block_drafts: true
human_approvals_required: 1
jira_allowed_statuses: []
jira_required: false
```
````

The block is parsed by a small, dependency-free YAML reader: scalars, inline lists, `- item` lists and one level
of `key: value` nesting. Nothing in the policy file is executed.

## Triggers

`on-code-pushed`, `on-reviewer-status-changed` (so an approval releases §2.1/§2.2 without a new push) and
`on-merge`. Bitbucket runs the check once per configured level and stores the result on the pull request.

## Agent and MCP

- **Actions** (`evaluate-pull-request`, `last-verdict`, `explain-rule`, `policy-template`) back the in-app
  `rovo:agent` and are declared as `rovo:mcp` tools. External MCP clients can only connect to apps installed on a
  site, so Claude Code and other clients reach the same verdicts through the companion Jira app's MCP server,
  `https://mcp.atlassian.com/forge/065314e6-f0ea-4b6c-bd95-84d37f955d05` for judges (the unlisted copy installed from Devpost, see
  [`JUDGES.md`](JUDGES.md)); the video was recorded with the listed app, `3bf737b7-2d6f-4c7e-a8d5-93a66aef739c`.
- **Verdict feed** (`webtrigger` `verdict-feed`): `GET …?workspace=<slug>&repository=<slug>&pr=<id>[&live=1]`
  returns the stored verdict, or evaluates now with `live=1`. The Jira-side Merge Gate Explainer reads this.
  The feed does not authenticate callers, so it only answers about repositories listed in the app's
  `FEED_PUBLIC_REPOS` variable that Bitbucket reports as public at request time (our production install:
  `hanvigo-dev/gate-demo`); anything else gets 403 and is left out of `?jira=` answers (see [`PRIVACY.md`](PRIVACY.md)).

  A ready-made skill file for coding agents (Claude Code, Codex and other MCP clients) lives in
  [`skills/merge-policy-gate/SKILL.md`](skills/merge-policy-gate/SKILL.md): when to call which tool, how to plan a
  change so it passes, and the rule catalogue. The judge guide is [`JUDGES.md`](JUDGES.md).

## Scopes

`read:pullrequest:bitbucket` (pull request, diffstat), `read:repository:bitbucket` (policy and dependency files
at the two commits), `storage:app` (last verdict per pull request). No write scopes: the gate never edits a
repository or a pull request.

## Development

```bash
npm install
npm test                 # node --test, 122 tests, no network
forge lint
forge deploy -e development
forge install --product bitbucket --site bitbucket.org/<workspace> -e development
forge webtrigger create -e development -f verdict-feed
```

`src/policy.js` is the evaluator (no Forge imports; unit-tested). `src/bitbucket.js` wraps the three REST calls.
`src/index.js` wires the merge check, the actions and the web trigger. [docs/TESTS.md](docs/TESTS.md) maps what a
judge sees in the demo to the tests that pin it.

## Limits, honestly

- Verdicts are only *Required* on Premium; elsewhere they are advisory but visible.
- The Jira status of the linked work item is not checked by the merge check itself (scope split above). A key in
  the branch or title is required only when `jira_required` is on; `jira_allowed_statuses` is checked only when the
  caller supplies a status (the Explainer's work item lookup does).
- Dependency bumps (§2.2) are read from `requirements*.txt` (PEP 508 lines), `package.json` (dependencies, dev,
  optional and peer), `pyproject.toml` (PEP 621 dependencies and extras, PEP 735 groups, Poetry tables including
  multiple-constraint arrays), `Cargo.toml` (dependency, dev, build, `target.<cfg>` and `[workspace.dependencies]`
  tables, parsed with a real TOML parser) and `go.mod` (`require`, `replace`, `exclude`). Each entry is compared
  where it is declared and under its environment marker, so a same-named optional, target or other-Python entry
  cannot mask a bump of the main one. The whole constraint is compared: raising only an upper bound by a major
  version is major, and a change of source (npm alias target, git ref, `package` rename, path to `workspace = true`,
  extras, a `replace` target, a `-r`/`-c`/`-e`/index option in requirements) needs a human. npm ranges are compared
  the way npm expands them (`^0.2` to `^0.3` is major, `1.x` and `1.*` are the same), Cargo the same way with only a
  bare version read as `^` (`1.*` to `1.0.*` is major), a range no version satisfies is major, and a Python `~=`
  keeps its precision (`~=1.2` to `~=1.2.0` is major). Two constraints on one package under one marker are both
  kept. setuptools `dynamic` dependency files are followed from a `pyproject.toml` the policy names by exact path
  (changed or not), one the pull request touches, and, when the policy lists a glob such as `**/pyproject.toml`
  (`**/` matches any depth, the root included), the one in the directory of each changed file or any parent
  directory. A pull request that edits only the referenced file is therefore read, with `./` and subdirectories
  resolved, renames matched by old and new path, and a moved `pyproject.toml` resolved against its old and new
  directory. A `pyproject.toml` elsewhere that points at a file through `../` must be listed by exact path. A
  dependency file the diff says exists but that cannot be read is `unparsable`. When the dynamic source is not a
  setuptools `file` (a build backend plugin, `setup.py`), a change to the parsed TOML of `pyproject.toml` (not to a
  comment) or to `setup.py`/`setup.cfg` next to it needs a human; other files such a backend reads are not followed.
  A dependency file or line that does not parse (an unpaired quote in `go.mod`, a `replace` without a version whose
  target is not a local path, a local-directory `replace` with a version) is reported as `unparsable` and always needs a human. Go pseudo-versions change their
  timestamp and commit on every snapshot, so a new snapshot is graded major: a conservative hold, not a semver claim.
  Out of scope: lock files, npm `overrides`, Cargo `[patch]`, and the `module`, `go`, `toolchain`, `tool`, `retract`,
  `godebug` and `ignore` lines of `go.mod`.
- The policy is read from the destination branch's head commit at evaluation time.
- When a `pyproject.toml` reads its dependencies from two files that both stay where they are, each file is
  compared on its own. Moving an unchanged line from one to the other shows up as a remove plus an add and is held:
  a false hold that a reviewer clears, never a missed bump.
- Verdicts moved from plain storage to an entity with a revision. During the deploy that switches them, an
  evaluation still running on the previous version can write a newer plain record after the new version has
  already read the old one, and the older verdict is kept until the next check of that pull request.
- The merge check re-reads the pull request before writing a verdict, and once more after storing a pass. Bitbucket
  reads and Forge storage writes are separate operations, so a push or review change can still land after the last
  read. Stored-verdict readers compare the recorded head commit, the non-author approval count, draft state and Jira
  key when the record has them. They cannot tell a reviewer swapped for another at the same count, and they do not
  re-read the policy: re-evaluate after the destination branch moves. If the gate cannot take back its own stored pass, that pass can stay in
  storage; the merge check itself still answers held.

MIT License.
