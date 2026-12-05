import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { Ctx } from "./context.js";
import { readUserSettings } from "./configHome.js";
import { pathKey, readRecentUse, type RecentUse } from "./recentUse.js";
import { readSetFile, repoBranch, setLabel } from "./setFile.js";
import { findPullRequests } from "./worktreeCleanupAdo.js";
import { originDefaultBranch, repoRoot } from "./git.js";
import { listWorktrees, pruneIfSafe, samePath } from "./gitx.js";
import { listGroups, resolveRepos } from "./repoGroups.js";
import { clientForDir } from "./repos.js";
import { dirSize, findDirLinks, removeWorktreeSafely } from "./safeWorktree.js";
import { readStoryWorktrees, storyIdFromBranch, storyWorktreesFileFor } from "./storyWorktrees.js";
import { branchTargetFor, defaultTargetFor, loadTeam } from "./team.js";
import { gitRawAsync, parallelRepos, pool } from "./parallel.js";

/**
 * `aihub worktree cleanup`: every linked worktree of the user's repositories (this one, the repo groups, --repos) with
 * what decides whether it can go: local work (uncommitted, unpushed), merged into the target, the pull request and the
 * story of its branch. A worktree is preselected only when its work is done (PR completed or abandoned, story done, or
 * merged) AND it has no local work; one with local work is never preselected. Removal goes through safeWorktree.ts.
 * A worktree not used for STALE_AFTER_DAYS (no checkout, commit or status, and not opened as a repository or in its set)
 * can go too: preselected only without local work and without an open pull request. A set whose worktrees are all unused
 * is named once (`sets`), and is removed with `aihub worktree remove --folder` (which keeps worktrees with local work).
 */

/** After how many days without use a worktree or set is offered for clean-up; personal: `staleAfterDays` in settings.json. */
export const STALE_AFTER_DAYS = 7;
const DAY = 86_400_000;

export function staleAfterDays(env: NodeJS.ProcessEnv): number {
  const v = Number(readUserSettings(env).staleAfterDays);
  return Number.isFinite(v) && v >= 1 ? Math.floor(v) : STALE_AFTER_DAYS;
}

export interface CleanupRow {
  repo: string;
  /** the main checkout of the repository */
  source: string;
  path: string;
  branch: string;
  sizeBytes?: number;
  /** epoch ms of the last checkout, commit or status in the worktree */
  lastActive?: number;
  /** epoch ms of the last use: lastActive, or later when the worktree (or its set) was opened in a window */
  lastUsed?: number;
  /** whole days since lastUsed */
  unusedDays?: number;
  /** not used for the stale threshold (staleAfterDays) or longer */
  stale?: boolean;
  /** the worktree set that holds this worktree */
  set?: { folder: string; branch: string; label: string; total: number };
  uncommitted: number;
  unpushed: number;
  target?: string;
  merged?: boolean;
  pr?: { id: number; status: string };
  story?: { id: number; state?: string; title?: string; done?: boolean };
  /** false: not signed in to Azure DevOps (or --offline), so PR and story state are unknown */
  remote: boolean;
  /** why it can go (empty: keep) */
  reasons: string[];
  /** a warning when there is local work (or, for an unused worktree, an open pull request) */
  warning?: string;
  preselected: boolean;
}

export const DONE_STATES = /^(closed|done|resolved|removed|completed)$/i;

