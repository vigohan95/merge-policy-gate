import test from "node:test";
import assert from "node:assert/strict";
import { parsePolicy, parseMiniYaml, pathMatches, classifyDependencyDiff, dynamicDependencyFiles, evaluate, findJiraKey, verdictMessage, DEFAULT_POLICY } from "../src/policy.js";
import { policyTemplateText } from "../src/index.js";

const base = { changedFiles: ["src/app.py", "tests/test_app.py"], changedLines: 120, draft: false, approvalsByOthers: 0, dependencyChanges: [], jira: null };

test("plain change under the limits passes", () => {
  const d = evaluate(DEFAULT_POLICY, base);
  assert.equal(d.allowed, true);
  assert.deepEqual(d.violated, []);
  assert.ok(d.rules.includes("§2.1") && d.rules.includes("§3.4"));
});

test("protected path is held without an approval and released with one", () => {
  let d = evaluate(DEFAULT_POLICY, { ...base, changedFiles: ["Dockerfile"] });
  assert.equal(d.allowed, false);
  assert.deepEqual(d.violated, ["§2.1"]);
  d = evaluate(DEFAULT_POLICY, { ...base, changedFiles: ["Dockerfile"], approvalsByOthers: 1 });
  assert.equal(d.allowed, true);
  assert.ok(d.satisfied.includes("§3.6"));
});

test("directory globs and extension globs", () => {
  assert.equal(pathMatches(".github/workflows/ci.yml", [".github/**"]), true);
  assert.equal(pathMatches("docs/x.md", ["*.md"]), false);
  assert.equal(pathMatches("README.md", ["*.md"]), true);
  assert.equal(pathMatches("src/Dockerfile", ["Dockerfile"]), false);
});

test("size limits", () => {
  let d = evaluate(DEFAULT_POLICY, { ...base, changedLines: 401 });
  assert.deepEqual(d.violated, ["§3.4"]);
  const many = Array.from({ length: 21 }, (_, i) => `src/f${i}.py`);
  d = evaluate(DEFAULT_POLICY, { ...base, changedFiles: many, changedLines: 10 });
  assert.deepEqual(d.violated, ["§3.4"]);
});

test("drafts are held", () => {
  const d = evaluate(DEFAULT_POLICY, { ...base, draft: true });
  assert.deepEqual(d.violated, ["§3.5"]);
});

test("dependency classification for requirements and package.json", () => {
  const changes = classifyDependencyDiff("fastapi==0.110.0\nhttpx==0.27.0\n", "fastapi==0.110.3\nhttpx==1.0.0\nnewpkg==1.0\n");
  assert.deepEqual(changes, [
    { package: "fastapi", kind: "patch" },
    { package: "httpx", kind: "major" },
    { package: "newpkg", kind: "add" },
  ]);
  const pj = classifyDependencyDiff('{"dependencies":{"react":"18.2.0"}}', '{"dependencies":{"react":"18.3.1"},"devDependencies":{"vitest":"2.0.0"}}', "package.json");
  assert.deepEqual(pj, [
    { package: "react", kind: "minor" },
    { package: "vitest (devDependencies)", kind: "add" },
  ]);
  let d = evaluate(DEFAULT_POLICY, { ...base, dependencyChanges: [{ package: "httpx", kind: "major" }] });
  assert.deepEqual(d.violated, ["§2.2"]);
  d = evaluate(DEFAULT_POLICY, { ...base, dependencyChanges: [{ package: "fastapi", kind: "patch" }] });
  assert.equal(d.allowed, true);
});

test("jira rule: key presence and optional status", () => {
  const withStatuses = { ...DEFAULT_POLICY, jira_allowed_statuses: ["In Progress", "In Review"] };
  let d = evaluate(withStatuses, { ...base, jira: { key: "KAN-1", found: true, status: "In Progress" } });
  assert.equal(d.allowed, true);
  d = evaluate(withStatuses, { ...base, jira: { key: "KAN-1", found: true, status: "Done" } });
  assert.deepEqual(d.violated, ["§4.1"]);
  d = evaluate(withStatuses, { ...base, jira: { key: "KAN-1", found: true, status: null } });
  assert.equal(d.allowed, true, "status unknown to the merge check: key presence only");
  d = evaluate({ ...DEFAULT_POLICY, jira_required: true }, { ...base, jira: null });
  assert.deepEqual(d.violated, ["§4.1"]);
  d = evaluate(DEFAULT_POLICY, { ...base, jira: { key: "KAN-1", found: true, status: "Done" } });
  assert.equal(d.allowed, true, "default policy does not check status");
});

