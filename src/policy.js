// Pure policy evaluator. No Forge imports here so it can be unit-tested with plain Node.
//
// A repository opts in by committing MERGE-POLICY.md with a fenced block:
//
//   ```yaml
//   # merge-policy
//   protected_paths: ["Dockerfile", ".github/**"]
//   ...
//   ```
//
// The YAML subset we parse is deliberately small (scalars, lists, one level of nesting), so the
// app ships without a YAML dependency and a policy file can never pull in arbitrary code.
import { parse as parseToml } from "smol-toml";
import semver from "semver";

export const DEFAULT_POLICY = Object.freeze({
  version: 1,
  // §2.1 paths that are never merged without a human approval
  protected_paths: [
    "Dockerfile",
    ".dockerignore",
    "bitbucket-pipelines.yml",
    ".github/**",
    "MERGE-POLICY.md",
    "LICENSE",
  ],
  // §2.2 dependency files and which bump kinds need a human
  dependency_files: ["requirements.txt", "requirements-dev.txt", "pyproject.toml", "package.json", "go.mod", "Cargo.toml"],
  dependency_bumps: { auto: ["patch", "minor"], human: ["major", "add", "remove"] },
  // §3.4 size limits
  limits: { max_changed_lines: 400, max_changed_files: 20 },
  // §3.5 draft pull requests are held while this is on
  block_drafts: true,
  // §3.6 approvals: how many non-author approvals count as "a human signed off"
  human_approvals_required: 1,
  // §4.1 linked Jira work item: statuses in which a change may merge; empty list disables the rule
  jira_allowed_statuses: [],
  jira_required: false,
});

// Two spellings are accepted: an info string (```yaml merge-policy) or a first-line comment (```yaml then "# merge-policy").
// Bitbucket's Markdown renderer collapses fences whose info string has a space, so the starter uses the comment form.
const BLOCK_RE = /```yaml(?:[ \t]+merge-policy[ \t]*\r?\n|[ \t]*\r?\n[ \t]*#[ \t]*merge-policy[ \t]*\r?\n)([\s\S]*?)```/;

/** Parse the fenced policy block out of MERGE-POLICY.md. Returns DEFAULT_POLICY when absent. */
export function parsePolicy(markdown) {
  if (!markdown) return { policy: DEFAULT_POLICY, source: "default" };
  const m = BLOCK_RE.exec(markdown);
  if (!m) return { policy: DEFAULT_POLICY, source: "default" };
  const parsed = parseMiniYaml(m[1]);
  const policy = { ...DEFAULT_POLICY, ...parsed };
  policy.limits = { ...DEFAULT_POLICY.limits, ...(parsed.limits || {}) };
  policy.dependency_bumps = { ...DEFAULT_POLICY.dependency_bumps, ...(parsed.dependency_bumps || {}) };
  return { policy, source: "MERGE-POLICY.md" };
}

/**
 * Minimal YAML reader for the policy block: `key: value`, `key: [a, b]`, `key:` followed by
 * `  - item` lines, and `key:` followed by two-space indented `sub: value` lines.
 * Strings may be quoted; numbers and booleans are converted; `#` starts a comment.
 */
export function parseMiniYaml(text) {
  const out = {};
  const lines = text.split(/\r?\n/);
  let i = 0;
  while (i < lines.length) {
    const raw = stripComment(lines[i]);
    i += 1;
    if (!raw.trim()) continue;
    if (/^\s/.test(raw)) continue; // stray indented line without a parent
    const mm = /^([A-Za-z0-9_.-]+):\s*(.*)$/.exec(raw);
    if (!mm) continue;
    const key = mm[1];
    const rest = mm[2];
    if (rest !== "") {
      out[key] = parseScalarOrList(rest);
      continue;
    }
    // Nested block: either a list of "- item" or a map of "sub: value".
    const list = [];
    const map = {};
    let isList = null;
    while (i < lines.length && (/^\s+/.test(lines[i]) || !stripComment(lines[i]).trim())) {
      const sub = stripComment(lines[i]);
      i += 1;
      if (!sub.trim()) continue;
      const li = /^\s+-\s*(.*)$/.exec(sub);
      if (li) {
        isList = true;
        list.push(parseScalar(li[1]));
        continue;
      }
      const kv = /^\s+([A-Za-z0-9_.-]+):\s*(.*)$/.exec(sub);
      if (kv) {
        isList = false;
        map[kv[1]] = parseScalarOrList(kv[2]);
      }
    }
    out[key] = isList ? list : map;
  }
  return out;
}

function stripComment(line) {
  // Remove "# comment" that is not inside quotes.
  let inQ = null;
  for (let k = 0; k < line.length; k += 1) {
    const c = line[k];
    if (inQ) {
      if (c === inQ) inQ = null;
    } else if (c === '"' || c === "'") {
      inQ = c;
    } else if (c === "#" && (k === 0 || /\s/.test(line[k - 1]))) {
      return line.slice(0, k);
    }
  }
  return line;
}

function parseScalarOrList(text) {
  const t = text.trim();
  if (t.startsWith("[") && t.endsWith("]")) {
    const inner = t.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevel(inner).map(parseScalar);
  }
  return parseScalar(t);
}

function splitTopLevel(s) {
  const parts = [];
  let cur = "";
  let inQ = null;
  for (const c of s) {
    if (inQ) {
      cur += c;
      if (c === inQ) inQ = null;
    } else if (c === '"' || c === "'") {
      inQ = c;
      cur += c;
    } else if (c === ",") {
      parts.push(cur);
      cur = "";
    } else {
      cur += c;
    }
  }
  if (cur.trim()) parts.push(cur);
  return parts;
}

