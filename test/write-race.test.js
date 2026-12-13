// Review r5 (2026-12-12): a merge check that confirmed the pull request once and then hit a 429, lost a write race,
// found a newer stored verdict, or could not read the store must not answer pass for a pull request that has moved.
import test, { mock } from "node:test";
import assert from "node:assert/strict";

// Forge KVS custom entity with hooks: `hooks.get` runs before an entity read, `hooks.write` before each create or
// conditional replace, `hooks.set` before a plain KVS write (the repo uuid map) (one call each, then cleared), so a
// test can fail a call or change the world mid-check.
const rows = new Map();
const hooks = { get: null, write: null, set: null };
const once = async (name) => {
  const h = hooks[name];
  hooks[name] = null;
  if (h) await h();
};
mock.module("@forge/kvs", {
  namedExports: {
    kvs: {
      get: async () => undefined,
      set: async () => {
        await once("set");
      },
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
const { run, readVerdict, verdictKey, currentVerdict } = await import("../src/index.js");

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
const reset = (p) => { rows.clear(); hooks.get = hooks.write = hooks.set = null; state.holdDiff = null; state.reread = null; state.reads = 0; state.pr = p; };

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

// On the pre-r5 code this one failed only when both checks read within the same millisecond; the clock is frozen so
// it always does. The next test is the same race on a running clock.
test("r5: a stored held is never overwritten by a pass whose write lost the race to it (frozen clock)", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-12T10:00:01.001Z") });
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

test("r5: unapproved, approved, revoked on a running clock: the held written first stays", async () => {
  reset(pr(A, false));
  const heldCheck = later();
  state.holdDiff = heldCheck;
  const h = run(event);
  await tick();
  state.pr = pr(A, true);
  const passWrite = later();
  hooks.write = () => passWrite.p;
  const p = run(event);
  await tick();
  state.pr = pr(A, false);
  heldCheck.release();
  const held = await h;
  passWrite.release();
  const pass = await p;
  assert.equal(held.success, false, held.message);
  assert.equal(pass.success, false, pass.message);
  assert.equal(rows.get(KEY).rev, 1);
  assert.equal(rows.get(KEY).record.allowed, false);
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
  // The newer check's pass stays in storage; readers see it held because the approval it counted is gone.
  assert.equal(rows.get(KEY).record.allowed, true);
  assert.equal((await currentVerdict("acme", "shop", 7)).allowed, false);
});

test("r5: the store cannot be read and the pull request moved: the check re-reads it and holds", async () => {
  reset(pr(A, true));
  hooks.get = async () => { state.pr = pr(B, false, "2026-12-12T15:00:05Z"); throw new Error("KVS GET failed"); };
  const r = await run(event);
  assert.equal(r.success, false, r.message);
  assert.match(r.message, /§5\.1/);
  assert.ok(state.reads >= 2, `pull request reads: ${state.reads}`);
  assert.equal(rows.get(KEY), undefined);
});

test("r5: the store cannot be read but the pull request is unchanged: the gate still answers pass", async () => {
  reset(pr(A, true));
  hooks.get = async () => { throw new Error("KVS GET failed"); };
  const r = await run(event);
  assert.equal(r.success, true, r.message);
  assert.equal(rows.get(KEY), undefined);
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

// Review r6 (2026-12-12): the write itself succeeds, but the pull request changed between the last confirmation and
// the end of the check. Nothing fails or retries, so only a confirmation after the write can see it.

const heldNow = async () => {
  const v = await currentVerdict("acme", "shop", 7);
  assert.equal(v.allowed, false, JSON.stringify(v.reasons));
  return v;
};

test("r6: approval revoked while the first verdict is being created: held, and the stored pass is withdrawn", async () => {
  reset(pr(A, true));
  hooks.write = async () => { state.pr = pr(A, false); };
  const r = await run(event);
  assert.equal(r.success, false, r.message);
  assert.match(r.message, /§5\.1/);
  assert.equal(rows.get(KEY).record.allowed, false);
  await heldNow();
});

test("r6: approval revoked while a stored held is being replaced by a pass: held, the pass is withdrawn", async () => {
  reset(pr(A, false));
  assert.equal((await run(event)).success, false);
  state.pr = pr(A, true);
  hooks.write = async () => { state.pr = pr(A, false); };
  const r = await run(event);
  assert.equal(r.success, false, r.message);
  assert.equal(rows.get(KEY).record.allowed, false);
  await heldNow();
});

test("r6: the head moves while the verdict is being created or replaced: held both times", async () => {
  reset(pr(A, true));
  hooks.write = async () => { state.pr = pr(B, false, "2026-12-12T15:00:05Z"); };
  let r = await run(event);
  assert.equal(r.success, false, r.message);
  assert.match((await heldNow()).rules.join(), /§5\.1/);
  assert.equal(rows.get(KEY).rev, 2);
  assert.equal(rows.get(KEY).record.allowed, false);
  assert.deepEqual(rows.get(KEY).record.violated, ["§5.1"]);

  reset(pr(A, false));
  await run(event);
  state.pr = pr(A, true);
  hooks.write = async () => { state.pr = pr(B, false, "2026-12-12T15:00:05Z"); };
  r = await run(event);
  assert.equal(r.success, false, r.message);
  await heldNow();
  assert.equal(rows.get(KEY).rev, 3);
  assert.equal(rows.get(KEY).record.allowed, false);
  assert.deepEqual(rows.get(KEY).record.violated, ["§5.1"]);
});

test("r6: an old check paused after its write while a new check stores held does not answer pass", async () => {
  reset(pr(A, true));
  let other;
  hooks.set = async () => {
    state.pr = pr(A, false);
    other = await run(event);
  };
  const r = await run(event);
  assert.equal(other.success, false, other.message);
  assert.equal(r.success, false, r.message);
  const row = rows.get(KEY);
  assert.equal(row.rev, 2);
  assert.deepEqual(row.record.violated, ["§2.1"]);
});

test("r6: a pass whose last confirmation crossed a revoke is not served as the current verdict", async () => {
  reset(pr(A, true));
  // The last read answers with the approved pull request; the revoke lands right after it was sent.
  hooks.set = async () => {
    state.reread = () => {
      const seen = structuredClone(state.pr);
      state.pr = pr(A, false);
      return seen;
    };
  };
  // The open window: this check cannot see the revoke and answers pass. Readers do not take it as current.
  assert.equal((await run(event)).success, true);
  assert.equal(rows.get(KEY).rev, 1);
  assert.equal(rows.get(KEY).record.allowed, true);
  const v = await heldNow();
  assert.deepEqual(v.rules, ["§5.1"]);
  assert.equal(v.staleVerdict.allowed, true);
});

test("r6: nothing moved after the write: pass, stored once, still current", async () => {
  reset(pr(A, true));
  const r = await run(event);
  assert.equal(r.success, true, r.message);
  assert.equal(state.reads, 3);
  assert.equal(rows.get(KEY).rev, 1);
  assert.equal((await currentVerdict("acme", "shop", 7)).allowed, true);
});

// Review r7 (2026-12-12): the take-back write can fail too, so readers must not rely on it.

const always429 = async () => { hooks.write = always429; too429(); };

test("r7: the pull request turns draft while a pass is stored and every take-back write gets a 429: readers hold it", async () => {
  reset(pr(A, true));
  hooks.set = async () => {
    state.pr = { ...pr(A, true, "2026-12-12T15:00:09Z"), draft: true };
    hooks.write = always429;
  };
  const r = await run(event);
  assert.equal(r.success, false, r.message);
  assert.equal(rows.get(KEY).record.allowed, true);
  const v = await heldNow();
  assert.deepEqual(v.rules, ["§5.1"]);
  assert.match(v.reasons[0], /draft/);
});

test("r7: an approval revoked while a pass is stored and the take-back write gets one 429: retried, the stored record is held", async () => {
  reset(pr(A, true));
  hooks.set = async () => {
    state.pr = pr(A, false);
    hooks.write = async () => too429();
  };
  const r = await run(event);
  assert.equal(r.success, false, r.message);
  const row = rows.get(KEY);
  assert.equal(row.rev, 2);
  assert.equal(row.record.allowed, false);
  assert.deepEqual(row.record.violated, ["§5.1"]);
});

test("r7: the last confirmation read gets a 429: held, and the stored hold does not claim the pull request changed", async () => {
  reset(pr(A, true));
  hooks.set = async () => { state.reread = too429; };
  const r = await run(event);
  assert.equal(r.success, false, r.message);
  const rec = rows.get(KEY).record;
  assert.deepEqual(rec.violated, ["§5.1"]);
  assert.match(rec.reasons[0], /could not confirm/);
  assert.doesNotMatch(rec.reasons[0], /\bchanged/);
});

// Review r8 (2026-12-12): @forge/kvs puts the HTTP status of a failed call in responseDetails.status.
test("r8: a take-back 429 that carries its status only in responseDetails is retried", async () => {
  for (const code of ["THROTTLED", "UNKNOWN_ERROR"]) {
    reset(pr(A, true));
    hooks.set = async () => {
      state.pr = pr(A, false);
      hooks.write = async () => { throw Object.assign(new Error("Request failed"), { code, responseDetails: { status: 429 } }); };
    };
    const r = await run(event);
    assert.equal(r.success, false, r.message);
    const row = rows.get(KEY);
    assert.equal(row.rev, 2, code);
    assert.deepEqual(row.record.violated, ["§5.1"]);
  }
});
