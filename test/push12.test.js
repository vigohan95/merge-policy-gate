// Regressions from review push11 (2026-12-05): each case below used to PASS §2.2 (or leak a timestamp) and must
// now be held or answered as written here.
import test from "node:test";
import assert from "node:assert/strict";
import { classifyDependencyDiff, dependencyChanges, bumpKind, pathMatches, evaluate, DEFAULT_POLICY } from "../src/policy.js";
import { publicJiraView } from "../src/index.js";

const base = { changedFiles: ["x"], changedLines: 10, draft: false, approvalsByOthers: 0, dependencyChanges: [], jira: null };
const held = (changes) => evaluate(DEFAULT_POLICY, { ...base, dependencyChanges: changes }).violated.includes("§2.2");

function repo(oldFiles, newFiles, renames = {}) {
  const reads = [];
  const read = async (side, path) => {
    reads.push(`${side}:${path}`);
    const t = (side === "old" ? oldFiles : newFiles)[path];
    return t === undefined ? null : t;
  };
  const diffstat = [];
  const renamedTo = new Set(Object.values(renames));
  for (const [from, to] of Object.entries(renames)) diffstat.push({ old: { path: from }, new: { path: to } });
  for (const p of new Set([...Object.keys(oldFiles), ...Object.keys(newFiles)])) {
    if (renames[p] || renamedTo.has(p)) continue;
    if (oldFiles[p] !== newFiles[p]) diffstat.push({ old: p in oldFiles ? { path: p } : null, new: p in newFiles ? { path: p } : null });
  }
  return { read, diffstat, reads };
}

const pyproject = (file) => `[project]\nname = "demo"\ndynamic = ["dependencies"]\n[tool.setuptools.dynamic]\ndependencies = { file = ["${file}"] }\n`;
const globPolicy = { ...DEFAULT_POLICY, dependency_files: ["**/pyproject.toml", "**/requirements.txt"] };

test("glob: **/ matches any depth, including none", () => {
  for (const p of ["pyproject.toml", "app/pyproject.toml", "services/app/pyproject.toml"]) assert.equal(pathMatches(p, ["**/pyproject.toml"]), true, p);
  assert.equal(pathMatches("app/pyproject.toml.bak", ["**/pyproject.toml"]), false);
  assert.equal(pathMatches("src/a/b.js", ["src/**/*.js"]), true);
  assert.equal(pathMatches("src/b.js", ["src/**/*.js"]), true);
  assert.equal(pathMatches("docs/x.md", ["*.md"]), false);
});

test("glob-listed pyproject: an unchanged one next to (or above) the only changed file is followed", async () => {
  for (const dir of ["app", "services/app", ""]) {
    const p = (f) => (dir ? `${dir}/${f}` : f);
    const r = repo(
      { [p("pyproject.toml")]: pyproject("deps.txt"), [p("deps.txt")]: "httpx>=0.27,<1\n" },
      { [p("pyproject.toml")]: pyproject("deps.txt"), [p("deps.txt")]: "httpx>=1.0,<2\n" },
    );
    const c = await dependencyChanges(globPolicy, r.diffstat, r.read);
    assert.deepEqual(c, [{ package: "httpx", kind: "major" }], dir || "(root)");
  }
  const r = repo(
    { "app/pyproject.toml": pyproject("reqs/deps.txt"), "app/reqs/deps.txt": "httpx==0.27.0\n" },
    { "app/pyproject.toml": pyproject("reqs/deps.txt"), "app/reqs/deps.txt": "httpx==1.0.0\n" },
  );
  assert.equal(held(await dependencyChanges(globPolicy, r.diffstat, r.read)), true);
});

test("pyproject moved to another directory: each side resolves against its own directory", async () => {
  const r = repo(
    { "app/pyproject.toml": pyproject("deps.txt"), "app/deps.txt": "httpx==0.27.0\n", "lib/deps.txt": "httpx==0.27.0\n" },
    { "lib/pyproject.toml": pyproject("deps.txt"), "app/deps.txt": "httpx==0.27.0\n", "lib/deps.txt": "httpx==1.0.0\n" },
    { "app/pyproject.toml": "lib/pyproject.toml" },
  );
  const c = await dependencyChanges({ ...DEFAULT_POLICY, dependency_files: ["**/pyproject.toml"] }, r.diffstat, r.read);
  assert.equal(held(c), true);
  assert.ok(c.some((x) => x.package === "httpx" && x.kind === "major"), JSON.stringify(c));
  // moved but pointing at a file whose content differs although neither file changed
  const r2 = repo(
    { "app/pyproject.toml": pyproject("deps.txt"), "app/deps.txt": "httpx==0.27.0\n", "lib/deps.txt": "httpx==1.0.0\n" },
    { "lib/pyproject.toml": pyproject("deps.txt"), "app/deps.txt": "httpx==0.27.0\n", "lib/deps.txt": "httpx==1.0.0\n" },
    { "app/pyproject.toml": "lib/pyproject.toml" },
  );
  assert.equal(held(await dependencyChanges({ ...DEFAULT_POLICY, dependency_files: ["**/pyproject.toml"] }, r2.diffstat, r2.read)), true);
});