test("jira key detection", () => {
  assert.equal(findJiraKey("feature/KAN-12-login", "x"), "KAN-12");
  assert.equal(findJiraKey("main", "Fix ABC-7: typo"), "ABC-7");
  assert.equal(findJiraKey("hotfix", "no key"), null);
  assert.equal(findJiraKey("sha256-12", ""), null);
});

test("policy block parsing and defaults", () => {
  const md = policyTemplateText();
  const { policy, source } = parsePolicy(md);
  assert.equal(source, "MERGE-POLICY.md");
  assert.deepEqual(policy.limits, { max_changed_lines: 400, max_changed_files: 20 });
  assert.deepEqual(policy.dependency_bumps.human, ["major", "add", "remove"]);
  assert.equal(policy.block_drafts, true);
  const custom = parsePolicy("# p\n```yaml merge-policy\nlimits:\n  max_changed_lines: 50  # tight\nprotected_paths: ['infra/**']\njira_allowed_statuses: []\n```\n");
  assert.equal(custom.policy.limits.max_changed_lines, 50);
  assert.equal(custom.policy.limits.max_changed_files, 20);
  assert.deepEqual(custom.policy.protected_paths, ["infra/**"]);
  assert.deepEqual(custom.policy.jira_allowed_statuses, []);
  assert.equal(parsePolicy(null).source, "default");
  assert.equal(parsePolicy("no block here").source, "default");
});

test("mini yaml handles quotes, comments and nested lists", () => {
  const y = parseMiniYaml('a: "x # not a comment"\nb: 3 # comment\nc:\n  - one\n  - "two"\nd:\n  k: true\n  l: [1, 2]\n');
  assert.deepEqual(y, { a: "x # not a comment", b: 3, c: ["one", "two"], d: { k: true, l: [1, 2] } });
});

test("verdict message cites rules", () => {
  const d = evaluate(DEFAULT_POLICY, { ...base, changedFiles: ["Dockerfile"] });
  const m = verdictMessage(d, "MERGE-POLICY.md");
  assert.ok(m.startsWith("Merge Policy Gate: held"));
  assert.ok(m.includes("§2.1 protected paths"));
  assert.ok(m.includes("rules=["));
});

test("policy block: info-string form and first-line comment form both parse", () => {
  const a = parsePolicy("# x\n```yaml merge-policy\nblock_drafts: false\n```\n");
  const b = parsePolicy("# x\n```yaml\n# merge-policy\nblock_drafts: false\n```\n");
  const c = parsePolicy("# x\n```yaml\nblock_drafts: false\n```\n");
  assert.equal(a.policy.block_drafts, false);
  assert.equal(b.policy.block_drafts, false);
  assert.equal(c.source, "default");
});

