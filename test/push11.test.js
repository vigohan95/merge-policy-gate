// Regressions from review push10 (2026-12-05): each case below used to PASS §2.2 (or misgrade a bump) and must
// now be held or graded as written here.
import test from "node:test";
import assert from "node:assert/strict";
import { classifyDependencyDiff, dependencyChanges, repoPath, bumpKind, evaluate, DEFAULT_POLICY } from "../src/policy.js";

const base = { changedFiles: ["x"], changedLines: 10, draft: false, approvalsByOthers: 0, dependencyChanges: [], jira: null };
const held = (changes) => evaluate(DEFAULT_POLICY, { ...base, dependencyChanges: changes }).violated.includes("§2.2");

// A fake repository: { old: {path: text}, new: {path: text} } plus a diffstat built from the paths that differ.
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

test("dynamic deps: editing only the referenced file is held (root and ./ forms)", async () => {
  for (const ref of ["deps/runtime.txt", "./deps/runtime.txt"]) {
    const r = repo(
      { "pyproject.toml": pyproject(ref), "deps/runtime.txt": "httpx>=0.27,<1\n" },
      { "pyproject.toml": pyproject(ref), "deps/runtime.txt": "httpx>=1.0,<2\n" },
    );
    const c = await dependencyChanges(DEFAULT_POLICY, r.diffstat, r.read);
    assert.deepEqual(c, [{ package: "httpx", kind: "major" }], ref);
    assert.equal(held(c), true);
  }
});

test("dynamic deps: a subdirectory pyproject with ./ resolves to the right file, read once", async () => {
  const policy = { ...DEFAULT_POLICY, dependency_files: ["app/pyproject.toml"] };
  const files = (v, extra = "") => ({ "app/pyproject.toml": pyproject("./deps/runtime.txt") + extra, "app/deps/runtime.txt": `httpx==${v}\n` });
  // pyproject and the file change together
  let r = repo(files("0.27.0"), files("1.0.0", "# touched\n"));
  let c = await dependencyChanges(policy, r.diffstat, r.read);
  assert.deepEqual(c, [{ package: "httpx", kind: "major" }]);
  assert.equal(r.reads.filter((x) => x.endsWith("app/deps/runtime.txt")).length, 2); // one old read, one new read
  // only the file changes
  r = repo(files("0.27.0"), files("1.0.0"));
  c = await dependencyChanges(policy, r.diffstat, r.read);
  assert.deepEqual(c, [{ package: "httpx", kind: "major" }]);
  // nothing referenced changed: the dependency file is not read at all
  r = repo({ ...files("0.27.0"), "README.md": "a" }, { ...files("0.27.0"), "README.md": "b" });
  c = await dependencyChanges(policy, r.diffstat, r.read);
  assert.deepEqual(c, []);
  assert.equal(r.reads.some((x) => x.endsWith("runtime.txt")), false);
});

test("dynamic deps: a file that is also listed, or referenced twice, is classified once", async () => {
  const policy = { ...DEFAULT_POLICY, dependency_files: ["pyproject.toml", "requirements.txt", "sub/pyproject.toml"] };
  const files = (v) => ({ "pyproject.toml": pyproject("requirements.txt"), "sub/pyproject.toml": pyproject("../requirements.txt"), "requirements.txt": `httpx==${v}\n` });
  const r = repo(files("0.27.0"), files("1.0.0"));
  const c = await dependencyChanges(policy, r.diffstat, r.read);
  assert.deepEqual(c, [{ package: "httpx", kind: "major" }]);
});

test("dynamic deps: a renamed dependency file is matched by its old and new path", async () => {
  const r = repo(
    { "pyproject.toml": pyproject("deps/a.txt"), "deps/a.txt": "httpx==0.27.0\n" },
    { "pyproject.toml": pyproject("deps/a.txt"), "deps/b.txt": "httpx==1.0.0\n" },
    { "deps/a.txt": "deps/b.txt" },
  );
  const c = await dependencyChanges(DEFAULT_POLICY, r.diffstat, r.read);
  // push12: the pyproject.toml still points at deps/a.txt, which is gone on the new side
  assert.equal(c.length, 1);
  assert.equal(c[0].kind, "unparsable");
  assert.equal(held(c), true);
});

test("dynamic deps: setup.py next to a pyproject with an unknown dynamic source needs a human", async () => {
  const py = `[project]\nname = "demo"\ndynamic = ["dependencies"]\n`;
  const r = repo({ "pyproject.toml": py, "setup.py": "install_requires=['httpx<1']" }, { "pyproject.toml": py, "setup.py": "install_requires=['httpx<2']" });
  const c = await dependencyChanges(DEFAULT_POLICY, r.diffstat, r.read);
  assert.equal(c.length, 1);
  assert.equal(c[0].kind, "unparsable");
  assert.equal(held(c), true);
});

