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