test("dependency classification for pyproject.toml, Cargo.toml and go.mod", () => {
  const pyOld = `[project]
name = "demo"
dependencies = [
  "httpx>=0.27,<1",   # client
  "fastapi==0.110.0",
  "Typing_Extensions",
]
[project.optional-dependencies]
dev = ["pytest~=8.1"]
[tool.poetry.dependencies]
python = "^3.11"
rich = { version = "^13.7", extras = ["jupyter"] }
`;
  const pyNew = pyOld
    .replace('"httpx>=0.27,<1"', '"httpx[http2]>=1.0"')
    .replace('"fastapi==0.110.0"', '"fastapi==0.111.0"')
    .replace('"pytest~=8.1"', '"pytest~=8.1", "ruff>=0.4"')
    .replace('python = "^3.11"', 'python = "^3.12"');
  assert.deepEqual(classifyDependencyDiff(pyOld, pyNew, "pyproject.toml"), [
    { package: "fastapi", kind: "minor" },
    { package: "httpx", kind: "major" },
    { package: "ruff (optional-dependencies.dev)", kind: "add" },
  ]);

  const cargoOld = `[package]
name = "demo"
version = "0.1.0"
[dependencies]
serde = { version = "1.0.197", features = ["derive"] }
tokio = "1.36"
[dev-dependencies.proptest]
version = "1.4"
[target.'cfg(windows)'.dependencies]
winapi = "0.3"
`;
  const cargoNew = cargoOld.replace('tokio = "1.36"', 'tokio = "2.0"').replace('version = "1.0.197"', 'version = "1.0.199"').replace('winapi = "0.3"\n', "");
  assert.deepEqual(classifyDependencyDiff(cargoOld, cargoNew, "Cargo.toml"), [
    { package: "serde", kind: "patch" },
    { package: "tokio", kind: "major" },
    { package: "winapi (target.cfg(windows).dependencies)", kind: "remove" },
  ]);
  // the package's own version is not a dependency
  assert.deepEqual(classifyDependencyDiff(cargoOld, cargoOld.replace('version = "0.1.0"', 'version = "9.0.0"'), "Cargo.toml"), []);

  const goOld = `module example.com/demo

go 1.22

require github.com/google/uuid v1.6.0

require (
\tgithub.com/go-chi/chi/v5 v5.0.12
\tgolang.org/x/text v0.14.0 // indirect
)
`;
  const goNew = goOld.replace("v0.14.0", "v0.15.0").replace("github.com/go-chi/chi/v5 v5.0.12", "github.com/go-chi/chi/v6 v6.0.0");
  assert.deepEqual(classifyDependencyDiff(goOld, goNew, "go.mod"), [
    { package: "github.com/go-chi/chi/v5", kind: "remove" },
    { package: "github.com/go-chi/chi/v6", kind: "add" },
    { package: "golang.org/x/text", kind: "minor" },
  ]);
  assert.equal(DEFAULT_POLICY.dependency_files.includes("go.mod"), true);
  assert.equal(DEFAULT_POLICY.dependency_files.includes("Cargo.toml"), true);
});

test("requirements lines with lower bounds and extras are classified", () => {
  assert.deepEqual(classifyDependencyDiff("httpx>=0.27\nrequests[socks]~=2.31\n", "httpx>=1.0\nrequests[socks]~=2.32\n"), [
    { package: "httpx", kind: "major" },
    { package: "requests", kind: "minor" },
  ]);
});

// Regressions from review (2026-12-05): a bump hidden behind a same-named entry elsewhere in the file must still hold.
test("§2.2 holds a main bump that a same-named optional or target entry used to hide", () => {
  const holds = (changes) => evaluate(DEFAULT_POLICY, { changedFiles: ["x"], changedLines: 1, approvalsByOthers: 0, dependencyChanges: changes });

  const py = (v) => `[project]
name = "demo"
description = """
Talks to services.
httpx==9.9 is mentioned here but is not a dependency.
"""
dependencies = ["httpx==${v}"]
[project.optional-dependencies]
socks = ["httpx==0.27.0"]
[dependency-groups]
dev = [{ include-group = "lint" }, "pytest>=8"]
lint = ["ruff>=0.4"]
`;
  const pyChanges = classifyDependencyDiff(py("0.27.0"), py("1.0.0"), "pyproject.toml");
  assert.deepEqual(pyChanges, [{ package: "httpx", kind: "major" }]);
  assert.equal(holds(pyChanges).violated.includes("§2.2"), true);
  // an include-group entry and description text are not packages
  assert.deepEqual(classifyDependencyDiff(py("0.27.0"), py("0.27.0").replace('include-group = "lint"', 'include-group = "docs"'), "pyproject.toml"), []);

  const cargo = (v) => `[package]
name = "demo"
version = "0.1.0"
[package.metadata.dependencies]
serde = "9"
[dependencies]
tokio = "${v}"
[target.'cfg(unix)'.dependencies]
tokio = "1.36"
`;
  const cargoChanges = classifyDependencyDiff(cargo("1.36"), cargo("2.0"), "Cargo.toml");
  assert.deepEqual(cargoChanges, [{ package: "tokio", kind: "major" }]);
  assert.equal(holds(cargoChanges).violated.includes("§2.2"), true);
  // [package.metadata.*] is free-form tool config, not a dependency table
  assert.deepEqual(classifyDependencyDiff(cargo("1.36"), cargo("1.36").replace('serde = "9"', 'serde = "10"'), "Cargo.toml"), []);
});