test("repoPath normalizes ./ and .. and refuses to leave the repository", () => {
  assert.equal(repoPath("app", "./deps/runtime.txt"), "app/deps/runtime.txt");
  assert.equal(repoPath("", "./deps/runtime.txt"), "deps/runtime.txt");
  assert.equal(repoPath("app/sub", "../r.txt"), "app/r.txt");
  assert.equal(repoPath("", "../r.txt"), null);
});

test("npm: ranges are compared as npm expands them", () => {
  const pj = (v) => JSON.stringify({ dependencies: { a: v } });
  const kind = (o, n) => classifyDependencyDiff(pj(o), pj(n), "package.json").map((c) => c.kind);
  assert.deepEqual(kind("1.2.3 - 2.3.4", "1.2.3-2.3.4"), ["major"]); // a range vs one pre-release
  assert.deepEqual(kind("^0.2.3", "^0.3.0"), ["major"]);
  assert.deepEqual(kind("^0.0.3", "^0.0.4"), ["major"]);
  assert.deepEqual(kind("^0.1.x", "^0.2.x"), ["major"]);
  assert.deepEqual(kind("1", "1.0"), ["major"]); // <2.0.0 becomes <1.1.0
  assert.deepEqual(kind("1.x", "1.*"), []); // same set of versions
  assert.deepEqual(kind("^1.2.3", "^1.3.0"), ["minor"]);
  assert.deepEqual(kind("~1.2.3", "~1.2.4"), ["patch"]);
  assert.deepEqual(kind("^0.2.3", "^0.2.4"), ["minor"]);
  assert.deepEqual(kind("workspace:../pkg-1.2.3", "workspace:../pkg-1.2.4"), ["major"]); // a path, not a version
  assert.deepEqual(kind("workspace:^1.2.3", "workspace:^1.2.4"), ["patch"]);
});

test("python and cargo: precision that changes an implied bound is major", () => {
  assert.equal(bumpKind("~=1.2", "~=1.2.0", "python"), "major");
  assert.equal(bumpKind("~=1.2.3", "~=1.2.4", "python"), "patch");
  assert.equal(bumpKind(">=1.2", ">=1.3.1", "python"), "minor"); // a lower bound alone keeps its meaning
  assert.equal(bumpKind("0.2", "0.3", "cargo"), "major");
  assert.equal(bumpKind("1.2", "1.3", "cargo"), "minor");
  assert.equal(bumpKind("1", "1.0", "cargo"), null); // ^1 and ^1.0 are the same range
  assert.equal(bumpKind("~1", "~1.2", "cargo"), "major");
});

test("requirements: two constraints on one package both count; options and editables are sources", () => {
  const two = (lo) => `httpx>=${lo}\nhttpx<1\n`;
  assert.equal(held(classifyDependencyDiff(two("0.27"), two("1.0"))), true);
  const pep = (lo) => `[project]\nname = "d"\ndependencies = ["httpx>=${lo}", "httpx<1"]\n`;
  assert.equal(held(classifyDependencyDiff(pep("0.27"), pep("1.0"), "pyproject.toml")), true);
  assert.deepEqual(classifyDependencyDiff("-r base.txt\n", "-r other.txt\n").map((c) => c.kind).sort(), ["add", "remove"]);
  assert.deepEqual(classifyDependencyDiff("-e ./lib\n", "-e ./lib2\n").map((c) => c.kind).sort(), ["add", "remove"]);
  // continuation lines and hashes do not count as changes of their own
  const hashed = (v, h) => `httpx==${v} \\\n    --hash=sha256:${h}\n`;
  assert.deepEqual(classifyDependencyDiff(hashed("0.27.0", "aaa"), hashed("0.27.1", "bbb")), [{ package: "httpx", kind: "patch" }]);
  // spaces around a marker operator are not a change
  assert.deepEqual(classifyDependencyDiff('httpx==1.0 ; python_version<"3.10"\n', 'httpx==1.0 ; python_version < "3.10"\n'), []);
});

test("go: an unpaired quote or a replace target without a version that is not a path is unparsable", () => {
  const go = 'module m\n\nrequire golang.org/x/net v0.20.0\n';
  assert.deepEqual(classifyDependencyDiff(go, go + 'require golang.org/x/text v0.14.0 "\n', "go.mod"), [{ package: "go.mod (could not be parsed)", kind: "unparsable" }]);
  assert.deepEqual(classifyDependencyDiff(go, go + "replace golang.org/x/net => github.com/fork/net\n", "go.mod"), [{ package: "go.mod (could not be parsed)", kind: "unparsable" }]);
  assert.deepEqual(classifyDependencyDiff(go, go + "replace golang.org/x/net => ../net\n", "go.mod"), [{ package: "golang.org/x/net (replace)", kind: "add" }]);
  // // inside a quoted path is not a comment
  assert.deepEqual(classifyDependencyDiff(go, go + 'require "example.com/a//b" v1.0.0\n', "go.mod"), [{ package: "example.com/a//b", kind: "add" }]);
});
