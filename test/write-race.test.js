// Review r5 (2026-12-12): a merge check that confirmed the pull request once and then hit a 429, lost a write race,
// found a newer stored verdict, or could not read the store must not answer pass for a pull request that has moved.
import test, { mock } from "node:test";
import assert from "node:assert/strict";

// Forge KVS custom entity with hooks: `hooks.get` runs before an entity read, `hooks.write` before each create or
// conditional replace (one call each, then cleared), so a test can fail a call or change the world mid-check.
const rows = new Map();
const hooks = { get: null, write: null };
const once = async (name) => {
  const h = hooks[name];
  hooks[name] = null;
  if (h) await h();
};
mock.module("@forge/kvs", {
  namedExports: {
    kvs: {
      get: async () => undefined,
      set: async () => {},
      entity: () => ({
        get: async (k) => {
          await once("get");
          return rows.has(k) ? structuredClone(rows.get(k)) : undefined;
        },
        set: async (k, v, o) => {
          await once("write");
          if (o?.keyPolicy === "FAIL_IF_EXISTS" && rows.has(k)) throw Object.assign(new Error("key exists"), { code: "KEY_ALREADY_EXISTS" });
          rows.set(k, v);
        },
      }),
      transact: () => {
        const ops = [];
        const t = {
          set: (k, v, o) => (ops.push([k, v, o]), t),
          execute: async () => {
            await once("write");
            for (const [k, , o] of ops) if (rows.get(k)?.rev !== o.conditions.rev) throw Object.assign(new Error("condition not met"), { code: "CONDITION_FAILED" });
            for (const [k, v] of ops) rows.set(k, v);
          },
        };
        return t;
      },
    },
    Filter: class { and(_f, c) { this.rev = c; return this; } },
    FilterConditions: { equalTo: (v) => v },
  },
});

// Bitbucket: `state.pr` is the live pull request; `state.holdDiff` pauses one diffstat call; `state.reads` counts
// pull request reads; `state.reread` (one call) replaces what the next pull request read returns.
const state = { pr: null, holdDiff: null, reads: 0, reread: null };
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
      state.reads++;
      const r = state.reread; state.reread = null;
      return r ? r() : structuredClone(state.pr);
    },
  },
});
const { run, readVerdict, verdictKey } = await import("../src/index.js");

const UPD = "2026-12-12T15:00:00Z";
const pr = (head, approved, updated = UPD) => ({
  id: 7, title: "Bump base image", draft: false, state: "OPEN", updated_on: updated,
  author: { uuid: "{author}" },
  participants: approved ? [{ approved: true, user: { uuid: "{reviewer}" } }] : [],
  source: { commit: { hash: head }, branch: { name: "bump" } },
  destination: { commit: { hash: "d1d1d1d1d1d1" }, repository: { full_name: "acme/shop", uuid: "{repo}" } },
});
const A = "aaaaaaaaaaaa";
const B = "bbbbbbbbbbbb";
const event = { workspace: { uuid: "{ws}" }, repository: { uuid: "{repo}" }, pullrequest: { id: 7 } };
const KEY = verdictKey("acme/shop", 7);
const tick = () => new Promise((r) => setTimeout(r, 5));
const too429 = () => { throw Object.assign(new Error("429 TOO_MANY_REQUESTS"), { status: 429 }); };
const reset = (p) => { rows.clear(); hooks.get = hooks.write = null; state.holdDiff = null; state.reread = null; state.reads = 0; state.pr = p; };

test("r5: a 429 on the write, and the head moves to an unapproved commit meanwhile: held, no pass stored", async () => {
  reset(pr(A, true));
  hooks.write = async () => { state.pr = pr(B, false, "2026-12-12T15:00:05Z"); too429(); };
  const r = await run(event);
  assert.equal(r.success, false, r.message);
  assert.match(r.message, /§5\.1/);
  assert.equal(rows.get(KEY), undefined);
});