/** The decision, separate so it is tested on its own. */
export function decideRow(
  r: Pick<CleanupRow, "uncommitted" | "unpushed" | "merged" | "pr" | "story" | "unusedDays">,
  staleAfter = STALE_AFTER_DAYS,
): { reasons: string[]; warning?: string; preselected: boolean; stale?: boolean } {
  const reasons: string[] = [];
  if (r.pr && /^(completed|abandoned)$/i.test(r.pr.status)) reasons.push(`PR !${r.pr.id} ${r.pr.status}`);
  if (r.story?.done) reasons.push(`story ${r.story.id} ${r.story.state}`);
  if (r.merged) reasons.push("merged");
  const done = reasons.length > 0;
  const stale = r.unusedDays !== undefined && r.unusedDays >= staleAfter;
  if (stale) reasons.push(`not used for ${r.unusedDays} days`);
  const local = [r.uncommitted ? `${r.uncommitted} uncommitted` : "", r.unpushed ? `${r.unpushed} unpushed` : ""].filter(Boolean).join(", ");
  // unused alone is no reason to drop work under review: an open pull request is shown, never ticked
  const openPr = !done && stale && r.pr && !/^(completed|abandoned)$/i.test(r.pr.status) ? `PR !${r.pr.id} ${r.pr.status}` : "";
  const warning = [local ? `local work: ${local}` : "", openPr].filter(Boolean).join("; ") || undefined;
  const preselected = done ? !local : stale && !local && !openPr;
  return stale ? { reasons, warning, preselected, stale } : { reasons, warning, preselected };
}

/** The last use of a worktree: its own git activity, or a window that opened it (as a repository, or its set). */
export function lastUsedOf(path: string, lastActive: number | undefined, recent: RecentUse[], set?: { folder: string; workspace?: string }): number | undefined {
  const keys = new Set([pathKey(path)]);
  if (set) {
    keys.add(pathKey(set.folder));
    if (set.workspace) keys.add(pathKey(set.workspace));
  }
  const opened = recent.filter((i) => keys.has(pathKey(i.id))).map((i) => Date.parse(i.lastUsed)).filter(Number.isFinite);
  const all = [lastActive, ...opened].filter((t): t is number => t !== undefined);
  return all.length ? Math.max(...all) : undefined;
}

export interface StaleSet {
  folder: string;
  branch: string;
  label: string;
  /** the worktrees of the set (all unused) */
  paths: string[];
  unusedDays: number;
  /** no worktree of the set has local work or an open pull request */
  preselected: boolean;
  warning?: string;
}

/** Sets whose every worktree is in the list and unused: named once instead of per worktree. Pure. */
export function staleSets(rows: CleanupRow[]): StaleSet[] {
  const by = new Map<string, CleanupRow[]>();
  for (const r of rows) if (r.set) by.set(`${pathKey(r.set.folder)}|${r.set.branch}`, [...(by.get(`${pathKey(r.set.folder)}|${r.set.branch}`) ?? []), r]);
  const out: StaleSet[] = [];
  for (const members of by.values()) {
    const s = members[0].set!;
    // every worktree of the set is listed here and unused (a set with one worktree in use stays)
    if (members.length < s.total || !members.every((m) => m.stale)) continue;
    const warn = members.filter((m) => m.warning).map((m) => `${m.repo}: ${m.warning}`);
    out.push({ folder: s.folder, branch: s.branch, label: s.label, paths: members.map((m) => m.path), unusedDays: Math.min(...members.map((m) => m.unusedDays ?? 0)), preselected: !warn.length, ...(warn.length ? { warning: warn.join("; ") } : {}) });
  }
  return out.sort((a, b) => b.unusedDays - a.unusedDays);
}

/** The set (folder, branch, name) that holds a worktree: its set file sits in the folder above it. Cached per folder. */
function setOf(path: string, cache: Map<string, ReturnType<typeof readSetFile>>): { folder: string; branch: string; label: string; total: number; workspace?: string } | undefined {
  const folder = dirname(path);
  if (!cache.has(folder)) cache.set(folder, readSetFile(folder));
  const file = cache.get(folder);
  if (!file) return undefined;
  const meta = [file.top, ...(file.top.others ?? [])].find((m) => m.repos.some((r) => pathKey(r.path) === pathKey(path)));
  if (!meta) return undefined;
  return { folder, branch: meta.branch, label: setLabel(meta, meta.repos.map((r) => repoBranch(meta, r))).label, total: meta.repos.filter((r) => existsSync(r.path)).length, workspace: meta.workspace };
}