test("renamed into the pyproject.toml role with the same content: its dependencies now count as added", async () => {
  const r = repo(
    { "app/project.toml": pyproject("deps.txt"), "app/deps.txt": "httpx==1.0.0\n" },
    { "app/pyproject.toml": pyproject("deps.txt"), "app/deps.txt": "httpx==1.0.0\n" },
    { "app/project.toml": "app/pyproject.toml" },
  );
  const c = await dependencyChanges({ ...DEFAULT_POLICY, dependency_files: ["**/pyproject.toml"] }, r.diffstat, r.read);
  assert.equal(held(c), true, JSON.stringify(c));
});

test("a file listed in another format and referenced as requirements is ambiguous", async () => {
  const policy = { ...DEFAULT_POLICY, dependency_files: ["pyproject.toml", "package.json"] };
  const r = repo(
    { "pyproject.toml": pyproject("package.json"), "package.json": '{"dependencies":{"a":"1.0.0"}}' },
    { "pyproject.toml": pyproject("package.json"), "package.json": '{"dependencies":{"a":"1.0.1"}}' },
  );
  const c = await dependencyChanges(policy, r.diffstat, r.read);
  assert.ok(c.some((x) => x.kind === "unparsable" && /referenced as/.test(x.package)), JSON.stringify(c));
});

test("cargo: a wildcard is not a caret; npm: an empty range needs a human", () => {
  assert.equal(bumpKind("1.*", "1.0.*", "cargo"), "major");
  assert.equal(bumpKind("1.2", "1.3", "cargo"), "minor");
  const cargo = (v) => `[package]\nname = "x"\nversion = "0.1.0"\n[dependencies]\nserde = "${v}"\n`;
  assert.equal(held(classifyDependencyDiff(cargo("1.*"), cargo("1.0.*"), "Cargo.toml")), true);
  assert.equal(bumpKind(">=1.2.3 <1.2.4", ">=1.2.4 <1.2.4", "npm"), "major");
  const pj = (v) => JSON.stringify({ dependencies: { a: v } });
  assert.equal(held(classifyDependencyDiff(pj(">=1.2.3 <1.2.4"), pj(">=1.2.4 <1.2.4"), "package.json")), true);
});

test("a dependency file the diffstat says exists but that reads back as null is unparsable", async () => {
  const diffstat = [{ old: { path: "Cargo.toml" }, new: { path: "Cargo.toml" } }];
  const c = await dependencyChanges(DEFAULT_POLICY, diffstat, async () => null);
  assert.deepEqual(c, [{ package: "Cargo.toml (could not be read)", kind: "unparsable" }]);
  assert.equal(held(c), true);
  // a file added by the pull request has no old side, and that is not a read failure
  const added = await dependencyChanges(DEFAULT_POLICY, [{ old: null, new: { path: "requirements.txt" } }], async (side) => (side === "new" ? "httpx==1.0\n" : null));
  assert.deepEqual(added, [{ package: "httpx", kind: "add" }]);
});

test("go: a local directory replace with a version is unparsable", () => {
  const go = "module m\n\nrequire golang.org/x/net v0.20.0\n";
  assert.deepEqual(classifyDependencyDiff(go, go + "replace golang.org/x/net => ../net v0.21.0\n", "go.mod"), [{ package: "go.mod (could not be parsed)", kind: "unparsable" }]);
  assert.deepEqual(classifyDependencyDiff(go + "replace golang.org/x/net => ../net\n", go + "replace golang.org/x/net => ../net v1.0.0\n", "go.mod"), [{ package: "go.mod (could not be parsed)", kind: "unparsable" }]);
  assert.deepEqual(classifyDependencyDiff(go, go + "replace golang.org/x/net => github.com/fork/net v0.21.0\n", "go.mod"), [{ package: "golang.org/x/net (replace)", kind: "add" }]);
});

test("feed ?jira=: updatedAt comes from the records returned, and is left out when none are", () => {
  assert.deepEqual(publicJiraView("KAN-3", []), { key: "KAN-3", pullRequests: [] });
  const prs = [{ evaluatedAt: "2026-12-05T04:29:24.593Z" }, { evaluatedAt: "2026-12-04T01:00:00.000Z" }];
  assert.equal(publicJiraView("KAN-3", prs).updatedAt, "2026-12-05T04:29:24.593Z");
});
