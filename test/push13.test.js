// Regressions from review push13 (2026-12-05): the two branches next to "referenced file moved away" and the
// re-linked Jira work item whose old check finishes late.
import test from "node:test";
import assert from "node:assert/strict";
import { dependencyChanges, evaluate, DEFAULT_POLICY } from "../src/policy.js";
import { belongsTo, publicJiraView, supersedes, storeNewest } from "../src/index.js";

const base = { changedFiles: ["x"], changedLines: 10, draft: false, approvalsByOthers: 0, dependencyChanges: [], jira: null };
const held = (changes) => evaluate(DEFAULT_POLICY, { ...base, dependencyChanges: changes }).violated.includes("§2.2");
const pyproject = (file) => `[project]\nname = "demo"\ndynamic = ["dependencies"]\n[tool.setuptools.dynamic]\ndependencies = { file = ["${file}"] }\n`;
const policy = { ...DEFAULT_POLICY, dependency_files: ["pyproject.toml"] };

function reader(oldFiles, newFiles, fail = {}) {
  return async (side, path) => {
    if (fail[`${side}:${path}`]) throw Object.assign(new Error(`Bitbucket ${fail[`${side}:${path}`]} reading ${path}`), { status: fail[`${side}:${path}`] });
    const t = (side === "old" ? oldFiles : newFiles)[path];
    return t === undefined ? null : t;
  };
}

const OLD = { "pyproject.toml": pyproject("requirements.txt"), "requirements.txt": "httpx>=0.27,<1\n" };
const NEW = { "pyproject.toml": pyproject("requirements.txt"), "base.txt": "httpx>=0.27,<1\n", "requirements.txt": "httpx>=1.0,<2\n" };
const RENAME = { old: { path: "requirements.txt" }, new: { path: "base.txt" } };
const ADD = { old: null, new: { path: "requirements.txt" } };

test("referenced file renamed away and a new one written at the old path: compared with what was there", async () => {
  for (const [label, diffstat] of [["rename first", [RENAME, ADD]], ["add first", [ADD, RENAME]]]) {
    const c = await dependencyChanges(policy, diffstat, reader(OLD, NEW));
    assert.deepEqual(c, [{ package: "httpx", kind: "major" }], label);
    assert.equal(held(c), true, label);
  }
});

test("same, but the new file at the old path only bumps a patch: not held for an 'add'", async () => {
  const NEW2 = { ...NEW, "requirements.txt": "httpx>=0.27.1,<1\n" };
  for (const diffstat of [[RENAME, ADD], [ADD, RENAME]]) {
    const c = await dependencyChanges(policy, diffstat, reader(OLD, NEW2));
    assert.equal(c.some((x) => x.kind === "add" || x.kind === "remove"), false, JSON.stringify(c));
  }
});

test("a 429 or 5xx reading the moved file's new side is an error, never an empty file", async () => {
  for (const status of [429, 500, 503]) {
    const r = reader(OLD, NEW, { "new:requirements.txt": status });
    await assert.rejects(dependencyChanges(policy, [RENAME, ADD], r), new RegExp(String(status)));
    await assert.rejects(dependencyChanges(policy, [RENAME], r), new RegExp(String(status)));
  }
});

test("a 429 on an unchanged pyproject probe is an error, not 'no pyproject here'", async () => {
  const glob = { ...DEFAULT_POLICY, dependency_files: ["**/pyproject.toml"] };
  const r = reader({ "app/pyproject.toml": pyproject("deps.txt"), "app/deps.txt": "a==1\n" }, { "app/pyproject.toml": pyproject("deps.txt"), "app/deps.txt": "a==2\n" }, { "old:app/pyproject.toml": 429 });
  await assert.rejects(dependencyChanges(glob, [{ old: { path: "app/deps.txt" }, new: { path: "app/deps.txt" } }], r), /429/);
});

test("PR re-linked ABC-1 -> ABC-2 -> no key, old check stored last: each key sees only what the record says now", () => {
  const rec = (key, at) => ({ workspace: "w", repo: "r", prId: 7, allowed: false, evaluatedAt: at, facts: { jira: key ? { key } : null } });
  // Timeline of what the single verdict record holds; the index for ABC-1 and ABC-2 both keep their pointer.
  const states = [rec("ABC-1", "t1"), rec("ABC-2", "t2"), rec(null, "t3"), rec("ABC-1", "t2-late")];
  const expect = [["ABC-1"], ["ABC-2"], [], ["ABC-1"]];
  states.forEach((r, i) => {
    for (const k of ["ABC-1", "ABC-2"]) assert.equal(belongsTo(r, k), expect[i].includes(k), `${i} ${k}`);
  });
  assert.deepEqual(publicJiraView("ABC-2", []), { key: "ABC-2", pullRequests: [] });
});

test("referenced file renamed away and an empty file left at the old path: the dropped dependencies need a human", async () => {
  const NEW3 = { ...NEW, "requirements.txt": "# moved to base.txt\n" };
  for (const diffstat of [[RENAME, ADD], [ADD, RENAME]]) {
    const c = await dependencyChanges(policy, diffstat, reader(OLD, NEW3));
    assert.deepEqual(c, [{ package: "httpx", kind: "remove" }]);
    assert.equal(held(c), true);
  }
});

