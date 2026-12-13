// Merge Policy Gate: one evaluator, three surfaces.
//   1. bitbucket:mergeCheck  -> run()            blocks or passes a pull request
//   2. Rovo agent actions    -> evaluatePullRequest(), explainRule(), policyTemplate(), lastVerdict()
//   3. rovo:mcp              -> the same actions exposed as tools to other agents
import { kvs, Filter, FilterConditions } from "@forge/kvs";
import { parsePolicy, evaluate, verdictMessage, dependencyChanges, findJiraKey, RULES, DEFAULT_POLICY } from "./policy.js";
import { getPullRequest, getDiffstat, getFileAt, getRepository, summarize } from "./bitbucket.js";

const POLICY_PATH = "MERGE-POLICY.md";

/** Evaluate a pull request end to end. Returns { decision, facts, policySource, message }. */
export async function evaluatePR(workspace, repo, prId, opts = {}) {
  const startedAt = new Date().toISOString();
  const pr = await getPullRequest(workspace, repo, prId);
  // When this check saw the pull request. Two checks of one snapshot (same updated_on, say an approval that did not
  // move it) are ordered by this, not by which started first: the one that read later saw the newer state.
  const readAt = new Date().toISOString();
  const diffstat = await getDiffstat(workspace, repo, prId);
  const facts = summarize(pr, diffstat);
  // Verdicts are keyed by the repository's slug path (workspace/repo), which is stable whether the caller
  // passed UUIDs (the merge-check event) or slugs (the agent, the MCP tools, the verdict feed).
  const fullName = String(pr.destination?.repository?.full_name || `${decodeURIComponent(workspace)}/${decodeURIComponent(repo)}`).toLowerCase();

  // The policy is read from the destination branch, so a pull request cannot loosen the rules it is judged by.
  const policyText = facts.destinationCommit ? await getFileAt(workspace, repo, facts.destinationCommit, POLICY_PATH) : null;
  const { policy, source } = parsePolicy(policyText);

  // Dependency bumps: dependency files, and the files listed pyproject.toml files take dynamic dependencies from,
  // compared between the destination commit (old path) and the source commit (new path). See dependencyChanges.
  const depChanges = await dependencyChanges(policy, diffstat, (side, path) => {
    const commit = side === "old" ? facts.destinationCommit : facts.sourceCommit;
    return commit ? getFileAt(workspace, repo, commit, path) : null;
  });

  // Linked Jira work item key from the branch name or the title. A Bitbucket-scoped Forge app cannot also
  // hold Jira site scopes, so the status check (jira_allowed_statuses) runs only when a status is supplied
  // by the caller (the MCP tool, the agent action and the verdict feed accept `jiraStatus`; the Jira-side
  // explainer app reads it from the Teamwork Graph); the merge check itself enforces key presence (jira_required).
  const jiraKey = findJiraKey(facts.sourceBranch, facts.title);
  const jiraStatus = opts.jiraStatus ? String(opts.jiraStatus) : null;
  const jira = jiraKey ? { key: jiraKey, found: true, status: jiraStatus } : null;

  const decision = evaluate(policy, { ...facts, dependencyChanges: depChanges, jira });
  const message = verdictMessage(decision, source);
  const record = {
    workspace: fullName.split("/")[0],
    repo: fullName.split("/")[1],
    prId: Number(prId),
    title: facts.title,
    allowed: decision.allowed,
    violated: decision.violated,
    satisfied: decision.satisfied,
    reasons: decision.reasons,
    rules: decision.rules,
    policySource: source,
    facts: { changedFiles: facts.changedFiles.length, changedLines: facts.changedLines, approvalsByOthers: facts.approvalsByOthers, draft: facts.draft, jira },
    evaluatedAt: new Date().toISOString(),
    // Which snapshot of the pull request this verdict is about, so a slower check of an older snapshot (say,
    // before the title moved it from ABC-1 to ABC-2) cannot overwrite a newer one when it finishes last.
    prUpdatedOn: pr.updated_on || null,
    // The commit judged. A stored verdict only stands for the pull request while its head is still this commit.
    headCommit: facts.sourceCommit || null,
    baseCommit: facts.destinationCommit || null,
    startedAt,
    readAt,
  };
  // Only the merge check (run) stores a verdict. Every other caller (agent actions, MCP tools, the feed with
  // live=1, the Re-evaluate and Dry-run buttons) gets the fresh result back and no verdict is written (the card may still cache the repo uuid map), so the
  // GET-declared actions stay reads and stored-verdict keeps meaning "what the merge check decided".
  if (opts.live) return { decision, facts, policySource: source, message, record };
  const key = verdictKey(fullName, prId);
  // A response can arrive late with the same updated_on as a newer one (an approval revoked without moving it), so
  // the pull request is read again before each write attempt; if what the verdict rests on changed, it is not written.
  // A re-read that shows a change, fails, or has no usable head commit means this check cannot speak for the current
  // head (moved). A confirmed re-read moves readAt forward: the verdict is now known to describe that later moment,
  // so a check that confirmed after it (say, after an approval was revoked) outranks it.
  let moved = false;
  const unchanged = async () => {
    try {
      const now = summarize(await getPullRequest(workspace, repo, prId), []);
      return isCommit(now.sourceCommit) && sameSnapshot(facts, now);
    } catch {
      return false;
    }
  };
  const stillCurrent = async () => {
    const same = await unchanged();
    moved = !same;
    if (same) record.readAt = new Date().toISOString();
    return same;
  };
  const store = verdictStore(key);
  const kept = await storeNewest(store, record, stillCurrent).catch((e) => {
    console.error("verdict store failed", e);
    return null;
  });
  if (kept === null) {
    // The store is down. The gate still answers from its own evaluation, but a pass only after one more re-read.
    if (decision.allowed && !(await stillCurrent())) return { decision, facts, policySource: source, message, record, stale: true, moved: true, current: null };
    return { decision, facts, policySource: source, message, record };
  }
  if (kept === false) {
    const current = await readVerdict(key).catch(() => null);
    return { decision, facts, policySource: source, message, record, stale: true, moved, current };
  }
  // Remember uuid -> slugs so the pull-request card (which only sees the repository UUID) can find this repo.
  const repoUuid = pr.destination?.repository?.uuid;
  if (repoUuid) {
    await kvs.set(`repo:${String(repoUuid).replace(/[{}]/g, "")}`, { fullName, workspace: fullName.split("/")[0], repo: fullName.split("/")[1] }).catch(() => {});
  }
  // Index by Jira key so "which pull requests of KAN-3 are held?" is one lookup (feed ?jira=KAN-3, the explainer
  // agent, Jira Automation). The index holds pointers only; the verdict record stays the single source of truth.
  if (jiraKey) await indexByJira(jiraKey, fullName, prId, record).catch((e) => console.error("jira index failed", e));
  // A successful write says nothing about the pull request after the last re-read: an approval revoked or a push
  // during the write (or while the index was updated) leaves this pass behind. One more read after all of it; if the
  // pull request changed, the pass is taken back from storage and the check holds. This narrows the window and cannot
  // close it, since Bitbucket and Forge storage are two systems; readers also compare approvals (bindToHead).
  if (decision.allowed && !(await unchanged())) {
    await withdraw(store, record);
    const current = await readVerdict(key).catch(() => null);
    return { decision, facts, policySource: source, message, record, stale: true, moved: true, current };
  }
  return { decision, facts, policySource: source, message, record };
}

