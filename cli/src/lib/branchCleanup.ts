import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { AdoClient } from "./ado.js";
import { configHome, readUserSettings } from "./configHome.js";
import type { Ctx } from "./context.js";
import { AihubError } from "./errors.js";
import { repoRoot } from "./git.js";
import { listWorktrees, samePath, tryGit, type Worktree } from "./gitx.js";
import { gitRawAsync, parallelRepos, pool, repoKey } from "./parallel.js";
import { resolveRepos } from "./repoGroups.js";
import { clientForDir } from "./repos.js";
import { findSet } from "./setInfo.js";
import { branchTargetFor, defaultTargetFor, isProtected, loadTeam, type TeamConfig } from "./team.js";
import { trace } from "./trace.js";
import { findPullRequestsFull, type BranchPr } from "./worktreeCleanupAdo.js";

/**
 * `aihub branch cleanup`: the local branches and the user's own branches on origin, each with its pull request. A branch
 * whose pull request is completed goes at once, local and on origin; an abandoned one only with --abandoned; one that never
 * had a pull request is never deleted. The decision (decideBranch) is separate from git and Azure DevOps.
 */

const ZERO = "0000000000000000000000000000000000000000";
const USUAL_TARGETS = ["main", "master", "staging", "develop", "development"];

/** Branches that are never deleted: protected ones (team.yaml), the usual target names and the default branches given. */
export function neverDeleted(team: TeamConfig, branch: string, defaults: (string | undefined)[] = []): boolean {
  return isProtected(team, branch) || USUAL_TARGETS.includes(branch) || defaults.includes(branch);
}

export type Action = "delete" | "offer" | "keep";

export interface BranchFacts {
  /** tip of the local branch, when there is one */
  local?: string;
  /** head of the branch on origin, when there is one */
  remote?: string;
  /** false: offline or not signed in, so pull requests and origin are unknown */
  online: boolean;
  pr?: { id: number; status: string; mine: boolean; sourceCommit?: string };
  target: string;
  /** the worktree that has the branch checked out; `clean` only when it was looked at */
  checkedOut?: { path: string; main: boolean; clean?: boolean };
  /** commits of the local branch that are not in the PR's source commit and on no remote; undefined: not known */
  extra?: number;
}

export interface Side {
  action: Action;
  why: string;
  /** the command that removes it, for a kept or offered branch that has one */
  hint?: string;
}

const short = (sha?: string) => (sha ?? "").slice(0, 8);

export function decideBranch(f: BranchFacts, flags: { abandoned?: boolean } = {}): { local?: Side; remote?: Side } {
  const done = f.pr && /^(completed|abandoned)$/i.test(f.pr.status) ? f.pr : undefined;
  const completed = done?.status.toLowerCase() === "completed";
  const prText = f.pr ? `PR !${f.pr.id} ${f.pr.status}` : "";
  const offer = (why: string): Side => (flags.abandoned ? { action: "delete", why } : { action: "offer", why, hint: "aihub branch cleanup --abandoned" });
  // never had a pull request: left alone, merged or not (the user's own work in progress, or a colleague's)
  const noPr: Side = { action: "keep", why: f.online ? "no pull request" : "pull request unknown (offline)" };

  const local = ((): Side | undefined => {
    if (!f.local) return undefined;
    let side: Side;
    if (done) {
      const same = !!done.sourceCommit && f.local === done.sourceCommit;
      if (!same && f.extra === undefined) side = { action: "keep", why: `${prText}, but its commits could not be compared with the local branch (git fetch, then again)` };
      else if (!same && f.extra) side = { action: "keep", why: `${prText}, but ${f.extra} local commit(s) came after it and are on no remote` };
      else side = completed ? { action: "delete", why: prText } : offer(`${prText} (its commits are not merged)`);
    } else side = f.pr ? { action: "keep", why: prText } : noPr;
    if (side.action !== "keep" && f.checkedOut) {
      const w = f.checkedOut;
      const hint = w.main ? `git switch ${f.target}, then again` : w.clean ? `aihub worktree cleanup --remove "${w.path}" --delete-branch` : undefined;
      return { action: "keep", why: `${side.why}, but checked out in ${w.path}${w.clean === false ? " with local work" : ""}`, hint };
    }
    return side;
  })();

  const remote = ((): Side | undefined => {
    if (!f.remote) return undefined;
    if (!f.online) return { action: "keep", why: "offline: origin is not touched" };
    if (done) {
      if (!done.mine) return { action: "keep", why: `${prText}, a colleague's pull request` };
      if (!done.sourceCommit || f.remote !== done.sourceCommit) return { action: "keep", why: `${prText}, but pushed to afterwards (origin ${short(f.remote)}, pull request ${short(done.sourceCommit) || "?"})` };
      return completed ? { action: "delete", why: prText } : offer(`${prText} (its commits are not merged)`);
    }
    return f.pr ? { action: "keep", why: prText } : noPr;
  })();
  return { local, remote };
}