/** The repositories to look in: --repos, else this repository and every repository of the user's groups. */
export function cleanupRepos(ctx: Ctx, specs: string[]): { name: string; dir: string }[] {
  const dirs: { name: string; dir: string }[] = [];
  if (specs.length) dirs.push(...resolveRepos(ctx, specs));
  else {
    try {
      const root = repoRoot(ctx.cwd);
      dirs.push({ name: basename(root), dir: root });
    } catch {
      /* not in a repository */
    }
    for (const g of listGroups(ctx)) for (const r of g.repos) if (existsSync(r.path)) dirs.push({ name: r.name, dir: r.path });
  }
  // one entry per repository: a worktree of a repository leads to its main checkout
  const seen: { name: string; dir: string }[] = [];
  for (const d of dirs) {
    const main = listWorktrees(d.dir).find((w) => w.main)?.path ?? d.dir;
    if (!seen.some((s) => samePath(s.dir, main))) seen.push({ name: d.name, dir: main });
  }
  return seen;
}

function gitDirOf(worktree: string): string | undefined {
  try {
    const dotgit = join(worktree, ".git");
    const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotgit, "utf8"));
    if (!m) return undefined;
    return isAbsolute(m[1].trim()) ? m[1].trim() : resolve(worktree, m[1].trim());
  } catch {
    return undefined;
  }
}

function lastActive(worktree: string): number | undefined {
  const g = gitDirOf(worktree);
  const times = [g && join(g, "index"), g && join(g, "logs", "HEAD"), g && join(g, "HEAD")]
    .filter((f): f is string => !!f && existsSync(f))
    .map((f) => statSync(f).mtimeMs);
  return times.length ? Math.max(...times) : undefined;
}

/** State and title of many work items in one request per 200 (errorPolicy omit: a deleted one is left out). */
async function storyStates(client: { get: <T>(path: string, q?: Record<string, string>) => Promise<T> }, ids: number[]): Promise<Map<number, { state?: string; title?: string }>> {
  const out = new Map<number, { state?: string; title?: string }>();
  for (let i = 0; i < ids.length; i += 200) {
    try {
      const r = await client.get<{ value?: ({ id: number; fields?: Record<string, string> } | null)[] }>("wit/workitems", { ids: ids.slice(i, i + 200).join(","), fields: "System.State,System.Title", errorPolicy: "omit" });
      for (const w of r.value ?? []) if (w) out.set(w.id, { state: w.fields?.["System.State"], title: w.fields?.["System.Title"] });
    } catch {
      /* unknown state: nothing is preselected for it */
    }
  }
  for (const id of ids) if (!out.has(id)) out.set(id, {});
  return out;
}