// Replace this check's own pass with a §5.1 hold, only while it is still the stored revision: a verdict another check
// wrote since is newer and stays. If this write fails the pass stays stored; readers still hold it once the head or
// the approvals it counted have changed.
async function withdraw(store, record) {
  if (!store.wrote) return;
  const held = {
    ...record,
    allowed: false,
    violated: ["§5.1"],
    satisfied: [],
    rules: ["§5.1"],
    reasons: ["§5.1 the gate could not confirm the pull request was unchanged after this pass was stored. Run the check again."],
    staleVerdict: { allowed: record.allowed, rules: record.rules, violated: record.violated, evaluatedAt: record.evaluatedAt },
  };
  // One retry on a 429, still conditional on this check's own revision; a failed condition means a newer verdict is there.
  const rev = store.wrote;
  const row = { rev: rev + 1, order: verdictOrder(held), record: held };
  for (let i = 0; i < 2; i++) {
    try {
      return await store.replace(row, rev);
    } catch (e) {
      if (i === 0 && rateLimited(e)) {
        await new Promise((r) => setTimeout(r, 100));
        continue;
      }
      if (e?.code !== "CONDITION_FAILED") console.error("verdict withdraw failed", e);
      return;
    }
  }
}

function rateLimited(e) {
  // @forge/kvs keeps the HTTP status in responseDetails, and its code can be one that does not name the limit.
  return e?.status === 429 || e?.responseDetails?.status === 429 || /429|TOO_MANY_REQUESTS|RATE_LIMIT/i.test(`${e?.code || ""} ${e?.message || ""}`);
}