function parseScalar(text) {
  const t = text.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return t.slice(1, -1);
  if (t === "true") return true;
  if (t === "false") return false;
  if (t === "null" || t === "~") return null;
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  return t;
}

/** Glob-ish path match: `dir/**`, `*.ext`, exact paths. */
export function pathMatches(path, patterns) {
  for (const pat of patterns || []) {
    if (typeof pat !== "string") continue;
    if (pat.endsWith("/**")) {
      if (path.startsWith(pat.slice(0, -3) + "/")) return true;
    } else if (pat === path) {
      return true;
    } else if (globToRegex(pat).test(path)) {
      return true;
    }
  }
  return false;
}

// `**/` is any number of directories, including none, so `**/pyproject.toml` also matches the root file and
// `services/app/pyproject.toml`; a lone `*` stays inside one directory.
function globToRegex(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      if (glob[i + 2] === "/") { re += "(?:.*/)?"; i += 2; } else { re += ".*"; i += 1; }
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

// ---- dependency bumps ---------------------------------------------------------------------

// Each parser returns { key: { source, range } }. The key says where the dependency is declared and under which
// environment marker ("name" for the main list, "name; marker (where)" otherwise), so a main dependency and a
// same-named optional, group, target or other-marker entry are compared separately and one cannot hide a bump of
// the other. `range` is the whole version constraint as written (both bounds, every Poetry alternative); `source`
// is everything else that decides what gets installed (registry alias, git ref, path, `workspace = true`, extras,
// a replace target). A source change counts as major; a range change is graded by its version numbers only when
// the rest of the constraint is identical, otherwise it is major too. A file that cannot be read on either side is
// reported with kind "unparsable", which always needs a human whatever the policy lists.

/** Return [{ package, kind }] with kind in patch | minor | major | add | remove | unparsable. */
export function classifyDependencyDiff(oldText, newText, fileName = "requirements.txt", format = String(fileName).split("/").pop()) {
  const base = PARSERS[format] ? format : "requirements.txt";
  let oldMap, newMap;
  try {
    oldMap = pins(oldText, base);
    newMap = pins(newText, base);
  } catch {
    return oldText === newText ? [] : [{ package: `${fileName} (could not be parsed)`, kind: "unparsable" }];
  }
  const eco = ECOSYSTEM[base] || "python";
  const names = new Set([...Object.keys(oldMap), ...Object.keys(newMap)]);
  const out = [];
  for (const name of [...names].sort()) {
    const o = oldMap[name];
    const n = newMap[name];
    if (!o) out.push({ package: name, kind: "add" });
    else if (!n) out.push({ package: name, kind: "remove" });
    else if (o.source !== n.source) out.push({ package: name, kind: "major" });
    else if (o.range !== n.range) {
      const kind = bumpKind(o.range, n.range, eco);
      if (kind) out.push({ package: name, kind });
    }
  }
  return out;
}

const ECOSYSTEM = { "package.json": "npm", "Cargo.toml": "cargo", "go.mod": "go" };

const PARSERS = {
  "package.json": packageJsonPins,
  "requirements.txt": requirementsPins,
  "pyproject.toml": (t) => tomlPins(t, pyprojectFrom),
  "Cargo.toml": (t) => tomlPins(t, cargoFrom),
  "go.mod": goModPins,
};

function pins(text, base) {
  if (!text) return {};
  return (PARSERS[base] || requirementsPins)(text);
}

// The same package declared twice under the same key (`httpx>=1` and `httpx<2` on two lines) is one dependency
// with both constraints; the second line must not replace the first.
function addPin(map, key, p) {
  const prev = map[key];
  map[key] = prev ? { range: [prev.range, p.range].filter(Boolean).join(","), source: `${prev.source}|${p.source}` } : p;
}

const at = (name, where) => (where ? `${name} (${where})` : name);
const pin = (range = "", source = "") => ({ range: String(range).replace(/\s+/g, ""), source });
// Stable text for a table's non-version fields, so key order in the file does not count as a change.
const canon = (v) => (Array.isArray(v) ? `[${v.map(canon).join(",")}]` : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${k}=${canon(v[k])}`).join(",")}}` : JSON.stringify(v));

/**
 * requirements*.txt: one PEP 508 requirement per logical line (a trailing backslash continues it). `--hash` values
 * are dropped (they change with every release). Every other option line (-r, -c, -e, --index-url, ...) changes
 * where packages come from, so it is kept as an entry keyed by itself: adding, dropping or editing one needs review.
 */
function requirementsPins(text) {
  const map = {};
  for (const raw of String(text).replace(/\\\r?\n/g, " ").split(/\r?\n/)) {
    const line = raw.replace(/(^|\s)#.*$/, "").replace(/(^|\s)--hash[=\s]+\S+/g, " ").trim().replace(/\s+/g, " ");
    if (!line) continue;
    if (line.startsWith("-")) { addPin(map, `(option) ${line}`, pin("", "option")); continue; }
    // A URL or a local path without a name is keyed by itself, so adding, dropping or repointing one is seen.
    if (/^[a-z+]+:\/\//i.test(line) || /^\.{0,2}\//.test(line)) { addPin(map, line, pin("", "direct")); continue; }
    const p = pep508(line);
    if (!p) throw new Error(`unreadable requirement: ${line}`);
    addPin(map, p.key, p.pin);
  }
  return map;
}

/**
 * npm: `npm:real-name@range` aliases, git/URL/file/link specs and `workspace:<path>` are sources; the rest is a
 * range, kept with its spaces because `1.2.3 - 2.3.4` (a range) and `1.2.3-2.3.4` (one pre-release) differ.
 */
function npmPin(v) {
  const s = String(v).trim().replace(/\s+/g, " ");
  const alias = /^npm:((?:@[^/@\s]+\/)?[^@\s]+)(?:@(.*))?$/.exec(s);
  if (alias) return { range: alias[2] || "", source: `npm:${alias[1]}` };
  const ws = /^workspace:(.*)$/.exec(s);
  if (ws) return ["*", "^", "~"].includes(ws[1]) || semver.validRange(ws[1]) ? { range: ws[1], source: "workspace:" } : pin("", s);
  if (/^(?:[a-z+]+:|\.{0,2}\/|~\/)/i.test(s) || /^[^@\s/]+\/[^\s]+$/.test(s)) return pin("", s); // git, URL, file:, link:, paths, user/repo
  return { range: s, source: "" };
}

function packageJsonPins(text) {
  const j = JSON.parse(text);
  const map = {};
  for (const section of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    for (const [k, v] of Object.entries(j[section] || {})) addPin(map, at(k.toLowerCase(), section === "dependencies" ? "" : section), npmPin(v));
  }
  return map;
}

const pyName = (n) => String(n).toLowerCase().replace(/[-_.]+/g, "-");

/**
 * PEP 508 string such as `httpx[http2]>=0.27,<1 ; python_version < "3.10"` → { key, pin }. The marker is part of
 * the key (two lines for two Python versions are two dependencies); extras and a direct URL are the source.
 */
function pep508(spec) {
  const m = /^\s*([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)\s*(\[[^\]]*\])?\s*(.*)$/.exec(spec);
  if (!m) return null;
  let rest = m[3];
  let marker = "";
  const semi = rest.indexOf(";");
  if (semi >= 0) {
    marker = rest.slice(semi + 1).trim().replace(/'/g, '"').replace(/\s*(===|==|!=|<=|>=|~=|<|>)\s*/g, "$1").replace(/\s+/g, " ");
    rest = rest.slice(0, semi);
  }
  rest = rest.trim();
  const extras = m[2] ? m[2].replace(/\s+/g, "").toLowerCase() : "";
  let source = extras;
  let range = rest;
  if (rest.startsWith("@")) {
    source = `${extras}@${rest.slice(1).trim()}`;
    range = "";
  } else if (rest && !/^\(?\s*(===|==|~=|>=|<=|!=|<|>)/.test(rest)) {
    return null;
  }
  range = range.replace(/^\(|\)$/g, "");
  return { key: pyName(m[1]) + (marker ? `; ${marker}` : ""), pin: pin(range, source) };
}

function tomlPins(text, collect) {
  const map = {};
  collect(parseToml(text), (key, where, p) => addPin(map, at(key, where), p));
  return map;
}

const isTable = (v) => v && typeof v === "object" && !Array.isArray(v);
const withoutVersion = (t) => Object.fromEntries(Object.entries(t).filter(([k]) => k !== "version"));

/**
 * A Cargo or Poetry entry: `"1.2"`, `{ version = "1.2", git = ..., package = ..., workspace = true, ... }`, or a
 * Poetry array of such tables (one per Python version or platform). Every alternative's range is kept, joined by
 * " | ", and every non-version field is the source.
 */
function entryPin(v) {
  if (typeof v === "string") return pin(v);
  if (isTable(v)) return pin(typeof v.version === "string" ? v.version : "", canon(withoutVersion(v)));
  if (Array.isArray(v)) {
    const parts = v.map(entryPin);
    return pin(parts.map((p) => p.range).join("|"), `[${parts.map((p) => p.source).join(",")}]`);
  }
  return pin("", canon(v));
}

/** pyproject.toml: PEP 621 [project] dependencies and optional-dependencies, PEP 735 [dependency-groups], Poetry tables, dynamic sources. */
function pyprojectFrom(doc, put) {
  const strings = (list, where) => {
    for (const s of Array.isArray(list) ? list : []) {
      if (typeof s !== "string") continue; // PEP 735 `{ include-group = "x" }` names a group, not a package
      const p = pep508(s);
      if (!p) throw new Error(`unreadable requirement: ${s}`);
      put(p.key, where, p.pin);
    }
  };
  strings(doc.project?.dependencies, "");
  for (const [extra, list] of Object.entries(isTable(doc.project?.["optional-dependencies"]) ? doc.project["optional-dependencies"] : {})) {
    strings(list, `optional-dependencies.${extra}`);
  }
  for (const [group, list] of Object.entries(isTable(doc["dependency-groups"]) ? doc["dependency-groups"] : {})) {
    strings(list, `dependency-groups.${group}`);
  }
  const poetry = doc.tool?.poetry;
  const poetryTable = (table, where) => {
    for (const [name, v] of Object.entries(isTable(table) ? table : {})) {
      if (name.toLowerCase() !== "python") put(pyName(name), where, entryPin(v));
    }
  };
  poetryTable(poetry?.dependencies, "poetry.dependencies");
  poetryTable(poetry?.["dev-dependencies"], "poetry.dev-dependencies");
  for (const [group, g] of Object.entries(isTable(poetry?.group) ? poetry.group : {})) poetryTable(g?.dependencies, `poetry.group.${group}`);

  // Dependencies declared `dynamic` come from somewhere else. Where that is (setuptools `file = [...]`) is recorded,
  // so pointing it at another file needs a human; when the gate cannot tell where they come from (a build backend
  // plugin, setup.py), any change to this file needs a human, because the dependency list may have moved with it.
  const dyn = (Array.isArray(doc.project?.dynamic) ? doc.project.dynamic : []).filter((f) => f === "dependencies" || f === "optional-dependencies");
  if (dyn.length) {
    const st = doc.tool?.setuptools?.dynamic || {};
    const known = dyn.every((f) => isTable(st[f]) && (f === "optional-dependencies" ? Object.values(st[f]).every((e) => isTable(e) && e.file) : st[f].file));
    put("(dynamic dependencies)", "", pin("", known ? canon(Object.fromEntries(dyn.map((f) => [f, st[f]]))) : `unresolved:${hashText(canon(doc))}`));
  }
}

/**
 * Where a pyproject.toml's dynamic dependencies come from: `files` (setuptools `file = [...]`, relative to the
 * pyproject.toml) and `unknown` when some dynamic dependency field names no file (a build backend plugin, setup.py).
 */
export function dynamicDependencySources(pyprojectText) {
  try {
    const doc = parseToml(String(pyprojectText || ""));
    const dyn = (Array.isArray(doc.project?.dynamic) ? doc.project.dynamic : []).filter((f) => f === "dependencies" || f === "optional-dependencies");
    const st = doc.tool?.setuptools?.dynamic || {};
    const files = [];
    const groups = {};
    let unknown = false;
    const add = (group, e) => {
      const list = [].concat(e?.file || []).filter((f) => typeof f === "string");
      if (!list.length) unknown = true;
      files.push(...list);
      groups[group] = list;
    };
    if (dyn.includes("dependencies")) add("dependencies", st.dependencies);
    if (dyn.includes("optional-dependencies")) {
      const opt = isTable(st["optional-dependencies"]) ? Object.entries(st["optional-dependencies"]) : [];
      if (!opt.length) unknown = true;
      for (const [name, e] of opt) add(`optional-dependencies.${name}`, e);
    }
    return { files: [...new Set(files)], groups, unknown };
  } catch {
    return { files: [], groups: {}, unknown: false };
  }
}

/** Files that hold dynamic dependencies (setuptools `file = [...]`), relative to the pyproject.toml. */
export function dynamicDependencyFiles(pyprojectText) {
  return dynamicDependencySources(pyprojectText).files;
}

/** Join a path relative to `dir` into a repository path ("app/./deps/x.txt" -> "app/deps/x.txt"); null if it leaves the repository. */
export function repoPath(dir, rel) {
  const parts = [];
  for (const seg of `${dir}/${rel}`.replace(/\\/g, "/").split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return parts.join("/");
}

/**
 * Every §2.2 change of one pull request. `diffstat` is Bitbucket's list ({ old: {path}, new: {path} }), `read(side,
 * path)` returns a file's text on the destination ("old") or source ("new") commit, or null when it is not there.
 *
 * 1. Files the policy lists as dependency files are compared old path against new path, so a rename is one change.
 *    A side the diffstat says exists but that reads back as null is unparsable, not empty. A rename that changes
 *    the file's role (`project.toml` -> `pyproject.toml`, or into another format) compares what each side declares
 *    in its own role, so dependencies that only now take effect count as added.
 * 2. pyproject.toml files are followed for setuptools `dynamic` dependency files: every one the policy names by an
 *    exact path (read even when unchanged), every one the pull request touches, and, for a glob such as
 *    `**\/pyproject.toml`, the pyproject.toml in the directory of each changed file and in each of its parents.
 *    Each side is resolved against its own directory, so moving a pyproject.toml re-points its relative files.
 *    When both sides point at the same files, each changed one is classified as requirements; when they point at
 *    different files, everything the old side pointed at is compared with everything the new side points at.
 *    When the dynamic source is unknown, a changed setup.py or setup.cfg next to it needs a human.
 * Each comparison runs once (one changed file at one path, or one project's old files against its new ones), however
 * many pyproject.toml files share it; a file that is both listed
 * in another format and referenced as a requirements file is reported as ambiguous and needs a human.
 */
export async function dependencyChanges(policy, diffstat, read) {
  const patterns = (policy.dependency_files || []).filter((p) => typeof p === "string");
  const isDep = (p) => Boolean(p) && pathMatches(p, patterns);
  const base = (p) => String(p).split("/").pop();
  const isPyproject = (p) => Boolean(p) && base(p) === "pyproject.toml";
  const formatOf = (p) => (PARSERS[base(p)] ? base(p) : "requirements.txt");
  const dirOf = (p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
  const byPath = new Map();
  const touching = new Map(); // path -> every entry with that path on either side (a rename away plus a new file)
  const entries = [];
  for (const e of diffstat || []) {
    const ent = { old: e.old?.path || null, new: e.new?.path || null };
    if (!ent.old && !ent.new) continue;
    entries.push(ent);
    for (const p of [ent.old, ent.new]) {
      if (!p) continue;
      byPath.set(p, ent);
      if (!touching.has(p)) touching.set(p, []);
      if (!touching.get(p).includes(ent)) touching.get(p).push(ent);
    }
  }
  const cache = new Map();
  const readOnce = (side, path) => {
    const k = `${side}:${path}`;
    if (!cache.has(k)) cache.set(k, Promise.resolve(read(side, path)));
    return cache.get(k);
  };
  const textsOf = (ent) => Promise.all([ent.old ? readOnce("old", ent.old) : null, ent.new ? readOnce("new", ent.new) : null]);
  const out = [];
  const done = new Map(); // entry -> format it was classified as
  const unreadable = (ent, o, n) => (ent.old && (o === null || o === undefined)) || (ent.new && (n === null || n === undefined));

  const classify = async (ent, format) => {
    if (done.has(ent)) {
      if (format && done.get(ent) !== format) {
        out.push({ package: `${ent.new || ent.old} (listed as ${done.get(ent)}, referenced as ${format})`, kind: "unparsable" });
      }
      return;
    }
    const [o, n] = await textsOf(ent);
    const name = ent.new || ent.old;
    if (unreadable(ent, o, n)) {
      done.set(ent, format || formatOf(name));
      out.push({ package: `${name} (could not be read)`, kind: "unparsable" });
      return;
    }
    if (format) {
      done.set(ent, format);
      out.push(...classifyDependencyDiff(o, n, name, format));
      return;
    }
    const of = isDep(ent.old) ? formatOf(ent.old) : null;
    const nf = isDep(ent.new) ? formatOf(ent.new) : null;
    done.set(ent, nf || of);
    if (of && nf && of !== nf) {
      out.push({ package: `${ent.old} -> ${ent.new} (dependency file format changed)`, kind: "major" });
      return;
    }
    // A side that is not a dependency file declares nothing: renaming into the role adds, out of it removes.
    out.push(...classifyDependencyDiff(of ? o : null, nf ? n : null, name, nf || of));
  };

  for (const ent of entries) if (isDep(ent.new) || isDep(ent.old)) await classify(ent);

  // pyproject.toml files to follow, by path; a path in the diff stands for its whole entry (both sides).
  const pyprojects = new Set();
  for (const pat of patterns) if (!/[*?]/.test(pat) && isPyproject(pat)) pyprojects.add(pat);
  for (const ent of entries) for (const p of [ent.old, ent.new]) if (isDep(p) && isPyproject(p)) pyprojects.add(p);
  if (patterns.some((pat) => /[*?]/.test(pat) && pathMatches("pyproject.toml", [pat.replace(/^.*\//, "")]))) {
    for (const ent of entries) {
      for (const p of [ent.old, ent.new]) {
        if (!p) continue;
        for (let d = dirOf(p); ; d = dirOf(d)) {
          const cand = d ? `${d}/pyproject.toml` : "pyproject.toml";
          if (isDep(cand)) pyprojects.add(cand);
          if (!d) break;
        }
      }
    }
  }
  // The probe budget counts lookups, not findings: a docs-only pull request in a deep tree makes many lookups that
  // all come back empty. They run in parallel; only past the budget is the pull request sent to a human, with its
  // own reason.
  // 80 keeps one evaluation well under Forge's 100-request-per-invocation egress default even if Bitbucket reads count.
  const PROBE_BUDGET = 80;
  const probes = [...pyprojects].filter((p) => !byPath.has(p));
  if (probes.length > PROBE_BUDGET) {
    out.push({ package: `too many directories to search for pyproject.toml (${probes.length}, budget ${PROBE_BUDGET})`, kind: "unparsable" });
    return out;
  }
  for (let i = 0; i < probes.length; i += 10) await Promise.all(probes.slice(i, i + 10).map((p) => readOnce("old", p)));

  const seen = new Set();
  const combined = new Set();
  const pathDone = new Set();
  for (const path of pyprojects) {
    const ent = byPath.get(path);
    if (ent && seen.has(ent)) continue;
    if (ent) seen.add(ent);
    const oldPath = ent ? ent.old : path;
    const newPath = ent ? ent.new : path;
    let oldText = null;
    let newText = null;
    if (ent) [oldText, newText] = await textsOf(ent);
    else oldText = newText = await readOnce("old", path); // not in the diff, so the same on both sides (null if absent)
    // Only a pyproject.toml declares dynamic dependencies; the other side of a rename into or out of the name does not.
    const none = { files: [], groups: {}, unknown: false };
    const oldSrc = isPyproject(oldPath) ? dynamicDependencySources(oldText) : none;
    const newSrc = isPyproject(newPath) ? dynamicDependencySources(newText) : none;
    const resolve = (src, p) => src.files.map((rel) => repoPath(dirOf(p), rel));
    const resolveGroups = (src, p) => Object.fromEntries(Object.entries(src.groups).map(([g, l]) => [g, l.map((rel) => repoPath(dirOf(p), rel))]));
    const oldRefs = oldPath ? resolve(oldSrc, oldPath) : [];
    const newRefs = newPath ? resolve(newSrc, newPath) : [];
    const oldGroups = oldPath ? resolveGroups(oldSrc, oldPath) : {};
    const newGroups = newPath ? resolveGroups(newSrc, newPath) : {};
    if (oldRefs.includes(null) || newRefs.includes(null)) {
      out.push({ package: `${newPath || oldPath} (dynamic dependency file outside the repository)`, kind: "unparsable" });
      continue;
    }
    // Same files in each group, not just the same files: a file moved from the default install to an extra changes
    // what gets installed even when the set of files is unchanged.
    const groupNames = [...new Set([...Object.keys(oldGroups), ...Object.keys(newGroups)])].sort();
    const groupKey = (gs) => JSON.stringify(groupNames.map((g) => [g, [...(gs[g] || [])].sort()]));
    const same = groupKey(oldGroups) === groupKey(newGroups);
    if (same) {
      for (const r of oldRefs) {
        const ts = touching.get(r) || [];
        if (!ts.length) continue;
        const target = ts[0];
        if (ts.length === 1 && (target.old === target.new || !target.old || !target.new)) {
          await classify(target, "requirements.txt");
        } else if (!pathDone.has(r)) {
          // The referenced file was renamed while the pyproject.toml still points at the old path (and maybe a
          // new file was written there): what gets installed is what sits at that path on each side, which on
          // the new side may be nothing.
          pathDone.add(r);
          for (const t of ts) if (!done.has(t)) done.set(t, "requirements.txt");
          const o = await readOnce("old", r);
          const n = await readOnce("new", r);
          if (o === null || o === undefined || n === null || n === undefined) out.push({ package: `${r} (dynamic dependency file of ${newPath || oldPath} missing after the change)`, kind: "unparsable" });
          else out.push(...classifyDependencyDiff(o, n, r, "requirements.txt"));
        }
      }
    } else {
      // The pyproject points somewhere else now (moved, re-pointed, or dynamic only on one side): compare what the
      // old side installed with what the new side installs, file contents included even where they did not change.
      // Each group (dependencies, every extra) is compared on its own, so files swapped between groups show up.
      const key = `${groupKey(oldGroups)}=>${groupKey(newGroups)}`;
      if (!combined.has(key)) {
        combined.add(key);
        const gather = async (side, refs) => {
          const parts = [];
          for (const r of refs) {
            const t = await readOnce(side, r);
            if (t === null || t === undefined) return null;
            parts.push(t);
          }
          return parts.join("\n");
        };
        for (const g of groupNames) {
          const o = await gather("old", oldGroups[g] || []);
          const n = await gather("new", newGroups[g] || []);
          if (o === null || n === null) out.push({ package: `${newPath || oldPath} (dynamic dependency file could not be read)`, kind: "unparsable" });
          else out.push(...classifyDependencyDiff(o, n, `${newPath || oldPath} ${g}`, "requirements.txt"));
        }
        // This compared one project's old files with its new ones; another pyproject.toml that reads one of the same
        // files at the same path on both sides still needs its own comparison, so nothing is marked done here.
        for (const r of new Set([...oldRefs, ...newRefs])) {
          const target = byPath.get(r);
          if (target && done.has(target) && done.get(target) !== "requirements.txt") {
            out.push({ package: `${r} (listed as ${done.get(target)}, referenced as requirements.txt)`, kind: "unparsable" });
          }
        }
      }
    }
    if (oldSrc.unknown || newSrc.unknown) {
      for (const p of new Set([oldPath, newPath].filter(Boolean).map(dirOf))) {
        for (const name of ["setup.py", "setup.cfg"]) {
          const target = byPath.get(p ? `${p}/${name}` : name);
          if (target && !done.has(target)) {
            done.set(target, "setup");
            out.push({ package: `${target.new || target.old} (dynamic dependencies of ${newPath || oldPath}, source not readable)`, kind: "unparsable" });
          }
        }
      }
    }
  }
  return out;
}

function hashText(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16);
}

const CARGO_TABLES = ["dependencies", "dev-dependencies", "build-dependencies"];

/** Cargo.toml: [dependencies], [dev-dependencies], [build-dependencies], their [target.<cfg>] forms and [workspace.dependencies]. */
function cargoFrom(doc, put) {
  const tables = (owner, prefix) => {
    for (const t of CARGO_TABLES) {
      for (const [name, v] of Object.entries(isTable(owner?.[t]) ? owner[t] : {})) {
        put(name, prefix + (t === "dependencies" && !prefix ? "" : t), entryPin(v));
      }
    }
  };
  tables(doc, "");
  for (const [cfg, owner] of Object.entries(isTable(doc.target) ? doc.target : {})) tables(owner, `target.${cfg}.`);
  for (const [name, v] of Object.entries(isTable(doc.workspace?.dependencies) ? doc.workspace.dependencies : {})) {
    put(name, "workspace.dependencies", entryPin(v));
  }
}

/**
 * Split a go.mod line into tokens the way the go command reads it: "quoted" and `raw` strings are unquoted, `//`
 * starts a comment only outside them, and a character that cannot start a token (an unpaired quote) makes the
 * line unreadable instead of being skipped.
 */
function goTokens(line) {
  const out = [];
  let i = 0;
  while (i < line.length) {
    const rest = line.slice(i);
    const ws = /^\s+/.exec(rest);
    if (ws) { i += ws[0].length; continue; }
    if (rest.startsWith("//")) break;
    let m;
    if ((m = /^"((?:[^"\\]|\\.)*)"/.exec(rest))) out.push(JSON.parse(m[0]));
    else if ((m = /^`([^`]*)`/.exec(rest))) out.push(m[1]);
    else if ((m = /^=>/.exec(rest))) out.push("=>");
    else if ((m = /^(?:(?!\/\/|=>)[^\s"`])+/.exec(rest))) out.push(m[0]);
    else throw new Error(`unreadable go.mod line: ${line}`);
    i += m[0].length;
  }
  return out;
}

const GO_VERSION = /^v\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]*)?$/;
// A replace target without a version must be a directory on disk.
const GO_LOCAL_PATH = /^(?:\.\.?(?:[\\/]|$)|\/|[A-Za-z]:[\\/])/;

/**
 * go.mod: `require`, `replace` and `exclude` directives, single-line and in blocks. A /v2 path change shows as
 * remove + add; a replace target path is the source and its version the range; adding or dropping an exclude needs
 * review too. A line of one of these three directives that cannot be read makes the whole file unparsable.
 * `module`, `go`, `toolchain`, `tool`, `retract`, `godebug` and `ignore` are outside §2.2.
 */
function goModPins(text) {
  const map = {};
  let block = null;
  for (const raw of text.split(/\r?\n/)) {
    const toks = goTokens(raw);
    if (!toks.length) continue;
    let verb;
    let args;
    if (block) {
      if (toks.length === 1 && toks[0] === ")") { block = null; continue; }
      verb = block;
      args = toks;
    } else {
      verb = toks[0];
      if (toks.length === 2 && toks[1] === "(") { block = verb; continue; }
      if (toks[1] === "(") throw new Error(`unreadable go.mod line: ${raw}`);
      args = toks.slice(1);
    }
    if (verb === "require") {
      if (args.length !== 2 || !GO_VERSION.test(args[1])) throw new Error(`unreadable require: ${raw}`);
      map[args[0]] = pin(args[1]);
    } else if (verb === "exclude") {
      if (args.length !== 2 || !GO_VERSION.test(args[1])) throw new Error(`unreadable exclude: ${raw}`);
      map[`${args[0]}@${args[1]} (exclude)`] = pin("", "excluded");
    } else if (verb === "replace") {
      const arrow = args.indexOf("=>");
      const left = args.slice(0, arrow);
      const right = args.slice(arrow + 1);
      const okLeft = left.length === 1 || (left.length === 2 && GO_VERSION.test(left[1]));
      // A local directory takes no version (the go command rejects `=> ../dir v1.2.3`); a module path needs one.
      const okRight = right.length === 1 ? GO_LOCAL_PATH.test(right[0]) : right.length === 2 && GO_VERSION.test(right[1]) && !GO_LOCAL_PATH.test(right[0]);
      if (arrow < 1 || !okLeft || !okRight) throw new Error(`unreadable replace: ${raw}`);
      map[at(left[0] + (left[1] ? `@${left[1]}` : ""), "replace")] = pin(right[1] || "", `=> ${right[0]}`);
    }
  }
  if (block) throw new Error("unterminated go.mod block");
  return map;
}

// A version inside a constraint: digits and dots, optionally after a `v`, not glued to a word ("lib2", "rc.1").
const VERSION_IN_RANGE = /(?<![A-Za-z0-9.])v?(\d+(?:\.\d+)*)/g;

/**
 * Turn a constraint into the comparators it stands for, so equivalent spellings compare equal and an implied bound
 * is visible. npm ranges go through npm's own semver (`^0.2.3` is `>=0.2.3 <0.3.0-0`, `1.2.3 - 2.3.4` is a range,
 * `1.2.3-2.3.4` one pre-release). Cargo requirements are npm-like once a bare version is read as `^`. Python keeps
 * its text, but a `~=` version and a `==X.*` prefix carry their precision (`~=1.2` allows 1.9, `~=1.2.0` does not).
 * Returns null when the constraint cannot be read.
 */
function expandRange(r, eco) {
  if (eco === "npm" || eco === "cargo") {
    let s = String(r);
    // Only a bare version is a caret requirement in Cargo; `1.*` keeps its wildcard meaning (all of 1.x).
    if (eco === "cargo") s = s.split(",").map((c) => c.trim()).map((c) => (/^\d+(?:\.\d+){0,2}(?:[-+][0-9A-Za-z.+-]*)?$/.test(c) ? `^${c}` : c)).join(" ");
    try {
      return new semver.Range(s).range || "*";
    } catch {
      return null;
    }
  }
  return String(r);
}

/** Index of the first component that differs, or -1. Missing components count as 0. */
function firstDiff(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] || 0) !== (b[i] || 0)) return i;
  return -1;
}

