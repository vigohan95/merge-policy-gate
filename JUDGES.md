# Judge guide: Merge Policy Gate + Merge Gate Explainer

Two Forge apps, one evaluator. **Merge Policy Gate** is a Bitbucket Cloud custom merge check that reads `MERGE-POLICY.md`
from the destination branch and decides *pass* or *held*, citing rule numbers. **Merge Gate Explainer** is the Jira-side
Rovo agent that reads those verdicts, enriches them with the Teamwork Graph, and tells a developer or release manager
exactly what to do next. The split exists because a Forge app holds either Bitbucket workspace scopes or Jira site
scopes, never both.

I first tested the [demo repository](https://bitbucket.org/hanvigo-dev/gate-demo) and the Jira demo site in October 2026. I added the approval example below in December. The last section lists the evidence.

## One minute: the same pull request, held and then passed

Bitbucket hides the gate's cards when you're signed out.
[Watch pull request #4 go from HELD to PASS](https://youtu.be/KTduOmG2KX0?t=78) between 1:18 and 1:30. You can also
read the stored verdict without a Bitbucket login: open the `pr=4` JSON link under **Try it** on
[Devpost](https://devpost.com/software/merge-policy-gate) and look for `"allowed":true` and `"approvalsByOthers":1`.

[Pull request #4](https://bitbucket.org/hanvigo-dev/gate-demo/pull-requests/4) changes one line, `httpx` 0.27.0 to
1.0.0. The video shows the gate holding it under §2.2 with 0 approvals by others, a second account approving at 1:22
with no new push, and by 1:30 the card on the same pull request reading PASS with
`§3.6 1 approval(s) from reviewers other than the author`.

Both decisions are replayed offline from the facts of that pull request:

```
node --test --experimental-test-module-mocks --test-name-pattern="gate-demo PRs|a non-author approval releases" test/demo-prs.test.js
```

Run it from the repository root after `npm ci`. It needs Node 22.3 or newer; 22.2 rejects the flag.

## 10-minute path (no installation)

Signed out, Bitbucket shows the diff but not the cards in steps 1–3 (we saw them signed in as the workspace owner); the
same verdicts are readable as JSON in step 5 and on screen in the demo video.

1. Open https://bitbucket.org/hanvigo-dev/gate-demo/pull-requests/2 . The merge-checks card shows **held** with
   `§2.1 protected paths changed without a human approval: Dockerfile` and `§2.2 dependency changes need a human
   approval: httpx (major)`. The *Merge Policy Gate* card in the right sidebar lists each rule with HELD/OK, the reason,
   and the unblock step, plus facts (files, lines, approvals by others, Jira key) and the policy source.
2. Open pull request 3 (`feature/KAN-3-fixtures`, 520 lines): held under `§3.4 size limit exceeded: 520 lines / 1 files
   (max 400 / 20)`.
3. Open pull request 1 (merged): evaluated on merge, `allowed`, rules `§2.1 §2.2 §3.4 §3.5`.
4. Read https://bitbucket.org/hanvigo-dev/gate-demo/src/main/MERGE-POLICY.md : the YAML block is the whole policy. A pull
   request cannot loosen it because the gate reads the **destination** branch.
5. Read a verdict as JSON from the feed the Explainer uses (production web trigger, URL in the Devpost
   submission; it never changes Jira or Bitbucket, and `&live=1` results are kept apart from the merge check's stored
   verdict): `?workspace=hanvigo-dev&repository=gate-demo&pr=2`, or `?jira=KAN-3` for every evaluated pull request
   of a work item.

## Install it yourself (about 15 minutes)

Both apps are shared from the production environment; the installation links are on the Devpost submission page
(Distribution → Sharing links from the developer console).

### Merge Policy Gate (Bitbucket)

1. Use a **non-personal** Bitbucket workspace where you are admin (Forge apps cannot be installed on personal
   workspaces). Workspace settings → **Custom merge checks** must be enabled by a workspace admin.
2. Open the installation link, pick the workspace, accept scopes `read:pullrequest:bitbucket`,
   `read:repository:bitbucket`, `storage:app`. The app never writes to the repository.
3. In a repository: **Repository settings → Merge checks → Custom merge checks** → enable *Merge Policy Gate*. On
   Premium you can mark it *Required*; on Free and Standard it is advisory and still shows every verdict.
4. **Repository settings → Forge apps → Merge Policy Gate** opens the settings page: whether `MERGE-POLICY.md` exists on
   the default branch, the parsed rules, the starter file (copy it), and a *Dry-run* button for each of the first 20 open pull requests (the result is shown, not saved).
5. Commit the starter `MERGE-POLICY.md` to the default branch (the settings page shows it; the agent and the MCP tool
   return it too), then push any pull request. The verdict appears in the merge-checks card within ~20 s and in the
   *Merge Policy Gate* sidebar card.

Quick checks to try:

| Change | Expected verdict |
|---|---|
| touch `Dockerfile` or `bitbucket-pipelines.yml` without a second reviewer | held `§2.1` |
| bump a dependency's major version in `requirements.txt`, `pyproject.toml`, `package.json`, `go.mod` or `Cargo.toml` | held `§2.2`; patch/minor passes |
| more than 400 changed lines or 20 files | held `§3.4` |
| mark the pull request as draft (with `block_drafts: true`, the default) | held `§3.5` |
| a reviewer other than the author approves | the check re-runs on the review event; `§2.1`/`§2.2` release without a push |
| set `jira_required: true` and push a branch without a key | held `§4.1` |

### Merge Gate Explainer (Jira + Rovo)

1. Open the installation link from the Devpost page, pick a Jira site with Rovo enabled. The Explainer is in Marketplace
   review, and Forge turns off install links for an app once it is submitted there, so the link installs an unlisted
   copy, *Merge Gate Explainer judges* (app `065314e6-f0ea-4b6c-bd95-84d37f955d05`, the same verdict tools with our demo feed preset). Scopes: `storage:app`, `read:jira-work`, and the
   read-only Teamwork Graph scopes `read:graph:issue:jira`, `read:graph:issue-status:jira`,
   `read:graph:pull-request:external`, `read:graph:user:atlassian`.
2. Open Rovo chat, change agent → **Merge Gate Explainer**.
3. Nothing to connect: the judges copy is fixed to our production gate's feed, and that feed answers only about the
   public demo repository `hanvigo-dev/gate-demo`. (The listed app asks a Jira administrator to connect a feed URL
   once; a non-administrator is refused.)
4. Ask:
   - `Why is pull request 2 in hanvigo-dev/gate-demo held?` → live evaluation, rules, unblock steps. Start here: it
     works on any site, with no Bitbucket link or Jira work item needed. Expected: held `§2.1` and `§2.2`.
   - On our demo site I asked which pull requests held up KAN-3. [Watch the tool call](https://youtu.be/q_LmQi_5XvE?t=108).
     It checks Jira access as the caller, reads the issue status and linked pull requests from Teamwork Graph,
     then looks up the gate’s verdicts. [PR 3 exceeds the size limit](https://youtu.be/q_LmQi_5XvE?t=116).
     The Jira work item and its Bitbucket link belong to that site. On your site, ask
     `Why is pull request 3 in hanvigo-dev/gate-demo held?` to check the size rule directly.
     The tool can use the Jira REST status if the graph has none. With a known status it asks the gate
     to check up to five indexed pull requests again. If a recheck fails, the tool can show that pull request’s stored verdict.
     If it cannot read the list, it reports that the result is unknown.
   - `What does rule 2.2 mean?` / `Give me a starter MERGE-POLICY.md` → the *adopt-merge-policy* skill.
5. Optional: the Jira Automation template in `merge-gate-explainer/docs/AUTOMATION.md` comments on a work item when it
   is moved to a ready status, listing its pull requests' stored verdicts (one *Send web request* to the feed, no code).

### MCP (coding agents)

External MCP clients pick a site on the consent screen, and a Bitbucket workspace install cannot be picked, so the
MCP tools that work from Claude Code, Cursor or any other client are served by the companion Jira app, Merge Gate
Explainer (`rovo:mcp`, tools `explain-pull-request`, `stored-verdict`, `work-item-pull-requests`, `explain-rule`,
`policy-template`). They call this gate's verdict feed: `explain-pull-request` evaluates live and returns the result without storing it, `stored-verdict` returns what the merge check stored.

On your own Jira site: install the Explainer from the Devpost installation link (the judges copy, already wired to
the production feed), and turn on *Expose tools to MCP-compatible apps* under Atlassian Administration → Apps →
Sites → your site → Connected apps. Then:

```
claude mcp add --transport http merge-policy-gate https://mcp.atlassian.com/forge/065314e6-f0ea-4b6c-bd95-84d37f955d05
```

The video uses the listed app's endpoint (`3bf737b7-2d6f-4c7e-a8d5-93a66aef739c`) on our demo site. Run `/mcp`, sign
in, pick your site, and ask whether `hanvigo-dev/gate-demo` pull request 2 may merge. The feed reads
our public demo repository, so you need no Bitbucket setup for this step. The gate's own `rovo:mcp` module (four
tools) stays in the manifest for Rovo Studio agents on Bitbucket once Atlassian supports workspace installs there.
The demo video shows a live call from MCP Inspector.

## What is deliberately out of scope

- Required (blocking) checks on Free/Standard workspaces: a Bitbucket plan limit, stated on screen.
- Writing to Bitbucket or Jira: the gate only reads; the Explainer reads Jira and Bitbucket data and keeps only the feed URL in its own Forge storage; the Automation template comments through
  Jira's own action.

## Evidence

- `docs/DRILL-2026-10-29.md`: first live drill (PR 2 held §2.1/§2.2, PR 1 pass).
- PR 4 approval drill (2026-12-11): held §2.2 until a second workspace account approved it; the check re-ran on the
  review event and stored pass ("§2.2 dependency changes present but a human approval is present", "§3.6 1
  approval(s) from reviewers other than the author"), no new push. Shown in the demo video.
- `../merge-gate-explainer/docs/AUTOMATION.md`: Automation template and feed reference.
- Devpost gallery: screenshots of the merge-checks card, the sidebar card, the settings page with dry-run, the Rovo
  conversation on the demo site (connect, explain PR 2, KAN-3 via Teamwork Graph), and the MCP call from MCP Inspector.
- Tests: `npm test` in `merge-policy-gate` (policy parser, every rule, dependency classification, Jira key detection).