function jiraKeyIndex(key) {
  return `jira:${String(key).toUpperCase()}`;
}
async function indexByJira(key, fullName, prId, record) {
  // A failed read throws: writing a fresh index over it would drop every other pull request of this work item.
  const idx = (await kvs.get(jiraKeyIndex(key))) || { key: String(key).toUpperCase(), pullRequests: {} };
  idx.pullRequests[`${fullName}#${Number(prId)}`] = {
    workspace: fullName.split("/")[0],
    repo: fullName.split("/")[1],
    prId: Number(prId),
    title: record.title,
    allowed: record.allowed,
    violated: record.violated,
    evaluatedAt: record.evaluatedAt,
  };
  idx.updatedAt = record.evaluatedAt;
  await kvs.set(jiraKeyIndex(key), idx);
}

/** Every pull request the gate has evaluated for a Jira work item, newest first, with its stored verdict. */
export async function pullRequestsForJira(key) {
  // A failed index read throws instead of looking like "no pull requests"; the feed answers 502.
  const idx = await kvs.get(jiraKeyIndex(key));
  if (!idx) return { key: String(key).toUpperCase(), pullRequests: [] };
  const entries = Object.values(idx.pullRequests || {}).sort((a, b) => String(b.evaluatedAt).localeCompare(String(a.evaluatedAt)));
  const pullRequests = [];
  for (const e of entries) {
    const rec = await readVerdict(verdictKey(`${e.workspace}/${e.repo}`, e.prId));
    // The index only grows, so a pull request re-linked to another work item still has an entry here; the current
    // record decides whether it belongs to this key.
    if (!belongsTo(rec, idx.key)) continue;
    pullRequests.push(rec);
  }
  return { key: idx.key, updatedAt: idx.updatedAt, pullRequests };
}

// Forge KVS keys allow letters, digits, ':', '.', '_', '-', '#' and spaces (no '/'), so the slug path is joined with ':'.
export function verdictKey(fullName, prId) {
  return `verdict:${String(fullName).toLowerCase().replace("/", ":")}:${Number(prId)}`;
}
function slugKey(workspace, repository, prId) {
  return verdictKey(`${decodeURIComponent(String(workspace || ""))}/${decodeURIComponent(String(repository || ""))}`, prId);
}

// Verdicts live in the custom entity "verdict" ({ rev, order, record }) so a write can be conditional on the
// revision that was read: a check that read, stalled and lost the race fails its write instead of landing over a
// newer verdict, even for a moment. Records written before this (plain KVS) are still read.
const VERDICT_ENTITY = "verdict";

/** The stored verdict record under this key, or null. */
export async function readVerdict(key) {
  const row = await kvs.entity(VERDICT_ENTITY).get(key);
  if (row) return row.record ?? null;
  return (await kvs.get(key)) ?? null;
}

// `wrote` is the revision this store last wrote, so a check can take back its own verdict and nothing newer.
function verdictStore(key) {
  const entity = kvs.entity(VERDICT_ENTITY);
  const store = {
    wrote: 0,
    async get() {
      const row = await entity.get(key);
      if (row) return row;
      const legacy = await kvs.get(key);
      return legacy ? { record: legacy } : undefined; // no rev: the first write creates the entity
    },
    async create(row) {
      await entity.set(key, row, { keyPolicy: "FAIL_IF_EXISTS" });
      store.wrote = row.rev;
    },
    async replace(row, rev) {
      await kvs.transact().set(key, row, { entityName: VERDICT_ENTITY, conditions: new Filter().and("rev", FilterConditions.equalTo(rev)) }).execute();
      store.wrote = row.rev;
    },
  };
  return store;
}

