import test from "node:test";
import assert from "node:assert/strict";
import { parsePolicy, parseMiniYaml, pathMatches, classifyDependencyDiff, evaluate, findJiraKey, verdictMessage, DEFAULT_POLICY } from "../src/policy.js";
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

  // a new unpinned line in requirements.txt is an added package; options and comments are not
  assert.deepEqual(classifyDependencyDiff("httpx==0.27.0\n", "httpx==0.27.0\nrich\n-r dev.txt\n# numpy\n"), [{ package: "rich", kind: "add" }]);
});

test("an unparsable dependency file needs a human", () => {
  const changes = classifyDependencyDiff('[dependencies]\ntokio = "1.36"\n', '[dependencies\ntokio = "2.0"\n', "Cargo.toml");
  assert.equal(changes.length >= 1, true);
  assert.equal(changes.some((c) => DEFAULT_POLICY.dependency_bumps.human.includes(c.kind)), true);
});