test("r5: a 429 on the write, and the approval is revoked meanwhile (same head, same updated_on): held", async () => {
  reset(pr(A, true));
  hooks.write = async () => { state.pr = pr(A, false); too429(); };
  const r = await run(event);
  assert.equal(r.success, false, r.message);
  assert.notEqual(rows.get(KEY)?.record.allowed, true);
});

test("r5: a stored held is never overwritten by a pass whose write lost the race to it", async () => {
  reset(pr(A, true));
  let other;
  // Between this check's confirmation and its write, the approval is revoked and a second check stores held.
  hooks.write = async () => {
    state.pr = pr(A, false);
    other = await run(event);
  };
  const r = await run(event);
  assert.equal(other.success, false, other.message);
  assert.equal(r.success, false, r.message);
  const row = rows.get(KEY);
  assert.equal(row.rev, 1);
  assert.equal(row.record.allowed, false);
});

test("r5: an older check finds a newer pass stored for A while the head is now B: it re-reads and holds", async () => {
  reset(pr(A, true));
  state.holdDiff = later();
  const hold = state.holdDiff;
  const older = run(event);
  await tick();
  state.pr = pr(A, true, "2026-12-12T15:00:02Z");
  assert.equal((await run(event)).success, true);
  state.pr = pr(B, true, "2026-12-12T15:00:04Z");
  hold.release();
  const o = await older;
  assert.equal(o.success, false, o.message);
  assert.match(o.message, /§5\.1/);
  assert.equal(rows.get(KEY).record.headCommit, A);
});

test("r5: the same, with the approval revoked on the same head instead of a push: held", async () => {
  reset(pr(A, true));
  state.holdDiff = later();
  const hold = state.holdDiff;
  const older = run(event);
  await tick();
  state.pr = pr(A, true, "2026-12-12T15:00:02Z");
  assert.equal((await run(event)).success, true);
  state.pr = pr(A, false, "2026-12-12T15:00:02Z");
  hold.release();
  const o = await older;
  assert.equal(o.success, false, o.message);
});

test("r5: the store cannot be read and the pull request moved: the check re-reads it and holds", async () => {
  reset(pr(A, true));
  hooks.get = async () => { state.pr = pr(B, false, "2026-12-12T15:00:05Z"); throw new Error("KVS GET failed"); };
  const r = await run(event);
  assert.equal(r.success, false, r.message);
  assert.match(r.message, /§5\.1/);
  assert.ok(state.reads >= 2, `pull request reads: ${state.reads}`);
});

test("r5: the store cannot be read but the pull request is unchanged: the gate still answers pass", async () => {
  reset(pr(A, true));
  hooks.get = async () => { throw new Error("KVS GET failed"); };
  const r = await run(event);
  assert.equal(r.success, true, r.message);
});

test("r5: a re-read that cannot be parsed, or names no commit, never releases a pass", async () => {
  reset(pr(A, true));
  // The first read is fine; the re-read comes back with participants that summarize() cannot walk.
  hooks.get = async () => { state.reread = () => ({ ...pr(A, true), participants: {} }); };
  let r = await run(event);
  assert.equal(r.success, false, r.message);
  assert.equal(rows.get(KEY), undefined);

  reset({ ...pr(A, true), source: { branch: { name: "bump" } } });
  r = await run(event);
  assert.equal(r.success, false, r.message);
  assert.equal(rows.get(KEY), undefined);
});

test("r5: nothing moved, one 429 on the write: still pass, stored once", async () => {
  reset(pr(A, true));
  hooks.write = async () => too429();
  const r = await run(event);
  assert.equal(r.success, true, r.message);
  assert.equal(rows.get(KEY).rev, 1);
  assert.equal(rows.get(KEY).record.allowed, true);
});

test("r5: two checks of one unchanged snapshot race to create the record: both pass", async () => {
  reset(pr(A, true));
  let other;
  hooks.write = async () => { other = await run(event); };
  const r = await run(event);
  assert.equal(other.success, true, other.message);
  assert.equal(r.success, true, r.message);
  assert.equal(rows.get(KEY).record.allowed, true);
});