// ---- 1. merge check ------------------------------------------------------------------------

export async function run(event) {
  const workspace = event.workspace?.uuid;
  const repo = event.repository?.uuid;
  const prId = event.pullrequest?.id;
  try {
    const r = await evaluatePR(workspace, repo, prId);
    // This check's verdict lost to a newer one (or the pull request changed under it): answer with what is stored,
    // so Bitbucket never gets a pass the gate itself refused to record. Once the pull request moved, a stored hold
    // may still explain the answer, a stored pass may not.
    if (r.stale) return staleAnswer(r.moved && r.current?.allowed !== false ? null : r.current, r.decision, r.message, r.facts.sourceCommit);
    return { success: r.decision.allowed, message: trim(r.message) };
  } catch (e) {
    // A failed check is treated as a block by Bitbucket; say why instead of failing silently.
    console.error("merge check error", e);
    return { success: false, message: trim(`Merge Policy Gate: could not evaluate (${String(e.message || e)}). rules=[§5.1]`) };
  }
}

// A stale check passes only if both it and the stored verdict pass: the stored one may be older than what this check
// saw (the pull request changed under it), so it can hold a pass back but never lift a hold.
// A stored pass counts only if it names the commit this check judged.
export function staleAnswer(current, own, ownMessage, ownHead) {
  if (own && !own.allowed) return { success: false, message: trim(ownMessage) };
  const sameHead = Boolean(current?.headCommit) && sameCommit(current.headCommit, ownHead);
  if (sameHead && Array.isArray(current.reasons) && Array.isArray(current.rules)) {
    return { success: current.allowed === true, message: trim(verdictMessage(current, current.policySource || "stored")) };
  }
  return { success: false, message: "Merge Policy Gate: held · could not confirm the pull request was unchanged while it was being checked; run the check again. rules=[§5.1]" };
}

// Bitbucket's pull request API gives 12-character hashes; other callers may hold the full 40.
function isCommit(h) {
  return /^[0-9a-f]{12,40}$/i.test(String(h || ""));
}
function sameCommit(a, b) {
  const x = String(a || "").toLowerCase();
  const y = String(b || "").toLowerCase();
  return isCommit(x) && isCommit(y) && (x.startsWith(y) || y.startsWith(x));
}

/**
 * A stored verdict checked against the pull request as it is now. If the head is still the commit the verdict
 * judged, it is returned with head.matches. Otherwise it is held on §5.1 and the old verdict is kept aside in
 * staleVerdict, so no reader can take a pass for an older commit as the current answer. Records stored before
 * headCommit existed stand only while updated_on is unchanged.
 */
export function bindToHead(rec, pr) {
  if (!rec) return rec;
  const now = pr?.source?.commit?.hash || null;
  const sameHead = rec.headCommit ? sameCommit(rec.headCommit, now) : unchangedSince(rec, pr);
  // Revoking an approval moves neither the head nor updated_on, so a pass is held once fewer approvals remain than it
  // counted. A reviewer swapped for another keeps the count and is not caught.
  const counted = sameHead && rec.allowed === true && Number.isFinite(rec.facts?.approvalsByOthers);
  const approvalsNow = counted ? approvalsOrNull(pr) : null;
  const approvalsUnread = counted && approvalsNow === null;
  const approvalsLost = counted && !approvalsUnread && approvalsNow < rec.facts.approvalsByOthers;
  // Turning a pull request into a draft moves neither the head nor the approvals, and a take-back write can fail.
  const nowDraft = sameHead && rec.allowed === true && rec.facts?.draft === false && pr?.draft === true;
  // Retitling moves neither: a pass stored with a Jira key stands only while the pull request still names that key.
  const key = rec.facts?.jira?.key;
  const keyGone = sameHead && rec.allowed === true && Boolean(key) && Boolean(pr) && findJiraKey(pr.source?.branch?.name, pr.title) !== key;
  const matches = sameHead && !approvalsUnread && !approvalsLost && !nowDraft && !keyGone;
  const basis = rec.headCommit ? "commit" : rec.prUpdatedOn ? "updated_on" : rec.startedAt ? "start-time" : "finish-time";
  const head = { verdictFor: rec.headCommit || null, now, matches, basis };
  if (matches) return { ...rec, head };
  const why = !pr
    ? "the pull request could not be read to confirm which commit this verdict is for"
    : approvalsUnread
      ? "the pull request's approvals could not be read to confirm this pass"
      : approvalsLost
        ? "an approval this pass counted has since been withdrawn"
        : nowDraft
          ? "the pull request has been turned into a draft since this pass"
          : keyGone
            ? `this pass was stored for ${key}, and the branch name and title no longer name that work item`
            : rec.headCommit
              ? `this verdict was for commit ${rec.headCommit}; the pull request is now at ${now}`
              : "this verdict was stored before verdicts named their commit, and the pull request has changed since";
  return {
    ...rec,
    allowed: false,
    violated: ["§5.1"],
    satisfied: [],
    rules: ["§5.1"],
    reasons: [`§5.1 ${why}. Run the check again.`],
    head,
    staleVerdict: { allowed: rec.allowed, rules: rec.rules, violated: rec.violated, evaluatedAt: rec.evaluatedAt },
  };
}