export async function listCleanup(ctx: Ctx, o: { repos?: string[]; sizes?: boolean; offline?: boolean; now?: number }): Promise<CleanupRow[]> {
  const now = o.now ?? Date.now();
  const staleAfter = staleAfterDays(ctx.env);
  const recent = readRecentUse(ctx.env);
  const sets = new Map<string, ReturnType<typeof readSetFile>>();
  // every repository at the same time (git and REST); within one repository its git calls take turns (withRepoLock)
  const perRepo = await pool(cleanupRepos(ctx, o.repos ?? []), parallelRepos(ctx.env), async (repo) => {
    const team = (() => {
      try {
        return loadTeam(repo.dir);
      } catch {
        return {} as ReturnType<typeof loadTeam>;
      }
    })();
    const repoTarget = defaultTargetFor(team, repo.name) || originDefaultBranch(repo.dir) || "main";
    // where a branch goes: its branches.targets rule, else the repository's target
    const targetOf = (branch: string) => branchTargetFor(team, branch)?.target ?? repoTarget;
    const file = storyWorktreesFileFor(repo.dir);
    const links = file && existsSync(file) ? readStoryWorktrees(file).branches : {};
    const pattern = (team.worktrees as { storyPattern?: string } | undefined)?.storyPattern;
    const worktrees = listWorktrees(repo.dir).filter((w) => !w.main && w.branch && existsSync(w.path));
    // the last activity before this command's own `git status` (which may rewrite the index)
    const active = worktrees.map((w) => lastActive(w.path));
    const client = o.offline ? undefined : (() => {
      try {
        return clientForDir(ctx, repo.dir);
      } catch {
        return undefined;
      }
    })();
    const signedIn = client ? await client.signIn().then(() => true, () => false) : false;
    const storyOf = (branch: string) => links[branch]?.storyId ?? storyIdFromBranch(branch, pattern);
    const ids = [...new Set(worktrees.map((w) => storyOf(w.branch!)).filter((x): x is number => !!x))];
    // the pull requests, the stories (one request) and git at the same time
    const [prs, stories, local] = await Promise.all([
      signedIn && client ? findPullRequests(client, worktrees.map((w) => w.branch!)) : Promise.resolve(new Map<string, { id: number; status: string }>()),
      signedIn && client && ids.length ? storyStates(client, ids) : Promise.resolve(new Map<number, { state?: string; title?: string }>()),
      pool(worktrees, worktrees.length || 1, async (w) => {
        const linkFiles = new Set(findDirLinks(w.path).map((l) => l.rel.replace(/\\/g, "/")));
        // --no-optional-locks: this read must not rewrite the index (that would count as use, see lastActive)
        const st = await gitRawAsync(w.path, ["--no-optional-locks", "status", "--porcelain"]);
        const uncommitted = st.stdout.split("\n").filter(Boolean).filter((l) => !linkFiles.has(l.slice(3).replace(/\/$/, ""))).length;
        const up = await gitRawAsync(w.path, ["rev-list", "--count", "HEAD", "--not", "--remotes"]);
        const unpushed = up.status === 0 ? Number(up.stdout.trim()) || 0 : 0;
        const merged = (await gitRawAsync(repo.dir, ["merge-base", "--is-ancestor", `refs/heads/${w.branch}`, `refs/remotes/origin/${targetOf(w.branch!)}`])).status === 0;
        return { uncommitted, unpushed, merged };
      }),
    ]);
    return worktrees.map((w, i) => {
      const branch = w.branch!;
      const storyId = storyOf(branch);
      const s = storyId ? stories.get(storyId) : undefined;
      const set = setOf(w.path, sets);
      const lastUsed = lastUsedOf(w.path, active[i], recent, set);
      const row: Omit<CleanupRow, "reasons" | "warning" | "preselected"> = {
        repo: repo.name,
        source: repo.dir,
        path: w.path,
        branch,
        lastActive: active[i],
        ...(lastUsed !== undefined ? { lastUsed, unusedDays: Math.max(0, Math.floor((now - lastUsed) / DAY)) } : {}),
        ...(set ? { set: { folder: set.folder, branch: set.branch, label: set.label, total: set.total } } : {}),
        ...local[i],
        target: targetOf(branch),
        pr: prs.get(branch),
        story: storyId ? { id: storyId, state: s?.state, title: s?.title, done: !!s?.state && DONE_STATES.test(s.state) } : undefined,
        remote: signedIn,
      };
      return { ...row, ...decideRow(row, staleAfter) };
    });
  });
  const rows = perRepo.flat();
  // the sizes last: a walk of every file, only when asked for
  if (o.sizes !== false) for (const r of rows) r.sizeBytes = dirSize(r.path);
  return rows.sort((a, b) => Number(b.preselected) - Number(a.preselected) || (a.lastActive ?? 0) - (b.lastActive ?? 0));
}

/**
 * The rows of the named worktrees only, for `cleanup --remove`: one `git worktree list` per path, no sizes, no sign-in, no
 * status of the other worktrees (removeWorktreeSafely checks the local work of the ones it removes).
 */
