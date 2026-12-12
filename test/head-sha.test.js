// A stored verdict is about one commit. Once the pull request's head moves, nothing that reads the stored verdict
// (the feed, the agent's last-verdict tool, the ?jira= list, a stale merge check) may report it as current.
import test, { mock } from "node:test";
import assert from "node:assert/strict";

const kvStore = new Map();
const rows = new Map();
mock.module("@forge/kvs", {
  namedExports: {
    kvs: {
      get: async (k) => kvStore.get(k),
      set: async (k, v) => void kvStore.set(k, v),
      entity: () => ({
        get: async (k) => (rows.has(k) ? structuredClone(rows.get(k)) : undefined),
        set: async (k, v, o) => {
          if (o?.keyPolicy === "FAIL_IF_EXISTS" && rows.has(k)) throw new Error("exists");
          rows.set(k, v);
        },
      }),
      transact: () => {
        const ops = [];
        const t = { set: (k, v, o) => (ops.push([k, v, o]), t), execute: async () => {
          for (const [k, v, o] of ops) if (rows.get(k)?.rev !== o.conditions.rev) throw new Error("condition");
          for (const [k, v] of ops) rows.set(k, v);
        } };
        return t;
      },
    },
    Filter: class { and(_f, c) { this.rev = c; return this; } },
    FilterConditions: { equalTo: (v) => v },
  },
});

const state = { pr: null, prError: null };
const { summarize } = await import("../src/bitbucket.js");
mock.module("../src/bitbucket.js", {
  namedExports: {
    summarize,
    getRepository: async () => ({ is_private: false }),
    getFileAt: async () => null,
    getDiffstat: async () => [{ old: { path: "src/app.py" }, new: { path: "src/app.py" }, lines_added: 2, lines_removed: 1 }],
    getPullRequest: async () => {
      if (state.prError) throw state.prError;
      return structuredClone(state.pr);
    },
  },
});
process.env.FEED_PUBLIC_REPOS = "acme/shop";
const { run, verdictFeed, lastVerdict, staleAnswer, bindToHead } = await import("../src/index.js");

const pr = (head, updated = "2026-12-12T10:00:00Z") => ({
  id: 7, title: "KAN-9 tidy the handler", draft: false, state: "OPEN", updated_on: updated,
  author: { uuid: "{author}" },
  participants: [{ approved: true, user: { uuid: "{reviewer}" } }],
  source: { commit: { hash: head }, branch: { name: "KAN-9-tidy" } },
  destination: { commit: { hash: "d0d0d0d0d0d0" }, repository: { full_name: "acme/shop", uuid: "{repo}" } },
});
const event = { workspace: { uuid: "{ws}" }, repository: { uuid: "{repo}" }, pullrequest: { id: 7 } };
const feed = async (q) => {
  const r = await verdictFeed({ queryParameters: q });
  return { status: r.statusCode, body: JSON.parse(r.body) };
};
const reset = () => { rows.clear(); kvStore.clear(); state.prError = null; };

test("head sha: the merge check stores the head commit it judged", async () => {
  reset();
  state.pr = pr("aaaaaaaaaaaa");
  assert.equal((await run(event)).success, true);
  const { body } = await feed({ workspace: "acme", repository: "shop", pr: "7" });
  assert.equal(body.headCommit, "aaaaaaaaaaaa");
  assert.equal(body.allowed, true);
  assert.equal(body.head.matches, true);
});

test("head sha: after a push the check has not seen, the feed's stored verdict is held on §5.1, not pass", async () => {
  reset();
  state.pr = pr("aaaaaaaaaaaa");
  await run(event);
  state.pr = pr("bbbbbbbbbbbb", "2026-12-12T10:05:00Z");
  const { status, body } = await feed({ workspace: "acme", repository: "shop", pr: "7" });
  assert.equal(status, 200);
  assert.equal(body.allowed, false);
  assert.deepEqual(body.rules, ["§5.1"]);
  assert.deepEqual(body.violated, ["§5.1"]);
  assert.match(body.reasons[0], /aaaaaaaaaaaa.*bbbbbbbbbbbb/);
  assert.equal(body.head.matches, false);
  assert.equal(body.staleVerdict.allowed, true);
});