function approvalsOrNull(pr) {
  try {
    return summarize(pr, []).approvalsByOthers;
  } catch {
    return null;
  }
}

// Records older than headCommit: the snapshot they name is still the current one, or (oldest, no prUpdatedOn) the
// pull request has not changed since the check started, or since it finished when the start was not recorded. The
// finish time is a guess (a push can land between the read and the finish), so such records are shown with
// head.basis "finish-time" and never release a merge (staleAnswer wants headCommit).
function unchangedSince(rec, pr) {
  if (!pr?.updated_on) return false;
  if (rec.prUpdatedOn) return rec.prUpdatedOn === pr.updated_on;
  const at = Date.parse(rec.startedAt || rec.evaluatedAt || "");
  return Number.isFinite(at) && at > Date.parse(pr.updated_on);
}

/** The stored verdict for a pull request, bound to its current head (see bindToHead), or null. */
export async function currentVerdict(workspace, repo, prId) {
  const rec = await readVerdict(slugKey(workspace, repo, prId));
  if (!rec) return null;
  const pr = await getPullRequest(encodeURIComponent(decodeURIComponent(String(workspace))), encodeURIComponent(decodeURIComponent(String(repo))), prId).catch(() => null);
  return bindToHead(rec, pr);
}

/** True when a fresh read of the pull request still shows what the verdict was based on. */
export function sameSnapshot(facts, now) {
  const fields = ["updatedOn", "sourceCommit", "destinationCommit", "title", "draft", "approvalsByOthers", "sourceBranch", "state"];
  return fields.every((f) => facts[f] === now[f]);
}

function trim(s) {
  return s.length > 1800 ? `${s.slice(0, 1790)}…` : s;
}

// ---- 2 & 3. agent actions / MCP tools -------------------------------------------------------

/** Action: evaluate a pull request now. Inputs may be UUIDs or slugs (Bitbucket accepts both). */
export async function evaluatePullRequest(payload) {
  const { workspace, repository, pullRequestId } = payload;
  if (!workspace || !repository || !pullRequestId) {
    return "I need the workspace, the repository and the pull request number, for example workspace acme, repository shop, pull request 42.";
  }
  const ws = encodeURIComponent(workspace);
  const rp = encodeURIComponent(repository);
  try {
    const { record } = await evaluatePR(ws, rp, pullRequestId, { jiraStatus: payload.jiraStatus, live: true });
    return {
      verdict: record.allowed ? "pass" : "held",
      pullRequest: `${workspace}/${repository}#${pullRequestId}`,
      title: record.title,
      reasons: record.reasons,
      rulesCited: record.rules,
      policySource: record.policySource,
      facts: record.facts,
      howToUnblock: record.allowed ? [] : record.violated.map(unblockHint),
    };
  } catch (e) {
    return `I could not evaluate ${workspace}/${repository}#${pullRequestId}: ${String(e.message || e)}. The app must be installed on that Bitbucket workspace and the repository must exist.`;
  }
}

/** Action: the last stored verdict (what the merge check decided most recently). */
export async function lastVerdict(payload) {
  const { workspace, repository, pullRequestId } = payload;
  let rec;
  try {
    rec = await currentVerdict(workspace, repository, pullRequestId);
  } catch (e) {
    return `I could not read the stored verdict for ${workspace}/${repository}#${pullRequestId}: ${String(e.message || e)}. Ask me to evaluate it now.`;
  }
  if (!rec) return `No stored verdict for ${workspace}/${repository}#${pullRequestId}. Ask me to evaluate it now.`;
  return rec;
}

