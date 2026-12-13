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

const state = { pr: null, prError: null, reads: [] };
const { summarize } = await import("../src/bitbucket.js");
mock.module("../src/bitbucket.js", {
  namedExports: {
    summarize,
    getRepository: async () => ({ is_private: false }),
    getFileAt: async () => null,
    getDiffstat: async () => [{ old: { path: "src/app.py" }, new: { path: "src/app.py" }, lines_added: 2, lines_removed: 1 }],
    getPullRequest: async () => {
      const next = state.reads.shift();
      if (next instanceof Error) throw next;
      if (next) return structuredClone(next);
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
const reset = () => { rows.clear(); kvStore.clear(); state.prError = null; state.reads = []; };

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


test("head sha: pass stored for A, a new check reads A, the re-read before writing sees B: held, not the stored pass", async () => {
  reset();
  state.pr = pr("aaaaaaaaaaaa");
  assert.equal((await run(event)).success, true);
  state.reads = [pr("aaaaaaaaaaaa", "2026-12-12T10:00:30Z"), pr("bbbbbbbbbbbb", "2026-12-12T10:00:40Z")];
  const r = await run(event);
  assert.equal(r.success, false, r.message);
  assert.match(r.message, /§5\.1/);
});

test("head sha: the same, with an old pass stored before verdicts named their commit", async () => {
  reset();
  rows.set("verdict:acme:shop:7", { rev: 1, record: { allowed: true, rules: ["§2.1"], violated: [], satisfied: ["§2.1"], reasons: [], evaluatedAt: "2026-12-01T00:00:00Z" } });
  state.reads = [pr("aaaaaaaaaaaa", "2026-12-12T10:00:30Z"), pr("bbbbbbbbbbbb", "2026-12-12T10:00:40Z")];
  const r = await run(event);
  assert.equal(r.success, false, r.message);
});

test("head sha: the re-read before writing fails: held on §5.1, never the first read's pass", async () => {
  for (const err of [Object.assign(new Error("Bitbucket 503"), { status: 503 }), new Error("timeout")]) {
    reset();
    state.reads = [pr("aaaaaaaaaaaa"), err];
    const r = await run(event);
    assert.equal(r.success, false, r.message);
    assert.match(r.message, /§5\.1/);
  }
});

test("head sha: a finish-time estimate is labelled and cannot authorize a stale merge check", () => {
  // Read A at 10:00:00, B pushed 10:00:02, check finished 10:00:04, no startedAt: the finish time proves nothing.
  const rec = { allowed: true, rules: [], violated: [], satisfied: [], reasons: [], evaluatedAt: "2026-12-12T10:00:04Z" };
  const b = bindToHead(rec, pr("bbbbbbbbbbbb", "2026-12-12T10:00:02Z"));
  assert.equal(b.head.basis, "finish-time");
  assert.equal(staleAnswer(rec, { allowed: true }, "pass", "bbbbbbbbbbbb").success, false);
});

test("head sha: only hex hashes of at least 12 characters are compared", () => {
  const rec = { allowed: true, rules: [], violated: [], satisfied: [], reasons: [], headCommit: "abc1234" };
  assert.equal(bindToHead(rec, pr("abc1234ffff0")).head.matches, false);
  const rec2 = { ...rec, headCommit: "zzzzzzzzzzzz" };
  assert.equal(bindToHead(rec2, pr("zzzzzzzzzzzz")).head.matches, false);
});

test("r7: a participant list in an unexpected shape holds a stored pass on §5.1 in every reader, never an error", async () => {
  reset();
  state.pr = pr("aaaaaaaaaaaa");
  await run(event);
  state.pr = { ...pr("aaaaaaaaaaaa"), participants: {} };
  const one = await feed({ workspace: "acme", repository: "shop", pr: "7" });
  assert.equal(one.status, 200);
  assert.deepEqual(one.body.rules, ["§5.1"]);
  assert.match(one.body.reasons[0], /approvals/);
  const last = await lastVerdict({ workspace: "acme", repository: "shop", pullRequestId: 7 });
  assert.equal(last.allowed, false);
  const { body } = await feed({ jira: "KAN-9" });
  assert.equal(body.pullRequests[0].allowed, false);
});

test("r7: the last-verdict action answers in words when the store cannot be read", async () => {
  reset();
  rows.has = () => { throw new Error("storage 500"); };
  try {
    const last = await lastVerdict({ workspace: "acme", repository: "shop", pullRequestId: 7 });
    assert.match(String(last), /could not read.*storage 500/i);
  } finally {
    delete rows.has;
  }
});

test("r7: a failed Jira index read during a check does not overwrite the index with only this pull request", async () => {
  reset();
  kvStore.set("jira:KAN-9", { key: "KAN-9", pullRequests: { "acme/other#3": { workspace: "acme", repo: "other", prId: 3 } } });
  const get = kvStore.get;
  kvStore.get = (k) => { if (k === "jira:KAN-9") throw new Error("storage 500"); return get.call(kvStore, k); };
  state.pr = pr("aaaaaaaaaaaa");
  try {
    assert.equal((await run(event)).success, true);
  } finally {
    delete kvStore.get;
  }
  assert.ok(kvStore.get("jira:KAN-9").pullRequests["acme/other#3"]);
});

test("r7: ?jira= answers 502 when a listed verdict cannot be read, not a shorter list", async () => {
  reset();
  state.pr = pr("aaaaaaaaaaaa");
  await run(event);
  rows.has = () => { throw new Error("storage 500"); };
  try {
    const { status } = await feed({ jira: "KAN-9" });
    assert.equal(status, 502);
  } finally {
    delete rows.has;
  }
});

// Review r8 (2026-12-12): the Jira key a pass was stored with has left the branch name and the title.
test("head sha: a stored pass is held once its Jira key is no longer in the branch name or title", () => {
  const rec = { allowed: true, rules: ["§4.1"], violated: [], satisfied: ["§4.1"], reasons: [], headCommit: "aaaaaaaaaaaa", facts: { jira: { key: "KAN-9" } } };
  const now = pr("aaaaaaaaaaaa");
  assert.equal(bindToHead(rec, now).allowed, true);
  const renamed = { ...now, title: "tidy the handler", source: { ...now.source, branch: { name: "tidy" } } };
  const b = bindToHead(rec, renamed);
  assert.equal(b.allowed, false);
  assert.deepEqual(b.violated, ["§5.1"]);
  assert.match(b.reasons[0], /KAN-9/);
  assert.equal(b.staleVerdict.allowed, true);
  const other = { ...now, title: "KAN-10 tidy the handler", source: { ...now.source, branch: { name: "tidy" } } };
  assert.equal(bindToHead(rec, other).allowed, false);
  assert.equal(bindToHead({ ...rec, allowed: false, violated: ["§3.4"] }, renamed).violated[0], "§3.4");
});