/**
 * Grade a change of constraint; null means the two constraints are the same set of versions. After expansion the
 * constraint must keep its shape (same operators, same number of versions, same precision where precision means
 * something, same pre-release text); then each version is compared with its counterpart and the largest step wins,
 * so moving only the upper bound from <1 to <2 is major. Any other change of shape is major. For npm and Cargo a
 * change in the leftmost non-zero component is major (`^0.2` to `^0.3` and `^0.0.3` to `^0.0.4` do not overlap),
 * as both treat it as the breaking one.
 */
export function bumpKind(oldR, newR, eco = "python") {
  const o = expandRange(oldR, eco);
  const n = expandRange(newR, eco);
  if (o === null || n === null) return "major";
  // A range no version satisfies (`>=1.2.4 <1.2.4`) breaks the install, whatever its numbers say.
  if ((eco === "npm" || eco === "cargo") && o !== n) {
    try {
      if (semver.minVersion(n) === null) return "major";
    } catch {
      return "major";
    }
  }
  if (o === n) return eco === "python" || eco === "go" ? "patch" : null;
  const precise = (r, v, at) => eco !== "python" || r.slice(0, at).endsWith("~=") || r.slice(at + v.length).startsWith(".*");
  const shape = (r) => r.replace(VERSION_IN_RANGE, (v, num, at) => (precise(r, v, at) ? `#${num.split(".").length}` : "#"));
  if (shape(o) !== shape(n)) return "major";
  const vers = (r) => [...r.matchAll(VERSION_IN_RANGE)].map((m) => m[1].split(".").map(Number));
  const ov = vers(o);
  const nv = vers(n);
  if (!ov.length) return "major";
  const zeroMajor = eco === "npm" || eco === "cargo";
  const rank = { patch: 0, minor: 1, major: 2 };
  let kind = "patch";
  for (let i = 0; i < ov.length; i++) {
    const d = firstDiff(ov[i], nv[i]);
    if (d < 0) continue;
    let lead = 0;
    if (zeroMajor) {
      const nz = (v) => { const k = v.findIndex((x) => x !== 0); return k < 0 ? Math.max(v.length - 1, 0) : k; };
      lead = Math.min(nz(ov[i]), nz(nv[i]));
    }
    const step = d <= lead ? "major" : d === lead + 1 ? "minor" : "patch";
    if (rank[step] > rank[kind]) kind = step;
  }
  return kind;
}