/** Action: explain one rule in plain words. */
export async function explainRule(payload) {
  const id = normalizeRuleId(payload.ruleId);
  const text = RULES[id];
  if (!text) return { known: Object.keys(RULES), message: `I do not know rule ${payload.ruleId}.` };
  return { rule: id, text, unblock: unblockHint(id) };
}

/** Action: the starter MERGE-POLICY.md a repository can commit. */
export async function policyTemplate() {
  return { path: POLICY_PATH, content: policyTemplateText(), defaults: DEFAULT_POLICY };
}

function normalizeRuleId(s) {
  const m = /(\d+)\.(\d+)/.exec(String(s || ""));
  return m ? `§${m[1]}.${m[2]}` : String(s || "");
}

function unblockHint(rule) {
  switch (rule) {
    case "§2.1":
      return "Ask a reviewer who is not the author to approve the pull request, or move the change to the protected file into its own reviewed pull request.";
    case "§2.2":
      return "Get a reviewer's approval for the major bump or the added/removed package, or split it from the rest of the change.";
    case "§3.4":
      return "Split the pull request so each part stays under the size limits, or raise the limits in MERGE-POLICY.md on the destination branch.";
    case "§3.5":
      return "Mark the pull request as ready for review (not a draft).";
    case "§4.1":
      return "Put the Jira key in the branch name or title and move the work item to an allowed status, or adjust jira_allowed_statuses in MERGE-POLICY.md.";
    case "§5.1":
      return "The gate could not confirm this verdict for the current pull request. Evaluate it now for a fresh answer; the merge check stores a new one on the next push, approval or merge.";
    default:
      return "See MERGE-POLICY.md on the destination branch.";
  }
}

export function policyTemplateText() {
  return `# Merge policy

This file is read by Merge Policy Gate from the destination branch of every pull request.
Edit the block below; the prose above it is for people. Each verdict cites the rule numbers it relied on.

- §2.1 Protected paths are never merged without a human approval.
- §2.2 Dependency files may change automatically only for patch or minor bumps.
- §3.4 Size limits keep automatic merges reviewable.
- §3.5 Drafts do not merge while block_drafts is on.
- §3.6 A human approval is an Approved review from someone other than the author.
- §4.1 The linked Jira work item must be in an allowed status.

\`\`\`yaml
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
jira_allowed_statuses: []   # statuses checked by the MCP tool when a status is supplied
jira_required: false
\`\`\`
`;
}

