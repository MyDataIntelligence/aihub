import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { AihubError } from "./errors.js";
import { tryGit } from "./gitx.js";

/**
 * Clones without a work tree. Many people keep one main clone per repository that is bare (`git clone --bare`, or the
 * `<repo>/.bare` + `.git: gitdir: ./.bare` layout) and work only in its worktrees, for example
 * `C:\git\<group>\<REPO NAME>` with `C:\git\<group>\worktrees\<branch>\<repo>--<branch>`. Such a folder is the repository:
 * aihub finds it, uses one of its worktrees, and makes a worktree when there is none. Never "not a work tree" as an end point.
 */

const isDir = (p: string): boolean => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/**
 * True when `dir` itself is a bare clone: HEAD, objects, refs and a config with an origin in the folder. A bare repository
 * without an origin is a remote (a server copy), not a clone of one.
 */
export const isBareDir = (dir: string): boolean => {
  if (!existsSync(join(dir, "HEAD")) || !isDir(join(dir, "objects")) || !isDir(join(dir, "refs")) || existsSync(join(dir, "commondir"))) return false;
  try {
    return /^\s*\[remote "origin"\]/m.test(readFileSync(join(dir, "config"), "utf8"));
  } catch {
    return false;
  }
};

/**
 * The git folder of a main clone at `dir`, and whether it has no work tree of its own; undefined for a linked worktree,
 * a plain folder or a missing one. Files only, no git process.
 */
export function mainGitDir(dir: string): { gitDir: string; bare: boolean } | undefined {
  const dot = join(dir, ".git");
  try {
    if (isDir(dot)) {
      let bare = false;
      try {
        bare = /^\s*bare\s*=\s*true\s*$/im.test(readFileSync(join(dot, "config"), "utf8")) && !existsSync(join(dot, "index"));
      } catch {
        /* no config yet: a clone all the same */
      }
      return { gitDir: dot, bare };
    }
    if (existsSync(dot)) {
      // `.git` file: a linked worktree (its git folder has `commondir`), or the `.bare` layout (gitdir: ./.bare, a bare repository)
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dot, "utf8"));
      const g = m ? resolve(dir, m[1]) : undefined;
      return g && isBareDir(g) ? { gitDir: g, bare: true } : undefined;
    }
  } catch {
    return undefined;
  }
  if (isBareDir(dir)) return { gitDir: dir, bare: true };
  if (isBareDir(join(dir, ".bare"))) return { gitDir: join(dir, ".bare"), bare: true };
  return undefined;
}

/** A clone aihub can work with: a normal clone or a main clone without a work tree (bare). Not a linked worktree. */
export const isCloneDir = (dir: string): boolean => !!mainGitDir(dir);

/** A main clone without a work tree of its own. */
export const isBareClone = (dir: string): boolean => mainGitDir(dir)?.bare === true;

/** The bare main clone `dir` is in (itself, or a folder up to 3 levels up, e.g. `<clone>/refs/heads`), or undefined. */
export function bareCloneAbove(dir: string): string | undefined {
  let d = resolve(dir);
  for (let i = 0; i < 4; i++) {
    if (isBareClone(d)) return d;
    if (basename(d) === ".bare" && isBareDir(d)) return dirname(d);
    const up = dirname(d);
    if (up === d) return undefined;
    d = up;
  }
  return undefined;
}

export interface Worktree {
  path: string;
  branch: string;
}

/** The worktrees of a main clone that exist on disk (`git worktree list --porcelain`), without the bare entry itself. */
export function worktreesOf(clone: string): Worktree[] {
  const g = mainGitDir(clone)?.gitDir ?? clone;
  const r = tryGit(g, ["worktree", "list", "--porcelain"]);
  if (!r.ok) return [];
  const out: Worktree[] = [];
  for (const block of r.out.split(/\n\s*\n/)) {
    const path = /^worktree (.+)$/m.exec(block)?.[1]?.trim();
    if (!path || /^bare$/m.test(block) || /^prunable/m.test(block) || !existsSync(path)) continue;
    out.push({ path: resolve(path), branch: /^branch refs\/heads\/(.+)$/m.exec(block)?.[1]?.trim() ?? "" });
  }
  return out;
}