// ---- rule texts (the agent cites these) ---------------------------------------------------

export const RULES = Object.freeze({
  "§2.1": "Protected paths (CI config, Dockerfiles, the policy itself) are never merged without a human approval.",
  "§2.2": "Dependency files may change automatically only for patch or minor bumps; major bumps, added and removed packages need a human approval.",
  "§3.4": "Size limits: at most max_changed_lines changed lines and max_changed_files changed files.",
  "§3.5": "Draft pull requests do not merge while block_drafts is on (the default).",
  "§3.6": "A human approval is an Approved review from someone other than the author.",
  "§4.1": "The linked Jira work item (key in the branch name or title) must be in an allowed status.",
  "§5.1": "Every verdict cites the rules it relied on, and when the gate cannot decide for the current head (an error, a stored verdict for an older commit, or a stored pass that lost an approval it counted) it holds.",
});

/**
 * Evaluate one pull request against a policy.
 *
 * facts = {
 *   changedFiles: string[], changedLines: number, draft: boolean,
 *   approvalsByOthers: number, dependencyChanges: [{package, kind}],
 *   jira: { key, status, found } | null
 * }
 */
export function evaluate(policy, facts) {
  const d = { allowed: true, violated: [], satisfied: [], reasons: [] };
  const humanOk = (facts.approvalsByOthers || 0) >= (policy.human_approvals_required ?? 1);

  const protectedHits = (facts.changedFiles || []).filter((f) => pathMatches(f, policy.protected_paths));
  if (protectedHits.length && !humanOk) {
    block(d, "§2.1", `§2.1 protected paths changed without a human approval: ${protectedHits.sort().join(", ")}`);
  } else if (protectedHits.length) {
    ok(d, "§2.1", `§2.1 protected paths changed (${protectedHits.length}) but a human approval is present`);
  } else {
    ok(d, "§2.1");
  }

  const humanKinds = new Set(policy.dependency_bumps?.human || []);
  // A dependency file the gate could not read is never waved through, whatever the policy lists.
  const badBumps = (facts.dependencyChanges || []).filter((c) => humanKinds.has(c.kind) || c.kind === "unparsable");
  if (badBumps.length && !humanOk) {
    block(d, "§2.2", `§2.2 dependency changes need a human approval: ${badBumps.map((c) => `${c.package} (${c.kind})`).join(", ")}`);
  } else if (badBumps.length) {
    ok(d, "§2.2", `§2.2 dependency changes present but a human approval is present`);
  } else {
    ok(d, "§2.2");
  }

  const lim = policy.limits || {};
  const files = (facts.changedFiles || []).length;
  const lines = facts.changedLines || 0;
  if (lines > lim.max_changed_lines || files > lim.max_changed_files) {
    block(d, "§3.4", `§3.4 size limit exceeded: ${lines} lines / ${files} files (max ${lim.max_changed_lines} / ${lim.max_changed_files})`);
  } else {
    ok(d, "§3.4");
  }

  if (policy.block_drafts && facts.draft) {
    block(d, "§3.5", "§3.5 pull request is a draft");
  } else {
    ok(d, "§3.5");
  }

  if (humanOk) ok(d, "§3.6", `§3.6 ${facts.approvalsByOthers} approval(s) from reviewers other than the author`);

  const allowed = policy.jira_allowed_statuses || [];
  const j = facts.jira;
  if (policy.jira_required || allowed.length) {
    if (!j || !j.key) {
      if (policy.jira_required) block(d, "§4.1", "§4.1 no Jira work item key in the branch name or title");
      else ok(d, "§4.1", "§4.1 no linked Jira work item (not required by this policy)");
    } else if (!allowed.length || j.status == null) {
      ok(d, "§4.1", `§4.1 linked work item ${j.key}` + (allowed.length ? " (status not checked here)" : ""));
    } else if (!j.found) {
      block(d, "§4.1", `§4.1 linked work item ${j.key} could not be read in Jira`);
    } else if (!allowed.map(norm).includes(norm(j.status))) {
      block(d, "§4.1", `§4.1 ${j.key} is "${j.status}"; allowed: ${allowed.join(", ")}`);
    } else {
      ok(d, "§4.1", `§4.1 ${j.key} is "${j.status}"`);
    }
  }

  if (d.allowed) d.reasons.push("all policy rules satisfied");
  d.rules = [...new Set([...d.violated, ...d.satisfied])].sort();
  return d;
}