test("go.mod replace and exclude changes, quoted paths, bare requirement lines", () => {
  const go = `module example.com/demo

require "golang.org/x/net" v0.20.0 // indirect

replace golang.org/x/net => golang.org/x/net v0.20.0
`;
  // quoting a path is not a change
  assert.deepEqual(classifyDependencyDiff(go, go.replace('"golang.org/x/net" v0.20.0', "golang.org/x/net v0.20.0"), "go.mod"), []);
  assert.deepEqual(classifyDependencyDiff(go, go.replace("=> golang.org/x/net v0.20.0", "=> github.com/fork/net v0.20.0"), "go.mod"), [
    { package: "golang.org/x/net (replace)", kind: "major" },
  ]);
  assert.deepEqual(classifyDependencyDiff(go, go.replace("=> golang.org/x/net v0.20.0", "=> golang.org/x/net v0.20.1"), "go.mod"), [
    { package: "golang.org/x/net (replace)", kind: "patch" },
  ]);
  assert.deepEqual(classifyDependencyDiff(go, go + "\nexclude (\n\tgolang.org/x/net v0.19.0\n)\n", "go.mod"), [
    { package: "golang.org/x/net@v0.19.0 (exclude)", kind: "add" },
  ]);
  assert.deepEqual(classifyDependencyDiff(go, go.replace(/\nreplace .*\n/, "\n"), "go.mod"), [
    { package: "golang.org/x/net (replace)", kind: "remove" },
  ]);

  // a new unpinned line in requirements.txt is an added package; a new -r include changes where packages come from; comments do not count
  assert.deepEqual(classifyDependencyDiff("httpx==0.27.0\n", "httpx==0.27.0\nrich\n-r dev.txt\n# numpy\n"), [
    { package: "(option) -r dev.txt", kind: "add" },
    { package: "rich", kind: "add" },
  ]);
});

test("an unparsable dependency file needs a human", () => {
  const changes = classifyDependencyDiff('[dependencies]\ntokio = "1.36"\n', '[dependencies\ntokio = "2.0"\n', "Cargo.toml");
  assert.deepEqual(changes, [{ package: "Cargo.toml (could not be parsed)", kind: "unparsable" }]);
  assert.equal(evaluate(DEFAULT_POLICY, { ...base, dependencyChanges: changes }).violated.includes("§2.2"), true);
});

// Regressions from review push9 (2026-12-05): each case below used to PASS §2.2 and must now be held.
const held = (changes, policy = DEFAULT_POLICY) => evaluate(policy, { ...base, dependencyChanges: changes }).violated.includes("§2.2");

test("python: entries under different markers are compared separately", () => {
  const py = (v) => `httpx>=0.27,<1 ; python_version < "3.10"\nhttpx>=${v} ; python_version >= "3.10"\n`;
  const c = classifyDependencyDiff(py("0.27"), py("1.0"));
  assert.deepEqual(c, [{ package: 'httpx; python_version>="3.10"', kind: "major" }]);
  assert.equal(held(c), true);
});

test("python: PEP 621 and Poetry main tables do not overwrite each other", () => {
  const py = (v) => `[project]\nname = "demo"\ndependencies = ["httpx==0.27.0"]\n[tool.poetry.dependencies]\npython = "^3.11"\nhttpx = "${v}"\n`;
  const c = classifyDependencyDiff(py("^0.27"), py("^1.0"), "pyproject.toml");
  assert.deepEqual(c, [{ package: "httpx (poetry.dependencies)", kind: "major" }]);
  assert.equal(held(c), true);
});

