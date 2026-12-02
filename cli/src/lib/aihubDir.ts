import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { git } from "./git.js";

/** `<git common dir>/aihub`: local state that is never committed (notes, watches, event log). Shared by all worktrees. */
const knownCommon = new Map<string, string>();

/** A caller that already asked git for the common dir (aihub status) saves the extra git call. */
export function rememberCommonDir(root: string, commonDir: string): void {
  knownCommon.set(root, commonDir);
}

export function aihubDir(root: string, ...parts: string[]): string {
  let common = knownCommon.get(root);
  if (common === undefined) {
    common = resolve(root, gitFolders(root)?.commonDir ?? git(root, ["rev-parse", "--git-common-dir"]).trim());
    knownCommon.set(root, common);
  }
  return join(common, "aihub", ...parts);
}

export interface GitFolders {
  /** The work tree: the folder that holds `.git`. */
  root: string;
  /** This work tree's own git folder (`.git`, or `.git/worktrees/<name>` for a linked worktree). */
  gitDir: string;
  /** The git folder all worktrees share. */
  commonDir: string;
}

/**
 * The git folders of `dir` read from the files, without starting git (one git process is about three on the target laptop):
 * the nearest `.git` folder, or the `gitdir:` line of a `.git` file plus its `commondir`. Undefined when a git variable points
 * elsewhere or nothing is found (a bare clone): the caller then asks git.
 */
export function gitFolders(dir: string, env: NodeJS.ProcessEnv = process.env): GitFolders | undefined {
  if (env.GIT_DIR || env.GIT_COMMON_DIR || env.GIT_WORK_TREE) return undefined;
  for (let d = resolve(dir); ; d = dirname(d)) {
    const dot = join(d, ".git");
    try {
      const st = statSync(dot);
      if (st.isDirectory()) return statSync(join(dot, "HEAD")).isFile() ? { root: d, gitDir: dot, commonDir: dot } : undefined;
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dot, "utf8"));
      if (!m) return undefined;
      const gitDir = resolve(d, m[1]);
      let commonDir = gitDir;
      try {
        commonDir = resolve(gitDir, readFileSync(join(gitDir, "commondir"), "utf8").trim());
      } catch {
        /* a submodule or a plain gitdir link: its own folder is the common one */
      }
      return { root: d, gitDir, commonDir };
    } catch {
      /* no .git here (or unreadable): one folder up */
    }
    if (dirname(d) === d) return undefined;
  }
}

/** The branch HEAD points at, from the HEAD file ("HEAD" when detached, like `git rev-parse --abbrev-ref HEAD`); undefined when unreadable. */
export function headBranch(gitDir: string): string | undefined {
  try {
    const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
    const m = /^ref:\s*(\S+)$/.exec(head);
    if (!m) return /^[0-9a-f]{40,64}$/i.test(head) ? "HEAD" : undefined;
    return m[1].replace(/^refs\/heads\//, "");
  } catch {
    return undefined;
  }
}

export function ensureDir(dir: string): string {
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Above this many characters a command's answer is a summary plus the file that holds all of it (it stays in the agent's context otherwise). */
export const LONG_OUTPUT = 4000;

/**
 * The whole text of a long answer in `<git common dir>/aihub/output/<name>` (outside a repository: the temp folder), so the
 * agent reads or searches only the part it needs. Returns the path, or "" when nothing could be written.
 */
export function saveOutput(cwd: string, name: string, text: string): string {
  let dir: string;
  try {
    dir = aihubDir(cwd, "output");
  } catch {
    dir = join(tmpdir(), "aihub-output");
  }
  try {
    const file = join(ensureDir(dir), name);
    writeFileSync(file, text, "utf8");
    return file;
  } catch {
    return "";
  }
}
