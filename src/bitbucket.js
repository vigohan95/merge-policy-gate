// Thin wrappers over the Bitbucket Cloud REST API, called as the app.
// Scopes: read:pullrequest:bitbucket (pull request + diffstat), read:repository:bitbucket (file contents).
import api, { route } from "@forge/api";

async function getJson(r) {
  const res = await api.asApp().requestBitbucket(r);
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    const err = new Error(`Bitbucket ${res.status}: ${text.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

export async function getPullRequest(workspace, repo, id) {
  return getJson(route`/2.0/repositories/${workspace}/${repo}/pullrequests/${id}`);
}

/** Repository metadata ({ full_name, is_private, ... }). */
export async function getRepository(workspace, repo) {
  return getJson(route`/2.0/repositories/${workspace}/${repo}`);
}

/** All diffstat pages: [{ status, lines_added, lines_removed, old: {path}, new: {path} }]. */
export async function getDiffstat(workspace, repo, id) {
  const values = [];
  let page = 1;
  for (;;) {
    const data = await getJson(route`/2.0/repositories/${workspace}/${repo}/pullrequests/${id}/diffstat?pagelen=100&page=${page}`);
    values.push(...(data.values || []));
    if (!data.next || page >= 20) break; // 2,000 files is far beyond any policy limit anyway
    page += 1;
  }
  return values;
}

/** Raw file content at a commit, or null when the file does not exist there. */
export async function getFileAt(workspace, repo, commit, path) {
  const res = await api.asApp().requestBitbucket(route`/2.0/repositories/${workspace}/${repo}/src/${commit}/${path}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Bitbucket ${res.status} reading ${path}@${commit}`);
  return res.text();
}

/** Facts the policy needs, assembled from one pull request. */
export function summarize(pr, diffstat) {
  const changedFiles = [];
  let changedLines = 0;
  for (const entry of diffstat) {
    const path = entry.new?.path || entry.old?.path;
    if (path) changedFiles.push(path);
    changedLines += (entry.lines_added || 0) + (entry.lines_removed || 0);
  }
  const approvalsByOthers = countApprovalsByOthers(pr);
  return {
    changedFiles,
    changedLines,
    draft: Boolean(pr.draft),
    approvalsByOthers,
    sourceCommit: pr.source?.commit?.hash,
    destinationCommit: pr.destination?.commit?.hash,
    sourceBranch: pr.source?.branch?.name,
    title: pr.title,
    state: pr.state,
    updatedOn: pr.updated_on || null,
  };
}

const ID_FIELDS = ["uuid", "account_id"];

const idOf = (user, f) => (typeof user?.[f] === "string" && user[f] ? user[f] : null);

// An approval counts only if it is literally true and its user shares an id field with the author that differs:
// with no common field to compare, it could be the author's own. Each user counts once, and two records that share
// any id are the same user (Bitbucket may list one with uuid and account_id and another with account_id only).
function countApprovalsByOthers(pr) {
  const participants = pr.participants ?? [];
  if (!Array.isArray(participants)) throw new Error("Bitbucket returned pull request participants in an unexpected shape");
  let users = [];
  for (const p of participants) {
    if (p?.approved !== true || !p.user) continue;
    const shared = ID_FIELDS.filter((f) => idOf(p.user, f) && idOf(pr.author, f));
    if (!shared.length || shared.some((f) => p.user[f] === pr.author[f])) continue;
    const ids = new Set(ID_FIELDS.filter((f) => idOf(p.user, f)).map((f) => `${f}:${p.user[f]}`));
    const same = users.filter((u) => [...ids].some((id) => u.has(id)));
    users = users.filter((u) => !same.includes(u));
    users.push(new Set([...ids, ...same.flatMap((u) => [...u])]));
  }
  return users.length;
}
