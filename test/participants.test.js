// Review r7 (2026-12-12): only an approval that is clearly true and clearly not the author's counts.
import test from "node:test";
import assert from "node:assert/strict";
import { summarize } from "../src/bitbucket.js";

const base = (participants, author = { uuid: "{author}", account_id: "acc-author" }) => ({ author, participants, source: {}, destination: {} });
const count = (participants, author) => summarize(base(participants, author), []).approvalsByOthers;
const reviewer = { uuid: "{reviewer}", account_id: "acc-reviewer" };

test("participants: a well-formed non-author approval counts once", () => {
  assert.equal(count([{ approved: true, user: reviewer }]), 1);
  assert.equal(count([{ approved: true, user: reviewer }, { approved: true, user: { ...reviewer } }]), 1);
});

test("participants: null entries and non-boolean approvals are not approvals", () => {
  assert.equal(count([null, { approved: true, user: reviewer }]), 1);
  assert.equal(count([{ approved: "false", user: reviewer }]), 0);
  assert.equal(count([{ approved: 1, user: reviewer }]), 0);
});

test("participants: an approval is not counted unless it is known not to be the author's", () => {
  assert.equal(count([{ approved: true, user: { uuid: "{author}" } }]), 0);
  assert.equal(count([{ approved: true, user: { uuid: "{other}", account_id: "acc-author" } }], { account_id: "acc-author" }), 0);
  assert.equal(count([{ approved: true, user: reviewer }], {}), 0);
  assert.equal(count([{ approved: true, user: {} }]), 0);
});

test("participants: a list Bitbucket did not send as an array is an error, not zero approvals", () => {
  assert.throws(() => count({}), /participants/);
  assert.throws(() => count("x"), /participants/);
  assert.equal(count(undefined), 0);
});

// Review r8 (2026-12-12): one reviewer listed twice with different id fields is still one approval.
test("participants: the same reviewer listed with uuid and account_id, then with account_id only, counts once", () => {
  const author = { uuid: "{author}", account_id: "acc-author" };
  const full = { approved: true, user: reviewer };
  const partial = { approved: true, user: { account_id: "acc-reviewer" } };
  assert.equal(count([full, partial], author), 1);
  assert.equal(count([partial, full], author), 1);
  const second = { approved: true, user: { uuid: "{second}", account_id: "acc-second" } };
  assert.equal(count([partial, second, full], author), 2);
});

test("participants: two partial records joined by a later full one are one reviewer", () => {
  const author = { uuid: "{author}", account_id: "acc-author" };
  const byUuid = { approved: true, user: { uuid: "{reviewer}" } };
  const byAccount = { approved: true, user: { account_id: "acc-reviewer" } };
  assert.equal(count([byUuid, byAccount, { approved: true, user: reviewer }], author), 1);
});

test("participants: an id that is not a non-empty string identifies nobody", () => {
  assert.equal(count([{ approved: true, user: { uuid: { a: 1 } } }]), 0);
  assert.equal(count([{ approved: true, user: { uuid: "", account_id: 7 } }]), 0);
  assert.equal(count([{ approved: true, user: reviewer }], { uuid: { a: 1 } }), 0);
});