// ---- 4. web trigger: verdict feed for the Jira-side explainer app --------------------------
// GET ?workspace=..&repository=..&pr=..[&live=1][&jiraStatus=..]  -> stored verdict (held on §5.1 once the head moved past it), or a fresh evaluation with live=1
// GET ?jira=KAN-3                                                 -> evaluated pull requests of that work item
// The feed is not authenticated, so it only ever answers about repositories named in the FEED_PUBLIC_REPOS
// environment variable ("workspace/repo,..."; empty means none) that Bitbucket reports as public at the time of the
// request. Everything else, including the stored records and the Jira index, gets 403 or is left out.
// live=1 evaluates without storing anything (see evaluatePR). Unknown pull requests return 404.
function feedRepos() {
  return new Set(String(process.env.FEED_PUBLIC_REPOS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
}

async function servable(workspace, repository, cache = new Map()) {
  const name = `${decodeURIComponent(String(workspace || ""))}/${decodeURIComponent(String(repository || ""))}`.toLowerCase();
  if (!feedRepos().has(name)) return false;
  if (!cache.has(name)) {
    const [ws, rp] = name.split("/");
    cache.set(name, getRepository(encodeURIComponent(ws), encodeURIComponent(rp)).then((r) => r.is_private === false).catch(() => false));
  }
  return cache.get(name);
}

/** Sort key of a verdict: the pull request snapshot, then when the check read it. */
export function verdictOrder(rec) {
  return `${rec?.prUpdatedOn || ""}|${rec?.readAt || rec?.startedAt || ""}`;
}

/**
 * True when the stored record is about a newer snapshot of the pull request than `rec` (or the same snapshot,
 * read later), so `rec` must not replace it. Records written before these fields existed never win.
 */
export function supersedes(stored, rec) {
  if (!stored || !stored.prUpdatedOn || !rec.prUpdatedOn) return false;
  return verdictOrder(stored) > verdictOrder(rec);
}

/**
 * Store `record` unless a newer verdict is there. `store` reads { rev, record }, creates the row only if it is
 * absent, and replaces it only if its revision is still the one read; when either fails (someone else wrote, or
 * a 429) it reads again and decides again. Returns false when `record` was not kept; throws when the store keeps
 * failing. `stillCurrent` runs on every attempt, also the one that yields to a newer record: a retry or a lost race
 * takes long enough for the pull request to move, and the caller answers from whether it did.
 */
export async function storeNewest(store, record, stillCurrent) {
  let lastError;
  for (let i = 0; i < 6; i++) {
    const cur = await store.get();
    if (stillCurrent && !(await stillCurrent())) return false;
    if (cur && supersedes(cur.record, record)) return false;
    const row = { rev: (cur?.rev || 0) + 1, order: verdictOrder(record), record };
    try {
      if (cur?.rev) await store.replace(row, cur.rev);
      else await store.create(row);
      return true;
    } catch (e) {
      lastError = e;
      if (rateLimited(e)) {
        await new Promise((r) => setTimeout(r, 50 * 2 ** i));
      }
    }
  }
  throw lastError;
}

/** True when a stored verdict record is currently linked to this Jira key. */
export function belongsTo(rec, key) {
  return Boolean(rec) && String(rec.facts?.jira?.key || "").toUpperCase() === String(key).toUpperCase();
}

/**
 * The ?jira= answer built only from the records the feed may serve. The index's own timestamp may come from a
 * repository this feed does not serve, so the time is the newest returned record's, and left out when none are.
 */
export function publicJiraView(key, pullRequests) {
  const body = { key, pullRequests };
  const times = pullRequests.map((p) => String(p.evaluatedAt || "")).filter(Boolean).sort();
  if (times.length) body.updatedAt = times[times.length - 1];
  return body;
}

const NOT_SERVED = { error: "this feed only answers about the public demo repositories it is configured for" };

export async function verdictFeed(request) {
  const q = request.queryParameters || {};
  const jiraKey = first(q.jira);
  if (jiraKey) {
    if (!/^[A-Z][A-Z0-9]{1,9}-\d+$/.test(String(jiraKey).toUpperCase())) return json(400, { error: "jira must be a work item key like KAN-3" });
    try {
      const all = await pullRequestsForJira(jiraKey);
      const cache = new Map();
      const pullRequests = [];
      for (const rec of all.pullRequests) {
        if (!(await servable(rec.workspace, rec.repo, cache))) continue;
        const pr = await getPullRequest(encodeURIComponent(rec.workspace), encodeURIComponent(rec.repo), rec.prId).catch(() => null);
        pullRequests.push(bindToHead(rec, pr));
      }
      return json(200, publicJiraView(all.key, pullRequests));
    } catch (e) {
      return json(502, { error: String(e.message || e) });
    }
  }
  const workspace = first(q.workspace);
  const repository = first(q.repository);
  const prId = first(q.pr);
  const live = first(q.live) === "1";
  if (!workspace || !repository || !prId) {
    return json(400, { error: "workspace, repository and pr are required (or jira=KEY)" });
  }
  if (!(await servable(workspace, repository))) return json(403, NOT_SERVED);
  try {
    if (live) {
      const { record } = await evaluatePR(encodeURIComponent(workspace), encodeURIComponent(repository), prId, { jiraStatus: first(q.jiraStatus), live: true });
      return json(200, record);
    }
    const rec = await currentVerdict(workspace, repository, prId);
    return rec ? json(200, rec) : json(404, { error: "no stored verdict; call with live=1 to evaluate now" });
  } catch (e) {
    return json(502, { error: String(e.message || e) });
  }
}

function first(v) {
  return Array.isArray(v) ? v[0] : v;
}
function json(statusCode, body) {
  return { statusCode, headers: { "Content-Type": ["application/json"] }, body: JSON.stringify(body) };
}