test("head sha: the agent's last-verdict tool and the ?jira= list say the same", async () => {
  reset();
  state.pr = pr("aaaaaaaaaaaa");
  await run(event);
  state.pr = pr("cccccccccccc", "2026-12-12T10:06:00Z");
  const last = await lastVerdict({ workspace: "acme", repository: "shop", pullRequestId: 7 });
  assert.equal(last.allowed, false);
  assert.deepEqual(last.rules, ["§5.1"]);
  const { body } = await feed({ jira: "KAN-9" });
  assert.equal(body.pullRequests.length, 1);
  assert.equal(body.pullRequests[0].allowed, false);
  assert.equal(body.pullRequests[0].head.matches, false);
});

test("head sha: when the pull request cannot be read, a stored pass is not served as current", async () => {
  reset();
  state.pr = pr("aaaaaaaaaaaa");
  await run(event);
  state.prError = Object.assign(new Error("Bitbucket 503"), { status: 503 });
  const { body } = await feed({ workspace: "acme", repository: "shop", pr: "7" });
  assert.equal(body.allowed, false);
  assert.deepEqual(body.rules, ["§5.1"]);
  assert.equal(body.head.matches, false);
});

test("head sha: a record stored before verdicts carried a commit is served only while updated_on is unchanged", () => {
  const legacy = { allowed: true, rules: ["§2.1"], violated: [], satisfied: ["§2.1"], reasons: [], prUpdatedOn: "2026-12-11T09:00:00Z" };
  assert.equal(bindToHead(legacy, pr("aaaaaaaaaaaa", "2026-12-11T09:00:00Z")).allowed, true);
  const moved = bindToHead(legacy, pr("aaaaaaaaaaaa", "2026-12-11T09:30:00Z"));
  assert.equal(moved.allowed, false);
  assert.deepEqual(moved.rules, ["§5.1"]);
});

test("head sha: the oldest records (no updated_on either) stand only if checked after the pull request last changed", () => {
  // Shapes of the gate-demo records for PR 1 (merged 05:47, checked 06:29) and PR 3 (pushed 04:29:50, checked 04:29:53).
  const oldest = (evaluatedAt) => ({ allowed: true, rules: ["§2.1"], violated: [], satisfied: ["§2.1"], reasons: [], evaluatedAt });
  assert.equal(bindToHead(oldest("2026-10-31T06:29:41.786Z"), pr("e58810f01655", "2026-10-31T05:47:48.570147+00:00")).allowed, true);
  assert.equal(bindToHead(oldest("2026-12-05T04:29:53.428Z"), pr("00e9b90477d6", "2026-12-05T04:29:50.848954+00:00")).allowed, true);
  assert.equal(bindToHead(oldest("2026-12-05T04:29:53.428Z"), pr("00e9b90477d6", "2026-12-06T08:00:00+00:00")).allowed, false);
});

test("head sha: a short hash from the pull request matches the full one it abbreviates", () => {
  const rec = { allowed: true, rules: [], violated: [], satisfied: [], reasons: [], headCommit: "aaaaaaaaaaaa" };
  assert.equal(bindToHead(rec, pr("aaaaaaaaaaaa1234567890123456789012345678")).head.matches, true);
  assert.equal(bindToHead(rec, pr("aaaaaaaaaaab")).head.matches, false);
});

test("head sha: a stale check does not pass on a stored pass judged at another commit", () => {
  const current = { allowed: true, rules: ["§2.1"], violated: [], satisfied: ["§2.1"], reasons: [], policySource: "MERGE-POLICY.md", headCommit: "aaaaaaaaaaaa" };
  const own = { allowed: true };
  assert.equal(staleAnswer(current, own, "pass", "bbbbbbbbbbbb").success, false);
  assert.equal(staleAnswer(current, own, "pass", "aaaaaaaaaaaa").success, true);
});