function norm(s) {
  return String(s || "").trim().toLowerCase();
}
function block(d, rule, reason) {
  d.allowed = false;
  d.violated.push(rule);
  d.reasons.push(reason);
}
function ok(d, rule, reason) {
  d.satisfied.push(rule);
  if (reason) d.reasons.push(reason);
}

/** Short message for the Bitbucket merge-check card (Bitbucket shows one line prominently). */
export function verdictMessage(d, source) {
  const head = d.allowed ? "Merge Policy Gate: pass" : "Merge Policy Gate: held";
  const body = d.allowed ? d.reasons.filter((r) => !r.startsWith("all policy")) : d.reasons.filter((r) => d.violated.some((v) => r.startsWith(v)));
  const cite = `rules=[${d.rules.join(", ")}] policy=${source}`;
  return [head, ...body, cite].join(" · ");
}

/** Find a Jira work item key (PROJ-123) in a branch name or title. */
export function findJiraKey(...texts) {
  for (const t of texts) {
    // Jira keys are upper case; the text is not upper-cased so "sha256-12" style fragments do not match.
    const m = /(?<![A-Za-z0-9])([A-Z][A-Z0-9]{1,9}-\d+)(?!\d)/.exec(String(t || ""));
    if (m) return m[1];
  }
  return null;
}