test("python: a Poetry multiple-constraint array is compared alternative by alternative", () => {
  const py = (v) => `[tool.poetry.dependencies]\nnumpy = [\n  { version = "^1.24", python = "<3.12" },\n  { version = "^${v}", python = ">=3.12" },\n]\n`;
  const c = classifyDependencyDiff(py("1.26"), py("2.0"), "pyproject.toml");
  assert.deepEqual(c, [{ package: "numpy (poetry.dependencies)", kind: "major" }]);
  assert.equal(held(c), true);
  assert.deepEqual(classifyDependencyDiff(py("1.26"), py("1.27"), "pyproject.toml"), [{ package: "numpy (poetry.dependencies)", kind: "minor" }]);
});

test("python: raising only the upper bound by a major version is major", () => {
  const c = classifyDependencyDiff('httpx>=0.27,<1\n', 'httpx>=0.27,<2\n');
  assert.deepEqual(c, [{ package: "httpx", kind: "major" }]);
  assert.equal(held(c), true);
  assert.deepEqual(classifyDependencyDiff('httpx>=0.27,<0.28\n', 'httpx>=0.27,<0.29\n'), [{ package: "httpx", kind: "minor" }]);
});

test("python: moving dynamic dependencies to another file, or to an unknown source, needs a human", () => {
  const py = (file) => `[project]\nname = "demo"\ndynamic = ["dependencies"]\n[tool.setuptools.dynamic]\ndependencies = { file = ["${file}"] }\n`;
  const c = classifyDependencyDiff(py("requirements.in"), py("requirements-unpinned.in"), "pyproject.toml");
  assert.deepEqual(c, [{ package: "(dynamic dependencies)", kind: "major" }]);
  assert.equal(held(c), true);
  assert.deepEqual(dynamicDependencyFiles(py("requirements.in")), ["requirements.in"]);
  // dynamic with no readable source: any change to the file is held
  const unknown = `[project]\nname = "demo"\ndynamic = ["dependencies"]\n[tool.hatch.metadata.hooks.custom]\npath = "deps.py"\n`;
  const c2 = classifyDependencyDiff(unknown, unknown.replace("deps.py", "deps2.py"), "pyproject.toml");
  assert.deepEqual(c2, [{ package: "(dynamic dependencies)", kind: "major" }]);
  assert.equal(held(c2), true);
  // switching from a static list to dynamic drops the packages and adds the dynamic source
  const c3 = classifyDependencyDiff(`[project]\nname = "d"\ndependencies = ["httpx==0.27.0"]\n`, py("requirements.in"), "pyproject.toml");
  assert.deepEqual(c3, [{ package: "(dynamic dependencies)", kind: "add" }, { package: "httpx", kind: "remove" }]);
});

test("cargo: [dependencies.foo] package rename, git ref and path to workspace are source changes", () => {
  const cargo = (body) => `[package]\nname = "demo"\nversion = "0.1.0"\n[dependencies.foo]\n${body}\n`;
  const cases = [
    ['version = "1.2"\npackage = "foo-core"', 'version = "1.2"\npackage = "foo-core-ng"'],
    ['git = "https://example.com/foo.git"\nrev = "1a2b3c"', 'git = "https://example.com/foo.git"\nrev = "9f8e7d"'],
    ['git = "https://example.com/foo.git"\ntag = "v1.2.0"', 'git = "https://example.com/foo.git"\ntag = "v2.0.0"'],
    ['path = "../foo"', "workspace = true"],
  ];
  for (const [a, b] of cases) {
    const c = classifyDependencyDiff(cargo(a), cargo(b), "Cargo.toml");
    assert.deepEqual(c, [{ package: "foo", kind: "major" }], b);
    assert.equal(held(c), true);
  }
  // key order inside the table is not a change
  assert.deepEqual(classifyDependencyDiff(cargo('version = "1.2"\nfeatures = ["x"]'), cargo('features = ["x"]\nversion = "1.2"'), "Cargo.toml"), []);
});

