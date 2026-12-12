// Regressions from review push15 (2026-12-05): an old check whose write was refused still answering pass, a late
// response with the same updated_on turning HELD back into PASS, and files swapped between dependency groups.
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { dependencyChanges, evaluate, DEFAULT_POLICY } from "../src/policy.js";

// In-memory Forge storage: KVS, the "verdict" entity, and conditional transact().set on its rev.
const kvStore = new Map();
const rows = new Map();
const cond = (f) => f.rev;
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
          for (const [k, v, o] of ops) if (rows.get(k)?.rev !== cond(o.conditions)) throw new Error("condition");
          for (const [k, v] of ops) rows.set(k, v);
        } };
        return t;
      },
    },
    Filter: class { and(_f, c) { this.rev = c; return this; } },
    FilterConditions: { equalTo: (v) => v },
  },
});

// Bitbucket: the live pull request is `state.pr`; a read returns the snapshot taken when it was called and may be
// held back by `state.holdPR` / `state.holdDiff` (one call each).
const state = { pr: null, holdPR: null, holdDiff: null };
const later = () => { let release; const p = new Promise((r) => (release = r)); return { p, release }; };
const { summarize } = await import("../src/bitbucket.js");
mock.module("../src/bitbucket.js", {
  namedExports: {
    summarize,
    getRepository: async () => ({ is_private: false }),
    getFileAt: async () => null,
    getDiffstat: async () => {
      const h = state.holdDiff; state.holdDiff = null;
      if (h) await h.p;
      return [{ old: { path: "Dockerfile" }, new: { path: "Dockerfile" }, lines_added: 1, lines_removed: 1 }];
    },
    getPullRequest: async () => {
      const snap = structuredClone(state.pr);
      const h = state.holdPR; state.holdPR = null;
      if (h) await h.p;
      return snap;
    },
  },
});
const { run, readVerdict, verdictKey } = await import("../src/index.js");

const pr = (approved, updated) => ({
  id: 7, title: "Bump base image", draft: false, state: "OPEN", updated_on: updated,
  author: { uuid: "{author}" },
  participants: approved ? [{ approved: true, user: { uuid: "{reviewer}" } }] : [],
  source: { commit: { hash: "5151515151ab" }, branch: { name: "bump" } },
  destination: { commit: { hash: "d1d1d1d1d1d1" }, repository: { full_name: "acme/shop", uuid: "{repo}" } },
});
const event = { workspace: { uuid: "{ws}" }, repository: { uuid: "{repo}" }, pullrequest: { id: 7 } };
const stored = async () => (await readVerdict(verdictKey("acme/shop", 7)))?.allowed;
const tick = () => new Promise((r) => setTimeout(r, 5));

test("push16: an approved check stalls, approval is revoked and HELD stored; the old check resumes and answers held", async () => {
  rows.clear();
  state.pr = pr(true, "2026-12-05T10:00:00Z");
  state.holdDiff = later();
  const hold = state.holdDiff;
  const A = run(event);
  await tick();
  state.pr = pr(false, "2026-12-05T10:00:05Z");
  const B = await run(event);
  assert.equal(B.success, false);
  hold.release();
  const a = await A;
  assert.equal(a.success, false, a.message);
  assert.match(a.message, /held/);
  assert.match(a.message, /§2\.1 protected paths/);
  assert.equal(await stored(), false);
});

test("push16: same updated_on, a late approved response does not turn the stored HELD back into PASS", async () => {
  rows.clear();
  const upd = "2026-12-05T11:00:00Z";
  state.pr = pr(true, upd);
  state.holdPR = later();
  const hold = state.holdPR;
  const A = run(event); // its response (approved) is taken now and delivered late
  await tick();
  state.pr = pr(false, upd); // approval revoked, updated_on unchanged
  const B = await run(event);
  assert.equal(B.success, false);
  hold.release();
  const a = await A;
  assert.equal(a.success, false, a.message);
  assert.equal(await stored(), false);
});

test("push16: a real approval that does not move updated_on still replaces HELD with PASS", async () => {
  rows.clear();
  const upd = "2026-12-05T12:00:00Z";
  state.pr = pr(false, upd);
  assert.equal((await run(event)).success, false);
  state.pr = pr(true, upd);
  assert.equal((await run(event)).success, true);
  assert.equal(await stored(), true);
});

const pyproject = (file, extra) =>
  `[project]\nname = "demo"\ndynamic = ["dependencies", "optional-dependencies"]\n[tool.setuptools.dynamic]\ndependencies = { file = ["${file}"] }\noptional-dependencies.extra = { file = ["${extra}"] }\n`;
const reader = (oldFiles, newFiles) => async (side, path) => {
  const t = (side === "old" ? oldFiles : newFiles)[path];
  return t === undefined ? null : t;
};
const held = (c) => evaluate(DEFAULT_POLICY, { changedFiles: ["x"], changedLines: 10, draft: false, approvalsByOthers: 0, dependencyChanges: c, jira: null }).violated.includes("§2.2");

test("push16: pyproject moves a/ -> b/ while the main and extra files swap names: the default install changed, held", async () => {
  const glob = { ...DEFAULT_POLICY, dependency_files: ["**/pyproject.toml"] };
  const OLD = { "a/pyproject.toml": pyproject("deps.in", "extra.in"), "a/deps.in": "core>=1\n", "a/extra.in": "extra>=1\n" };
  const NEW = { "b/pyproject.toml": pyproject("deps.in", "extra.in"), "b/deps.in": "extra>=1\n", "b/extra.in": "core>=1\n" };
  const MOVE = { old: { path: "a/pyproject.toml" }, new: { path: "b/pyproject.toml" } };
  const D1 = { old: { path: "a/deps.in" }, new: { path: "b/extra.in" } };
  const D2 = { old: { path: "a/extra.in" }, new: { path: "b/deps.in" } };
  for (const d of [[MOVE, D1, D2], [D2, D1, MOVE]]) {
    const c = await dependencyChanges(glob, d, reader(OLD, NEW));
    assert.ok(c.some((x) => x.package === "core" && x.kind === "remove"), JSON.stringify(c));
    assert.ok(c.some((x) => x.package === "extra" && x.kind === "add"), JSON.stringify(c));
    assert.equal(held(c), true);
  }
});

test("push16: same paths, pyproject swaps which file is main and which is extra: held", async () => {
  const OLD = { "pyproject.toml": pyproject("deps.in", "extra.in"), "deps.in": "core>=1\n", "extra.in": "extra>=1\n" };
  const NEW = { "pyproject.toml": pyproject("extra.in", "deps.in"), "deps.in": "core>=1\n", "extra.in": "extra>=1\n" };
  const c = await dependencyChanges(DEFAULT_POLICY, [{ old: { path: "pyproject.toml" }, new: { path: "pyproject.toml" } }], reader(OLD, NEW));
  assert.equal(held(c), true, JSON.stringify(c));
});

test("push16 recheck: PASS stored, approval revoked, title changes before the re-read: the check still answers held", async () => {
  rows.clear();
  state.pr = pr(true, "2026-12-05T13:00:00Z");
  assert.equal((await run(event)).success, true);
  state.pr = pr(false, "2026-12-05T13:00:05Z");
  state.holdDiff = later();
  const hold = state.holdDiff;
  const A = run(event);
  await tick();
  state.pr = { ...pr(false, "2026-12-05T13:00:09Z"), title: "Bump base image (retitled)" };
  hold.release();
  const a = await A;
  assert.equal(a.success, false, a.message);
  assert.match(a.message, /§2\.1/);
});