export interface BranchRow extends BranchFacts {
  repo: string;
  dir: string;
  branch: string;
  localSide?: Side;
  remoteSide?: Side;
  /** what this run removed (dry-run: would remove) */
  deleted: { local: boolean; remote: boolean };
  /** why a delete that was decided did not happen */
  failed?: string;
}

interface Refs {
  heads: Map<string, string>;
  tracking: Map<string, string>;
  /** local branch -> the worktree that has it checked out */
  checkedOut: Map<string, string>;
  originDefault?: string;
}

/** Every local branch and remote-tracking branch of origin in one git process, with origin's default branch (origin/HEAD). */
async function readRefs(dir: string): Promise<Refs> {
  const r = await gitRawAsync(dir, ["for-each-ref", "--format=%(refname)%09%(objectname)%09%(symref)%09%(worktreepath)", "refs/heads", "refs/remotes/origin"]);
  const refs: Refs = { heads: new Map(), tracking: new Map(), checkedOut: new Map() };
  for (const line of r.stdout.split("\n")) {
    const [name, sha, symref, worktree] = line.split("\t");
    if (!name || !sha) continue;
    if (name === "refs/remotes/origin/HEAD") refs.originDefault = (symref ?? "").replace(/^refs\/remotes\/origin\//, "") || undefined;
    else if (name.startsWith("refs/heads/")) {
      refs.heads.set(name.slice(11), sha);
      if (worktree) refs.checkedOut.set(name.slice(11), worktree);
    }
    else refs.tracking.set(name.slice("refs/remotes/origin/".length), sha);
  }
  return refs;
}

/** Commits of `tip` that are neither in `source` (the PR's last source commit) nor on any remote; undefined when git cannot say. */
export function extraCommits(dir: string, tip: string, source?: string): number | undefined {
  const r = tryGit(dir, ["rev-list", "--count", tip, "--not", ...(source ? [source] : []), "--remotes"]);
  return r.ok ? Number(r.out) || 0 : undefined;
}

const cleanWorktree = (path: string): boolean => {
  const st = tryGit(path, ["status", "--porcelain"]);
  return st.ok && st.out === "" && (extraCommits(path, "HEAD") ?? 1) === 0;
};

/** The repositories: --repos, the set (--all-repos), else this one; each as its main checkout, once. */
export function branchCleanupRepos(ctx: Ctx, o: { repos?: string[]; allRepos?: boolean }): { name: string; dir: string; worktrees: Worktree[] }[] {
  let dirs: { name: string; dir: string }[];
  if (o.repos?.length) dirs = resolveRepos(ctx, o.repos);
  else if (o.allRepos) {
    const set = findSet(ctx.cwd);
    if (!set) throw new AihubError("--all-repos works inside a worktree set; name the repositories with --repos a,b");
    dirs = set.repos.map((r) => ({ name: r.name, dir: r.path }));
  } else {
    const root = repoRoot(ctx.cwd);
    dirs = [{ name: basename(root), dir: root }];
  }
  const out: { name: string; dir: string; worktrees: Worktree[] }[] = [];
  for (const d of dirs) {
    const worktrees = listWorktrees(d.dir);
    const main = worktrees.find((w) => w.main)?.path ?? d.dir;
    if (!out.some((s) => samePath(s.dir, main))) out.push({ name: o.repos?.length || o.allRepos ? d.name : basename(main), dir: main, worktrees });
  }
  return out;
}

interface ServerRef {
  name: string;
  objectId: string;
  creator?: { id?: string };
}

export interface CleanupOpts {
  repos?: string[];
  allRepos?: boolean;
  offline?: boolean;
  abandoned?: boolean;
}

export async function branchCleanup(ctx: Ctx, o: CleanupOpts): Promise<BranchRow[]> {
  return (await pool(branchCleanupRepos(ctx, o), parallelRepos(ctx.env), (repo) => cleanupRepo(ctx, repo, o))).flat();
}

/**
 * One repository. `auto` (the run from `aihub status`) looks only at local branches and only for completed pull requests:
 * one for-each-ref and the PR lookups, with origin taken from the remote-tracking refs (the delete names the commit, so a
 * ref that moved or is gone is refused there).
 */
async function cleanupRepo(ctx: Ctx, repo: { name: string; dir: string; worktrees?: Worktree[] }, o: CleanupOpts & { auto?: boolean }): Promise<BranchRow[]> {
  const team = (() => {
    try {
      return loadTeam(repo.dir);
    } catch {
      return {} as TeamConfig;
    }
  })();
  const refs = await readRefs(repo.dir);
  const target = defaultTargetFor(team, repo.name) || refs.originDefault || "main";
  const client = o.offline ? undefined : (() => {
    try {
      return clientForDir(ctx, repo.dir);
    } catch {
      return undefined;
    }
  })();
  const online = client ? await client.signIn().then(() => true, () => false) : false;
  const whoAmI = () => client!.getOrg<{ authenticatedUser?: { id?: string } }>("connectionData").then((c) => c.authenticatedUser?.id, () => undefined);
  // origin as it is now (one request), not the remote-tracking refs of the last fetch; and who is signed in
  const [server, known] =
    o.auto || !online || !client
      ? [undefined, undefined]
      : await Promise.all([client.list<ServerRef>(`${client.repoPath()}/refs`, { filter: "heads/" }).catch(() => undefined), whoAmI()]);
  let me = known;
  const live = o.auto ? online : !!server;
  const origin = new Map<string, { sha: string; mine: boolean }>();
  if (server) for (const r of server) origin.set(r.name.replace(/^refs\/heads\//, ""), { sha: r.objectId, mine: !!me && r.creator?.id === me });
  else for (const [b, sha] of refs.tracking) origin.set(b, { sha, mine: false });
  // auto: a checked-out branch cannot go locally and status already read its pull request; not asked again
  const skip = (b: string) => neverDeleted(team, b, [target, refs.originDefault]) || (!!o.auto && refs.checkedOut.has(b));
  // local branches, and on origin only the ones the user created: a colleague's branch is not even looked up
  const names = [...new Set([...refs.heads.keys(), ...[...origin].filter(([b, r]) => r.mine || refs.heads.has(b)).map(([b]) => b)])].filter((b) => !skip(b)).sort();
  const prs = live && client ? await findPullRequestsFull(client, names) : new Map<string, BranchPr>();
  // auto: who is signed in is asked only when a completed pull request has a branch on origin to judge
  if (o.auto && live && names.some((b) => origin.has(b) && /^completed$/i.test(prs.get(b)?.status ?? ""))) me = await whoAmI();

  const rows = names.map((branch): BranchRow => {
    const pr = prs.get(branch);
    const local = refs.heads.get(branch);
    const remote = origin.get(branch);
    const at = local ? refs.checkedOut.get(branch) : undefined;
    const wt = at ? (repo.worktrees?.find((w) => w.branch === branch) ?? { path: at, main: true }) : undefined;
    const facts: BranchFacts = {
      local,
      remote: remote?.sha,
      online: live,
      pr: pr ? { id: pr.id, status: pr.status, mine: !!me && pr.createdBy === me, sourceCommit: pr.sourceCommit } : undefined,
      // where this branch goes: its branches.targets rule, else the repository's target
      target: branchTargetFor(team, branch)?.target ?? target,
      checkedOut: wt ? { path: wt.path, main: wt.main } : undefined,
    };
    const done = facts.pr && /^(completed|abandoned)$/i.test(facts.pr.status);
    // git is asked per branch only where the refs cannot answer: a finished PR whose commit is not the local tip
    if (done && local && !wt && local !== facts.pr!.sourceCommit) facts.extra = extraCommits(repo.dir, local, facts.pr!.sourceCommit);
    if (done && wt && !wt.main && !o.auto) facts.checkedOut!.clean = cleanWorktree(wt.path);
    const d = decideBranch(facts, o);
    return { repo: repo.name, dir: repo.dir, branch, ...facts, localSide: d.local, remoteSide: d.remote, deleted: { local: false, remote: false } };
  });
  await removeBranches(repo.dir, client, rows, refs);
  return rows;
}

const DAY = 24 * 60 * 60 * 1000;
const stampFile = (env: NodeJS.ProcessEnv) => join(configHome(env), "branch-cleanup.json");

/**
 * The cleanup of completed-PR branches from `aihub status`, at most once per 24 hours per repository (a stamp per git
 * common dir in the config home); off with `autoBranchCleanup: false` in settings.json. Never throws; returns the line
 * for the status output, "" when nothing was deleted. The caller knows the user is signed in.
 */
export async function autoBranchCleanup(ctx: Ctx): Promise<string> {
  try {
    if (trace.dryRun || readUserSettings(ctx.env).autoBranchCleanup === false) return "";
    const now = (ctx.now ?? Date.now)();
    // keyed from the file system: a status within the day starts no process for this
    const key = repoKey(ctx.cwd);
    const stamps = (() => {
      try {
        return JSON.parse(readFileSync(stampFile(ctx.env), "utf8")) as Record<string, number>;
      } catch {
        return {} as Record<string, number>;
      }
    })();
    if (now - (stamps[key] ?? 0) < DAY) return "";
    // the stamp first: a run that fails or is cut off is not tried again on every status
    mkdirSync(configHome(ctx.env), { recursive: true });
    writeFileSync(stampFile(ctx.env), JSON.stringify({ ...Object.fromEntries(Object.entries(stamps).filter(([, t]) => now - t < DAY)), [key]: now }), "utf8");
    const root = repoRoot(ctx.cwd);
    const rows = await cleanupRepo(ctx, { name: basename(root), dir: root }, { auto: true });
    const gone = rows.filter((r) => r.deleted.local || r.deleted.remote).map((r) => `${r.branch} (${[r.deleted.local && "local", r.deleted.remote && "origin"].filter(Boolean).join(" and ")}, PR !${r.pr?.id})`);
    return gone.length ? `branch cleanup: deleted ${gone.join(", ")}: the pull request is completed (off: "autoBranchCleanup": false in settings.json)` : "";
  } catch {
    return "";
  }
}

/** The deletes of one repository: one request for origin (each ref only at the commit that was judged), two git processes. */
async function removeBranches(dir: string, client: AdoClient | undefined, rows: BranchRow[], refs: Refs): Promise<void> {
  const remote = rows.filter((r) => r.remoteSide?.action === "delete" && r.remote);
  if (remote.length && client) {
    try {
      const res = await client.post<{ value?: { name?: string; success?: boolean; updateStatus?: string }[] }>(`${client.repoPath()}/refs`, remote.map((r) => ({ name: `refs/heads/${r.branch}`, oldObjectId: r.remote, newObjectId: ZERO })));
      for (const r of remote) {
        const x = res.value?.find((v) => v.name === `refs/heads/${r.branch}`);
        if (trace.dryRun || x?.success) r.deleted.remote = true;
        else r.failed = `origin refused the delete: ${x?.updateStatus ?? "no answer"}`;
      }
    } catch (e) {
      for (const r of remote) r.failed = `origin refused the delete: ${(e as Error).message.split("\n")[0]}`;
    }
  }
  const local = rows.filter((r) => r.localSide?.action === "delete");
  if (local.length) {
    // -D: a squash-merged branch is not "merged" for git; what may go was decided above. git itself still refuses a checked-out branch.
    const ok = trace.dryRun ? (trace.plan(`would run: git branch -D ${local.map((r) => r.branch).join(" ")}   (in ${dir})`), true) : tryGit(dir, ["branch", "-D", ...local.map((r) => r.branch)]).ok;
    const left = ok ? new Set<string>() : new Set((await readRefs(dir)).heads.keys());
    for (const r of local) {
      r.deleted.local = !left.has(r.branch);
      if (!r.deleted.local) r.failed = "git refused to delete the local branch";
    }
  }
  // the remote-tracking ref of a branch that is gone on origin (deleted now, or before by the pull request): what fetch --prune does
  const stale = rows.filter((r) => refs.tracking.has(r.branch) && (r.deleted.remote || (r.online && !r.remote && r.deleted.local))).map((r) => `origin/${r.branch}`);
  if (stale.length && !trace.dryRun) tryGit(dir, ["branch", "-d", "-r", ...stale]);
}

/**
 * After `pr complete`: the local source branch goes too when nothing is lost (not checked out, no commit after the PR's
 * source commit that is on no remote). Returns what happened in one phrase, "" when there is no local branch.
 */
export function removeLocalAfterComplete(dir: string, branch: string, sourceCommit: string, remoteDeleted: boolean): string {
  const r = tryGit(dir, ["for-each-ref", "--format=%(refname)%09%(objectname)", `refs/heads/${branch}`, `refs/remotes/origin/${branch}`]);
  const tips = new Map(r.out.split("\n").filter(Boolean).map((l) => l.split("\t") as [string, string]));
  const tip = tips.get(`refs/heads/${branch}`);
  if (!tip) return "";
  const wt = listWorktrees(dir).find((w) => w.branch === branch);
  if (wt) return `local branch ${branch} kept: checked out in ${wt.path} (later: aihub branch cleanup)`;
  const extra = tip === sourceCommit ? 0 : extraCommits(dir, tip, sourceCommit);
  if (extra === undefined) return `local branch ${branch} kept: its commits could not be compared with the pull request`;
  if (extra) return `local branch ${branch} kept: ${extra} commit(s) came after the pull request`;
  if (!tryGit(dir, ["branch", "-D", branch]).ok) return `local branch ${branch} kept: git refused to delete it`;
  if (remoteDeleted && tips.has(`refs/remotes/origin/${branch}`) && !trace.dryRun) tryGit(dir, ["branch", "-d", "-r", `origin/${branch}`]);
  return `local branch ${branch} deleted`;
}

/** A branch whose pull request is completed or abandoned: the only rows the text lists without --list-all (the rest is noise). */
const finished = (r: BranchRow) => !!r.pr && /^(completed|abandoned)$/i.test(r.pr.status);

export function formatBranchCleanup(all: BranchRow[], o: { listAll?: boolean } = {}): string {
  const rows = o.listAll ? all : all.filter(finished);
  const quiet = all.length - rows.length;
  const quietLine = quiet ? `${quiet} branch(es) without a completed or abandoned pull request left alone (aihub branch cleanup --list-all lists them)` : "";
  if (!rows.length) return quietLine || "no branches to clean up (protected and default branches are never listed)";
  const verb = trace.dryRun ? "would delete" : "deleted";
  const many = new Set(rows.map((r) => r.repo)).size > 1;
  const lines: string[] = [];
  const side = (r: BranchRow, where: "local" | "origin", s: Side | undefined, gone: boolean) => {
    if (!s) return;
    const what = gone ? verb : s.action === "delete" ? `kept (${r.failed ?? "not deleted"})` : s.action === "offer" ? "can go" : "kept";
    lines.push(`${what}  ${many ? `${r.repo} ` : ""}${r.branch} (${where}): ${s.why}${!gone && s.hint ? `  -> ${s.hint}` : ""}`);
  };
  for (const r of rows) {
    side(r, "local", r.localSide, r.deleted.local);
    side(r, "origin", r.remoteSide, r.deleted.remote);
  }
  const c = countBranchCleanup(rows);
  return [...lines, "", `${c.deleted} ${verb}, ${c.offered} can go (aihub branch cleanup --abandoned), ${c.kept} kept`, ...(quietLine ? [quietLine] : [])].join("\n");
}

export function countBranchCleanup(rows: BranchRow[]): { deleted: number; offered: number; kept: number } {
  const sides = rows.flatMap((r) => [r.localSide && { s: r.localSide, gone: r.deleted.local }, r.remoteSide && { s: r.remoteSide, gone: r.deleted.remote }]).filter((x): x is { s: Side; gone: boolean } => !!x);
  return { deleted: sides.filter((x) => x.gone).length, offered: sides.filter((x) => !x.gone && x.s.action === "offer").length, kept: sides.filter((x) => !x.gone && x.s.action !== "offer").length };
}
