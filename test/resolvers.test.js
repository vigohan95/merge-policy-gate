// Review r7 (2026-12-12): the pull-request card must not say "no verdict stored" when it could not read one.
import test, { mock } from "node:test";
import assert from "node:assert/strict";

const state = { read: null };
mock.module("@forge/resolver", { namedExports: { makeResolver: (d) => d } });
mock.module("@forge/api", { defaultExport: { asApp: () => ({}) }, namedExports: { route: String.raw } });
mock.module("@forge/kvs", { namedExports: { kvs: { get: async () => null, set: async () => {} } } });
mock.module("../src/index.js", {
  namedExports: {
    currentVerdict: async () => state.read(),
    evaluatePR: async () => { throw new Error("Bitbucket 503"); },
    policyTemplateText: () => "",
  },
});
const { handler: resolver } = await import("../src/resolvers.js");
const payload = { repoUuid: "{repo}", prId: 7, workspace: "acme", repo: "shop" };

test("r7 card: a failed read is reported as a read failure, not as no stored verdict", async () => {
  state.read = async () => { throw new Error("storage 500"); };
  const r = await resolver.getVerdict({ payload });
  assert.equal(r.state, "read-error");
  assert.match(r.error, /storage 500/);
});

test("r7 card: nothing stored is still none", async () => {
  state.read = async () => null;
  assert.equal((await resolver.getVerdict({ payload })).state, "none");
});
