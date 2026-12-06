import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parsePolicy, classifyDependencyDiff, evaluate } from "../src/policy.js";

// Facts copied from the public Bitbucket API for hanvigo-dev/gate-demo on 2026-12-06, so the README table
// of what a judge sees on each pull request is pinned to the evaluator, not to memory.
const { policy, source } = parsePolicy(readFileSync(new URL("./fixtures/gate-demo-MERGE-POLICY.md", import.meta.url), "utf8"));
const httpxMajor = classifyDependencyDiff("fastapi==0.110.0\nhttpx==0.27.0\n", "fastapi==0.110.0\nhttpx==1.0.0\n");

const prs = {
  1: { changedFiles: ["docs/NOTES.md", "src/app.py"], changedLines: 6, dependencyChanges: [] },
  2: { changedFiles: ["Dockerfile", "docs/NOTES.md", "requirements.txt"], changedLines: 10, dependencyChanges: httpxMajor },
  3: { changedFiles: ["tests/fixtures/bulk_fixtures.txt"], changedLines: 520, dependencyChanges: [] },
  4: { changedFiles: ["requirements.txt"], changedLines: 2, dependencyChanges: httpxMajor },
};
const facts = (n, approvalsByOthers = 0) => ({ draft: false, jira: null, approvalsByOthers, ...prs[n] });

test("gate-demo policy file parses with the demo's own rules", () => {
  assert.equal(source, "MERGE-POLICY.md");
  assert.equal(policy.limits.max_changed_lines, 400);
  assert.ok(!policy.dependency_files.includes("go.mod"));
  assert.ok(policy.protected_paths.includes("Dockerfile"));
  assert.deepEqual(httpxMajor, [{ package: "httpx", kind: "major" }]);
});

test("gate-demo PRs get the verdicts the README promises", () => {
  assert.deepEqual(evaluate(policy, facts(1)).violated, []);
  assert.deepEqual(evaluate(policy, facts(2)).violated, ["§2.1", "§2.2"]);
  assert.deepEqual(evaluate(policy, facts(3)).violated, ["§3.4"]);
  assert.deepEqual(evaluate(policy, facts(4)).violated, ["§2.2"]);
});

test("a non-author approval releases §2.1 and §2.2 but never the size limit", () => {
  assert.equal(evaluate(policy, facts(2, 1)).allowed, true);
  assert.equal(evaluate(policy, facts(4, 1)).allowed, true);
  assert.deepEqual(evaluate(policy, facts(3, 1)).violated, ["§3.4"]);
});
