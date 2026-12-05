// Regressions from review push14 recheck (2026-12-05): a dependency file two pyproject.toml files share, and an old
// check that stalls between reading and writing the stored verdict.
import test from "node:test";
import assert from "node:assert/strict";
import { dependencyChanges, evaluate, DEFAULT_POLICY } from "../src/policy.js";
import { storeNewest, belongsTo } from "../src/index.js";

const base = { changedFiles: ["x"], changedLines: 10, draft: false, approvalsByOthers: 0, dependencyChanges: [], jira: null };
const held = (changes) => evaluate(DEFAULT_POLICY, { ...base, dependencyChanges: changes }).violated.includes("§2.2");
const pyproject = (file) => `[project]\nname = "demo"\ndynamic = ["dependencies"]\n[tool.setuptools.dynamic]\ndependencies = { file = ["${file}"] }\n`;
const reader = (oldFiles, newFiles) => async (side, path) => {
  const t = (side === "old" ? oldFiles : newFiles)[path];
  return t === undefined ? null : t;
};

test("push15: root pyproject keeps a/deps.in while the a/ project moves to b/: the root's major bump is held, in any order", async () => {
  const glob = { ...DEFAULT_POLICY, dependency_files: ["**/pyproject.toml"] };
  const OLD = { "pyproject.toml": pyproject("a/deps.in"), "a/pyproject.toml": pyproject("deps.in"), "a/deps.in": "demo-dep>=1,<2\n" };
  const NEW = { "pyproject.toml": pyproject("a/deps.in"), "b/pyproject.toml": pyproject("deps.in"), "b/deps.in": "demo-dep>=1,<2\n", "a/deps.in": "demo-dep>=2,<3\n" };
  const MOVE = { old: { path: "a/pyproject.toml" }, new: { path: "b/pyproject.toml" } };
  const ADD = { old: null, new: { path: "b/deps.in" } };
  const BUMP = { old: { path: "a/deps.in" }, new: { path: "a/deps.in" } };
  for (const d of [[MOVE, ADD, BUMP], [BUMP, ADD, MOVE], [ADD, BUMP, MOVE]]) {
    const c = await dependencyChanges(glob, d, reader(OLD, NEW));
    assert.ok(c.some((x) => x.package === "demo-dep" && x.kind === "major"), JSON.stringify(c));
    assert.equal(held(c), true);
  }
});

// An in-memory stand-in for a Forge custom entity: a create that fails when the key exists, and a set that only
// lands when the stored revision is still the one that was read (kvs.transact().set with a condition).
function entityStore() {
  const s = { row: undefined, writes: 0, failNext: 0, pauseAfterGet: null };
  s.get = async () => {
    const r = s.row && { ...s.row };
    if (s.pauseAfterGet) { const p = s.pauseAfterGet; s.pauseAfterGet = null; await p; }
    return r;
  };
  const fail429 = () => {
    if (s.failNext > 0) { s.failNext--; throw Object.assign(new Error("429 TOO_MANY_REQUESTS"), { status: 429 }); }
  };
  s.create = async (row) => {
    fail429();
    if (s.row) throw Object.assign(new Error("key exists"), { code: "KEY_ALREADY_EXISTS" });
    s.row = { ...row, rev: 1 }; s.writes++;
  };
  s.replace = async (row, rev) => {
    fail429();
    if (!s.row || s.row.rev !== rev) throw Object.assign(new Error("condition not met"), { code: "CONDITION_FAILED" });
    s.row = { ...row, rev: rev + 1 }; s.writes++;
  };
  return s;
}
const rec = (key, upd, at) => ({ prUpdatedOn: upd, startedAt: at, readAt: at, facts: { jira: key ? { key } : null } });

test("push15: old ABC-1 check pauses after its read, ABC-2 is stored, old one resumes: ABC-1 never comes back", async () => {
  const s = entityStore();
  const A = rec("ABC-1", "2026-12-05T10:00:00Z", "2026-12-05T10:00:01Z");
  const B = rec("ABC-2", "2026-12-05T10:00:05Z", "2026-12-05T10:00:06Z");
  const C = rec(null, "2026-12-05T10:00:09Z", "2026-12-05T10:00:10Z");
  let resume;
  s.pauseAfterGet = new Promise((r) => (resume = r));
  const seen = [];
  const old = storeNewest(s, A);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(await storeNewest(s, B), true);
  seen.push(s.row.record.facts.jira?.key ?? null);
  resume();
  assert.equal(await old, false);
  seen.push(s.row.record.facts.jira?.key ?? null);
  assert.equal(await storeNewest(s, C), true);
  seen.push(s.row.record.facts.jira?.key ?? null);
  assert.deepEqual(seen, ["ABC-2", "ABC-2", null]);
  assert.equal(belongsTo(s.row.record, "ABC-1"), false);
});

test("push15: the resumed old check's write hits 429: nothing old is left in the store", async () => {
  const s = entityStore();
  const A = rec("ABC-1", "2026-12-05T10:00:00Z", "2026-12-05T10:00:01Z");
  const B = rec("ABC-2", "2026-12-05T10:00:05Z", "2026-12-05T10:00:06Z");
  let resume;
  s.pauseAfterGet = new Promise((r) => (resume = r));
  const old = storeNewest(s, A).catch((e) => e);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(await storeNewest(s, B), true);
  s.failNext = 1;
  resume();
  const r = await old;
  assert.ok(r === false || r instanceof Error, String(r));
  assert.equal(s.row.record.facts.jira.key, "ABC-2");
  assert.equal(s.writes, 1);
});

test("push15: a newer check whose write gets one 429 retries and lands; one that keeps failing throws", async () => {
  const s = entityStore();
  const B = rec("ABC-2", "2026-12-05T10:00:05Z", "2026-12-05T10:00:06Z");
  s.failNext = 1;
  assert.equal(await storeNewest(s, B), true);
  assert.equal(s.row.record, B);
  const s2 = entityStore();
  s2.failNext = 99;
  await assert.rejects(storeNewest(s2, B), /429/);
  assert.equal(s2.row, undefined);
});

test("push15: same updated_on, the check that read the pull request later wins whichever started first", async () => {
  const s = entityStore();
  const heldEarly = { ...rec(null, "2026-12-05T10:00:00Z", "2026-12-05T10:00:02Z"), startedAt: "2026-12-05T10:00:01Z", allowed: false };
  const passLate = { ...rec(null, "2026-12-05T10:00:00Z", "2026-12-05T10:00:03Z"), startedAt: "2026-12-05T10:00:00Z", allowed: true };
  assert.equal(await storeNewest(s, passLate), true);
  assert.equal(await storeNewest(s, heldEarly), false);
  assert.equal(s.row.record.allowed, true);
});