export function rowsForPaths(paths: string[]): CleanupRow[] {
  const rows: CleanupRow[] = [];
  for (const p of paths) {
    if (!existsSync(p)) continue;
    let listed: ReturnType<typeof listWorktrees>;
    try {
      listed = listWorktrees(p);
    } catch {
      continue;
    }
    const w = listed.find((x) => !x.main && samePath(x.path, resolve(p)));
    const main = listed.find((x) => x.main);
    if (!w?.branch || !main) continue;
    const row = { repo: basename(main.path), source: main.path, path: w.path, branch: w.branch, uncommitted: 0, unpushed: 0, remote: false };
    rows.push({ ...row, ...decideRow(row) });
  }
  return rows;
}

export interface RemovedRow {
  path: string;
  branch: string;
  removed: boolean;
  branchDeleted: boolean;
  freedBytes: number;
  note: string;
}

/** Removes the chosen worktrees safely (links first, never --force, never local work); prunes once per repository. */
export function removeCleanup(rows: CleanupRow[], paths: string[], o: { deleteBranch?: boolean; discardLocalWork?: boolean } = {}): RemovedRow[] {
  const out: RemovedRow[] = [];
  const sources = new Set<string>();
  for (const p of paths) {
    const row = rows.find((r) => samePath(r.path, p));
    if (!row) {
      out.push({ path: p, branch: "", removed: false, branchDeleted: false, freedBytes: 0, note: "not a worktree in the list" });
      continue;
    }
    // a merged branch may go too; an unmerged one is kept (git branch -d refuses it)
    const r = removeWorktreeSafely(row.source, row.path, row.branch, { deleteBranch: !!o.deleteBranch, discardLocalWork: o.discardLocalWork });
    const busy = /permission denied|being used|busy|cannot (remove|delete)|directory not empty/i.test(r.note);
    out.push({ path: row.path, branch: row.branch, ...r, note: busy ? `${r.note} (a program still has files open here: close VS Code windows and terminals in this folder)` : r.note });
    sources.add(row.source);
  }
  for (const s of sources) pruneIfSafe(s);
  return out;
}

const gb = (b: number) => `${(b / 1024 ** 3).toFixed(b >= 10 * 1024 ** 3 ? 0 : 2)} GB`;
const mb = (b: number) => (b >= 1024 ** 3 ? gb(b) : `${Math.round(b / 1024 ** 2)} MB`);
const age = (t: number | undefined, now: number) => (t === undefined ? "?" : `${Math.max(0, Math.round((now - t) / 86_400_000))} d`);

export function formatCleanup(rows: CleanupRow[], now = Date.now()): string {
  if (!rows.length) return "no linked worktrees found (this repository and the repositories of your groups)";
  const sets = staleSets(rows);
  const lines = rows.map((r) => `${r.preselected ? "[x]" : "[ ]"} ${r.repo} ${r.branch}  ${r.sizeBytes !== undefined ? mb(r.sizeBytes) : ""}  ${age(r.lastActive, now)} ago  ${r.reasons.join(", ") || "in progress"}${r.warning ? `  !! ${r.warning}` : ""}\n    ${r.path}`);
  const pre = rows.filter((r) => r.preselected);
  const bytes = pre.reduce((n, r) => n + (r.sizeBytes ?? 0), 0);
  const setLines = sets.map((s) => `${s.preselected ? "[x]" : "[ ]"} set ${s.label}: not used for ${s.unusedDays} days (${s.paths.length} worktree(s))${s.warning ? `  !! ${s.warning}` : ""}\n    remove with: aihub worktree remove --folder ${s.folder} --branch ${s.branch}`);
  return [...lines, ...(setLines.length ? ["", "unused worktree sets:", ...setLines] : []), "", `${pre.length} of ${rows.length} can go${bytes ? ` (${mb(bytes)})` : ""}; remove with: aihub worktree cleanup --remove <path,path> [--delete-branch]`].join("\n");
}

export const formatRemoved = (rows: RemovedRow[]) => {
  const freed = rows.reduce((n, r) => n + r.freedBytes, 0);
  return [...rows.map((r) => `${r.removed ? "removed" : "kept"} ${r.branch || r.path}: ${r.note}`), `${rows.filter((r) => r.removed).length} removed, ${mb(freed)} freed`].join("\n");
};