/** The branch HEAD of a bare clone points to (its default branch), or "". */
export function defaultBranchOf(clone: string): string {
  const g = mainGitDir(clone)?.gitDir ?? clone;
  try {
    return /^ref:\s*refs\/heads\/(.+)$/m.exec(readFileSync(join(g, "HEAD"), "utf8"))?.[1]?.trim() ?? "";
  } catch {
    return "";
  }
}

const safe = (branch: string) => branch.replace(/[\\/:*?"<>|\s]+/g, "-");

/**
 * Where a new worktree of `clone` on `branch` goes, in the layout the user already has: next to an existing worktree of the
 * same pattern (`<base>\<branch>\<repo>--<branch>`), else `<parent of the clone>\worktrees\<branch>\<repo>--<branch>`.
 */
export function worktreePathFor(clone: string, branch: string, existing: Worktree[] = worktreesOf(clone)): string {
  const repo = basename(resolve(clone)).replace(/\.git$/i, "");
  const b = safe(branch);
  for (const w of existing) {
    const wb = safe(w.branch);
    if (!wb) continue;
    // <base>\<branch>\<name>--<branch>: keep base and name, swap the branch
    if (basename(dirname(w.path)) === wb && basename(w.path).endsWith(`--${wb}`)) return join(dirname(dirname(w.path)), b, `${basename(w.path).slice(0, -(wb.length + 2))}--${b}`);
  }
  return join(dirname(resolve(clone)), "worktrees", b, `${repo}--${b}`);
}

/**
 * A work tree of `clone` to run in: the clone itself when it has one; else its worktree on `branch` (or on the default
 * branch, else any); else a new worktree in the user's layout. `made` says whether one was created.
 */
export function workTreeFor(clone: string, branch?: string): { path: string; branch: string; made: boolean } {
  const m = mainGitDir(clone);
  if (!m) throw new AihubError(`${clone} is no git clone; aihub repos clone <name> clones the repository`);
  if (!m.bare) return { path: resolve(clone), branch: branch ?? "", made: false };
  ensureFetchRefspec(m.gitDir);
  const all = worktreesOf(clone);
  const want = branch || defaultBranchOf(clone);
  const hit = all.find((w) => w.branch === want) ?? (branch ? undefined : all[0]);
  if (hit) return { path: hit.path, branch: hit.branch, made: false };
  const b = want || "main";
  const path = worktreePathFor(clone, b, all);
  const g = m.gitDir;
  const has = tryGit(g, ["rev-parse", "--verify", "--quiet", `refs/heads/${b}`]).ok;
  const add = has ? tryGit(g, ["worktree", "add", path, b]) : tryGit(g, ["worktree", "add", "-b", b, path, `origin/${b}`]);
  // checked out elsewhere already, or no such branch: a detached worktree at it still gives a work tree to run in
  const ok = add.ok || tryGit(g, ["worktree", "add", "--detach", path, has ? b : `origin/${b}`]).ok;
  if (!ok) throw new AihubError(`could not make a worktree of ${clone} on ${b}: ${add.err.split("\n")[0]}; run: git -C "${clone}" worktree add "${path}" ${b}`);
  return { path, branch: b, made: true };
}

/**
 * `git clone --bare` writes no fetch refspec: `git fetch` then never updates origin/<branch>, and every base branch
 * (origin/main) is missing. The standard refspec is added once (the usual setup for worktrees of a bare clone).
 */
export function ensureFetchRefspec(gitDir: string): boolean {
  if (tryGit(gitDir, ["config", "--get", "remote.origin.url"]).out.trim() === "") return false;
  if (tryGit(gitDir, ["config", "--get-all", "remote.origin.fetch"]).out.trim() !== "") return false;
  tryGit(gitDir, ["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
  tryGit(gitDir, ["fetch", "--quiet", "origin"]);
  return true;
}

/** The main clone of a linked worktree (its folder, or the bare clone itself), or undefined when `dir` is no linked worktree. */
export function mainCloneOf(dir: string): string | undefined {
  try {
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(join(dir, ".git"), "utf8"));
    if (!m) return undefined;
    const g = resolve(dir, m[1]);
    const common = resolve(g, readFileSync(join(g, "commondir"), "utf8").trim() || ".");
    return basename(common) === ".git" || basename(common) === ".bare" ? dirname(common) : common;
  } catch {
    return undefined;
  }
}