test("go: quoted versions are read and digits in a replace target path are not versions", () => {
  const go = (v) => `module example.com/demo\n\nrequire example.com/lib "${v}"\n`;
  const c = classifyDependencyDiff(go("v1.4.0"), go("v2.0.0"), "go.mod");
  assert.deepEqual(c, [{ package: "example.com/lib", kind: "major" }]);
  assert.equal(held(c), true);
  const rep = (v) => `module example.com/demo\n\nreplace example.com/lib => example.com/fork2 ${v}\n`;
  const c2 = classifyDependencyDiff(rep("v1.4.0"), rep("v2.0.0"), "go.mod");
  assert.deepEqual(c2, [{ package: "example.com/lib (replace)", kind: "major" }]);
  assert.equal(held(c2), true);
  assert.deepEqual(classifyDependencyDiff(rep("v1.4.0"), rep("v1.5.0"), "go.mod"), [{ package: "example.com/lib (replace)", kind: "minor" }]);
});

test("go: retract, tool, toolchain and go lines are outside §2.2", () => {
  const go = `module example.com/demo\n\ngo 1.22\n\nrequire example.com/lib v1.4.0\n`;
  const more = go.replace("go 1.22", "go 1.24\n\ntoolchain go1.24.1") + "\ntool golang.org/x/tools/cmd/stringer\n\nretract (\n\tv1.0.0\n\t[v1.1.0, v1.2.0]\n)\n";
  assert.deepEqual(classifyDependencyDiff(go, more, "go.mod"), []);
});

test("npm: digits in an alias target name are not versions", () => {
  const pj = (v) => JSON.stringify({ dependencies: { lib: v } });
  const c = classifyDependencyDiff(pj("npm:lib2@^1.0.0"), pj("npm:lib3@^1.0.0"), "package.json");
  assert.deepEqual(c, [{ package: "lib", kind: "major" }]);
  assert.equal(held(c), true);
  const c2 = classifyDependencyDiff(pj("npm:lib2@^1.0.0"), pj("npm:lib2@^2.0.0"), "package.json");
  assert.deepEqual(c2, [{ package: "lib", kind: "major" }]);
  assert.deepEqual(classifyDependencyDiff(pj("npm:lib2@^1.0.0"), pj("npm:lib2@^1.1.0"), "package.json"), [{ package: "lib", kind: "minor" }]);
  assert.deepEqual(classifyDependencyDiff(pj("github:acme/lib#v1"), pj("github:acme/lib#v2"), "package.json"), [{ package: "lib", kind: "major" }]);
});

test("unreadable files and lines need a human even when the sizes match or the policy lists no kinds", () => {
  const c = classifyDependencyDiff('[dependencies\ntokio = "1.3"\n', '[dependencies\ntokio = "2.0"\n', "Cargo.toml");
  assert.deepEqual(c, [{ package: "Cargo.toml (could not be parsed)", kind: "unparsable" }]);
  assert.equal(held(c), true);
  const loose = { ...DEFAULT_POLICY, dependency_bumps: { auto: ["patch", "minor", "major"], human: [] } };
  assert.equal(held(c, loose), true);
  const go = (v) => `module example.com/demo\n\nrequire example.com/lib ${v}\n`;
  const c2 = classifyDependencyDiff(go("latest-1"), go("latest-2"), "go.mod");
  assert.deepEqual(c2, [{ package: "go.mod (could not be parsed)", kind: "unparsable" }]);
  assert.equal(held(c2), true);
  assert.deepEqual(classifyDependencyDiff("httpx==0.27\n", "httpx==0.27\n!!not a requirement\n"), [{ package: "requirements.txt (could not be parsed)", kind: "unparsable" }]);
});

test("requirements: URL and local path lines are keyed by themselves", () => {
  assert.deepEqual(classifyDependencyDiff("httpx==0.27\n./vendor/a\n", "httpx==0.27\n./vendor/b\n"), [
    { package: "./vendor/a", kind: "remove" },
    { package: "./vendor/b", kind: "add" },
  ]);
});