test("a check of an older snapshot that finishes last does not overwrite the newer verdict", () => {
  const rec = (key, upd, start) => ({ prUpdatedOn: upd, startedAt: start, facts: { jira: key ? { key } : null } });
  const abc1 = rec("ABC-1", "2026-12-05T10:00:00Z", "2026-12-05T10:00:01Z"); // slow
  const abc2 = rec("ABC-2", "2026-12-05T10:00:05Z", "2026-12-05T10:00:06Z");
  const none = rec(null, "2026-12-05T10:00:09Z", "2026-12-05T10:00:10Z");
  // ABC-2 stored first, the slow ABC-1 check lands afterwards: refused.
  assert.equal(supersedes(abc2, abc1), true);
  assert.equal(supersedes(none, abc1), true);
  assert.equal(supersedes(none, abc2), true);
  // In order, each newer one replaces the older.
  assert.equal(supersedes(abc1, abc2), false);
  assert.equal(supersedes(abc2, none), false);
  // Same snapshot: the later-started check wins; an empty store or an old-format record never blocks.
  assert.equal(supersedes({ ...abc2, startedAt: "2026-12-05T10:00:07Z" }, abc2), true);
  assert.equal(supersedes(null, abc1), false);
  assert.equal(supersedes({ facts: {} }, abc1), false);
  // With the late ABC-1 refused, the record stays "no key": neither ABC-1 nor ABC-2 lists the pull request.
  for (const k of ["ABC-1", "ABC-2"]) assert.equal(belongsTo(none, k), false);
});

test("probe budget: 80 directories are read ten at a time, 81 are sent to a human without reading any", async () => {
  const glob = { ...DEFAULT_POLICY, dependency_files: ["**/pyproject.toml"] };
  for (const [n, expectHuman] of [[80, false], [81, true]]) {
    // One changed file at depth n-1 has n candidate directories (itself and every parent, root included).
    const dirs = Array.from({ length: n - 1 }, (_, i) => `d${i}`).join("/");
    let live = 0;
    let peak = 0;
    let probes = 0;
    const read = async (side, path) => {
      if (path.endsWith("pyproject.toml")) probes++;
      live++;
      peak = Math.max(peak, live);
      await new Promise((r) => setTimeout(r, 1));
      live--;
      return null;
    };
    const c = await dependencyChanges(glob, [{ old: { path: `${dirs}/README.md` }, new: { path: `${dirs}/README.md` } }], read);
    assert.equal(c.some((x) => /too many directories/.test(x.package)), expectHuman, String(n));
    assert.equal(probes, expectHuman ? 0 : n, String(n));
    assert.ok(peak <= 10, `peak ${peak}`);
  }
});

test("push14: old check reads, stalls, then writes after two newer ones: the newest verdict stays", async () => {
  // A store with a conditional write, like a Forge custom entity set in a transaction with a rev condition.
  let row;
  const store = {
    get: async () => row && { ...row },
    create: async (r) => { await new Promise((t) => setTimeout(t, 0)); if (row) throw new Error("exists"); row = r; },
    replace: async (r, rev) => { await new Promise((t) => setTimeout(t, 0)); if (!row || row.rev !== rev) throw new Error("condition"); row = r; },
  };
  const rec = (key, upd) => ({ prUpdatedOn: upd, startedAt: upd, facts: { jira: key ? { key } : null } });
  const A = rec("ABC-1", "2026-12-05T10:00:00Z");
  const B = rec("ABC-2", "2026-12-05T10:00:05Z");
  const C = rec(null, "2026-12-05T10:00:09Z");
  assert.equal(await storeNewest(store, B), true);
  assert.equal(await storeNewest(store, C), true);
  assert.equal(await storeNewest(store, A), false); // A was "stalled" until now
  assert.equal(row.record, C);
  for (const k of ["ABC-1", "ABC-2"]) assert.equal(belongsTo(row.record, k), false);
  // All three at once, in every start order: C is what is left.
  for (const order of [[A, B, C], [C, B, A], [B, A, C], [A, C, B]]) {
    row = undefined;
    await Promise.all(order.map((r) => storeNewest(store, r)));
    assert.equal(row.record, C, JSON.stringify(order.map((r) => r.facts.jira?.key ?? null)));
  }
});

test("push14: pyproject moved a/ -> b/ and a new one written at a/: the new one's dependencies count, in either order", async () => {
  const glob = { ...DEFAULT_POLICY, dependency_files: ["**/pyproject.toml"] };
  const OLDP = { "a/pyproject.toml": pyproject("r.txt"), "a/r.txt": "httpx<1\n" };
  const NEWP = { "b/pyproject.toml": pyproject("r.txt"), "b/r.txt": "httpx<1\n", "a/r.txt": "httpx<1\n", "a/pyproject.toml": `[project]\nname = "d"\ndependencies = ["django>=5"]\n` };
  const R = { old: { path: "a/pyproject.toml" }, new: { path: "b/pyproject.toml" } };
  const A = { old: null, new: { path: "a/pyproject.toml" } };
  const RB = { old: null, new: { path: "b/r.txt" } };
  for (const d of [[R, A, RB], [A, R, RB], [RB, A, R]]) {
    const c = await dependencyChanges(glob, d, reader(OLDP, NEWP));
    assert.deepEqual(c, [{ package: "django", kind: "add" }]);
  }
});
