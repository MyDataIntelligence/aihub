import { spawnSync } from "./proc.js";
import { AihubError } from "./errors.js";
import { gitGate } from "./trace.js";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";

export interface GitResult {
  ok: boolean;
  out: string;
  err: string;
}

/** Runs git and reports success instead of throwing (the exit code matters for merge checks). */
export function tryGit(cwd: string, args: string[]): GitResult {
  if (gitGate(cwd, args)) return { ok: true, out: "", err: "" };
  const r = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw new AihubError(`git is not available: ${r.error.message}`);
  return { ok: r.status === 0, out: r.stdout.replace(/\r\n/g, "\n").trimEnd(), err: (r.stderr || "").trim() };
}

export function mustGit(cwd: string, args: string[]): string {
  const r = tryGit(cwd, args);
  if (!r.ok) throw new AihubError(`git ${args.join(" ")} failed: ${r.err.split("\n")[0]}`);
  return r.out;
}

export const isDirty = (dir: string): boolean => mustGit(dir, ["status", "--porcelain"]) !== "";

/** Build output that is never work to commit, even in a repository without a .gitignore (pathspecs for `git add` and `git status`). */
export const ARTIFACT_EXCLUDES = [
  ":(exclude,glob)**/__pycache__/**",
  ":(exclude,glob)**/*.pyc",
  ":(exclude,glob)**/.pytest_cache/**",
  ":(exclude,glob)**/node_modules/**",
  ":(exclude,glob)**/.venv/**",
  ":(exclude,glob)**/.DS_Store",
  // aihub's own state in a set folder that is also the worktree (a set with one repository): set file, board, run state, handover
  ":(exclude,glob)**/.aihub-*",
  ":(exclude,glob)**/.aihub-*/**",
];

/** What `excludeAihubFiles` puts in `.git/info/exclude`: aihub's state files and the workspace file of a set (untracked files only). */
export const AIHUB_INFO_EXCLUDE = ["# aihub: its own state files and the workspace file of a set; never part of a commit", ".aihub-*", "/*.code-workspace"];

/**
 * Keeps aihub's files out of git in this repository and all its worktrees (`info/exclude` is shared), without a global gitignore:
 * colleagues do not have one. Only untracked files are hidden, so a workspace file the team tracks still commits. Never throws.
 */
export function excludeAihubFiles(dir: string): void {
  try {
    const rel = tryGit(dir, ["rev-parse", "--git-path", "info/exclude"]).out.trim();
    if (!rel) return;
    const file = resolve(dir, rel);
    const text = existsSync(file) ? readFileSync(file, "utf8") : "";
    const have = new Set(text.split(/\r?\n/).map((l) => l.trim()));
    const missing = AIHUB_INFO_EXCLUDE.filter((l) => !have.has(l));
    if (!missing.length) return;
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${text && !text.endsWith("\n") ? "\n" : ""}${missing.join("\n")}\n`, "utf8");
  } catch {
    // a read-only .git: the pathspec excludes of the commit still keep the .aihub-* files out
  }
}

/** Is there anything to commit? Like isDirty, but ignores untracked build output (__pycache__, node_modules, ...). */
export const hasWorkToCommit = (dir: string): boolean => mustGit(dir, ["status", "--porcelain", "--", ".", ...ARTIFACT_EXCLUDES]) !== "";

export interface RepoState {
  root: string;
  /** The common .git folder (shared by all worktrees). */
  commonDir: string;
  branch: string;
  /** Work to commit, like hasWorkToCommit. */
  dirty: boolean;
  /** Commits not on the remote: ahead of the upstream, or (no upstream yet) not on any remote branch, like unpushedCount. */
  unpushed: number;
}

/**
 * What `aihub status` needs from git in two calls instead of six: `rev-parse --show-toplevel --git-common-dir` and one
 * `status --porcelain=v2 --branch` (branch, upstream, ahead, changes). Only a branch without an upstream needs a third
 * call (`rev-list`) for its unpushed commits.
 */
export function repoState(cwd: string): RepoState {
  const [root, common] = mustGit(cwd, ["rev-parse", "--show-toplevel", "--git-common-dir"]).split(/\r?\n/).map((s) => s.trim());
  const out = mustGit(root, ["status", "--porcelain=v2", "--branch", "--", ".", ...ARTIFACT_EXCLUDES]);
  let branch = "";
  let upstream = "";
  let ahead: number | undefined;
  let dirty = false;
  for (const line of out.split(/\r?\n/)) {
    if (!line) continue;
    if (line.startsWith("# branch.head ")) branch = line.slice(14).trim();
    else if (line.startsWith("# branch.upstream ")) upstream = line.slice(18).trim();
    else if (line.startsWith("# branch.ab ")) ahead = Number(/\+(\d+)/.exec(line)?.[1] ?? 0);
    else if (!line.startsWith("#")) dirty = true;
  }
  if (!branch || branch === "(detached)") throw new AihubError("detached HEAD; check out a branch first");
  const unpushed = upstream && ahead !== undefined ? ahead : unpushedCount(root);
  return { root, commonDir: isAbsolute(common) ? common : resolve(cwd, common), branch, dirty, unpushed };
}

/** Changes to tracked files only: untracked files (build output, scratch files) never stop `git switch`, which refuses by itself when one would be overwritten. */
export const hasTrackedChanges = (dir: string): boolean => mustGit(dir, ["status", "--porcelain", "--untracked-files=no"]) !== "";

export const refSha = (dir: string, ref: string): string => {
  const r = tryGit(dir, ["rev-parse", "--verify", "--quiet", ref]);
  return r.ok ? r.out.trim() : "";
};

export interface DiffEntry {
  /** A, C, D, M, R, T (the first letter of git's status; R100 -> R). */
  status: string;
  /** The path after the change (the new name of a rename). */
  path: string;
}

/**
 * One `git diff --raw -p -U0` against `range` (a commit, or `--cached`): the patch and the status of every file, where the
 * checks asked git separately for the names, the status and the lines (four or five processes for one diff).
 */
export function diffWithStatus(dir: string, range: string[]): { patch: string; files: DiffEntry[]; nameStatus: string } {
  const out = tryGit(dir, ["diff", "--no-color", "-U0", "--raw", "-p", ...range]).out;
  const files: DiffEntry[] = [];
  const nameStatus: string[] = [];
  for (const l of out.split("\n")) {
    if (!l.startsWith(":")) {
      if (l.startsWith("diff --git")) break; // the raw lines come first, the patch after them
      continue;
    }
    const [meta, ...paths] = l.split("\t");
    const status = meta.split(" ").pop() ?? "";
    files.push({ status: status.charAt(0), path: paths[paths.length - 1] ?? "" });
    nameStatus.push([status, ...paths].join("\t"));
  }
  const at = out.indexOf("diff --git");
  return { patch: at >= 0 ? out.slice(at) : "", files, nameStatus: nameStatus.join("\n") };
}

export const isAncestor = (dir: string, a: string, b: string): boolean => tryGit(dir, ["merge-base", "--is-ancestor", a, b]).ok;

export interface Worktree {
  path: string;
  head: string;
  branch?: string;
  main: boolean;
}

export function listWorktrees(dir: string): Worktree[] {
  const out = mustGit(dir, ["worktree", "list", "--porcelain"]);
  const res: Worktree[] = [];
  for (const block of out.split(/\n\n+/)) {
    const w: Worktree = { path: "", head: "", main: res.length === 0 };
    for (const l of block.split("\n")) {
      if (l.startsWith("worktree ")) w.path = l.slice(9);
      else if (l.startsWith("HEAD ")) w.head = l.slice(5);
      else if (l.startsWith("branch ")) w.branch = l.slice(7).replace(/^refs\/heads\//, "");
    }
    if (w.path) res.push(w);
  }
  return res;
}

/** Commits of HEAD that no remote-tracking branch has (would be lost with the worktree). */
export const unpushedCount = (dir: string): number => {
  const r = tryGit(dir, ["rev-list", "--count", "HEAD", "--not", "--remotes"]);
  return r.ok ? Number(r.out) || 0 : 0;
};

export const samePath = (a: string, b: string): boolean =>
  a.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() === b.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

/** `dir` is `folder` or a folder inside it: on a separator, so `api-gateway` is not inside `api`. Slashes and case do not matter. */
export const isInside = (dir: string, folder: string): boolean => {
  const norm = (p: string) => resolve(p).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const d = norm(dir);
  const f = norm(folder);
  return d === f || d.startsWith(`${f}/`);
};

/**
 * `git worktree prune`, but only when every registration that has lost its folder lost it for real: the parent folder
 * of the worktree exists. A worktree on a drive or share that is not there right now (USB disk, network path, OneDrive
 * offline) must keep its registration, or its folder no longer belongs to any repository when the drive is back.
 * Returns whether prune ran.
 */
export function pruneIfSafe(source: string): boolean {
  const stale = listWorktrees(source).filter((w) => !w.main && w.path && !existsSync(w.path));
  if (!stale.length || stale.some((w) => !existsSync(dirname(w.path)))) return false;
  return tryGit(source, ["worktree", "prune"]).ok;
}
