import { resolve } from "node:path";
import { isGitWrite } from "./trace.js";

/**
 * One answer per git read while a command runs. Starting git costs about three processes on the target laptop, and the
 * parts of one command asked the same things again (the top folder, the common .git folder, the remote URL, the branch).
 *
 * - Answers that only a configuration change can change (`rev-parse --show-toplevel`, `--git-common-dir`, `--git-path x`,
 *   `config --get key`) are kept until the command ends or git changes the configuration.
 * - Answers that depend on HEAD or the refs (`rev-parse HEAD`, `--abbrev-ref HEAD`, `--verify ref`, `branch --show-current`,
 *   `merge-base`, `symbolic-ref`, `worktree list`) are kept until any other process starts (a commit, checkout, fetch or push, or a test or hook
 *   that may run git itself), and at most 5 seconds, for the commands that wait.
 *
 * Only on while `aihub <command>` runs (router `main`); a library call outside a command always asks git.
 */
const STABLE_REV_PARSE = new Set(["--show-toplevel", "--git-common-dir", "--git-dir", "--absolute-git-dir", "--show-cdup", "--show-prefix", "--is-inside-work-tree", "--is-bare-repository", "--path-format=absolute"]);
/** Subcommands that never move HEAD or a ref; every other process may (fetch updates refs/remotes, a test may run git). */
const LEAVES_REFS = new Set(["rev-parse", "symbolic-ref", "log", "show", "diff", "diff-tree", "diff-index", "status", "rev-list", "for-each-ref", "ls-files", "ls-tree", "cat-file", "describe", "blame", "merge-base", "config", "branch", "ls-remote", "worktree", "version", "grep", "shortlog", "name-rev", "check-ignore", "var", "remote"]);
/** Writes that change the index or add objects, never HEAD or a ref (`aihub commit` runs `add` and `write-tree` before it asks the branch). */
const INDEX_ONLY = new Set(["add", "rm", "mv", "write-tree", "hash-object", "update-index", "read-tree", "restore", "checkout-index"]);
/** rev-parse options that print exactly one line each: one call with several of them also answers each one alone. */
const ONE_LINE = new Set(["--show-toplevel", "--git-common-dir", "--git-dir", "--absolute-git-dir"]);
const VOLATILE_MS = 5_000;

type Kind = "stable" | "volatile";
interface Entry {
  result: unknown;
  at: number;
}

let depth = 0;
const stable = new Map<string, Entry>();
const volatile = new Map<string, Entry>();

/** Turns the memo on for one command; the returned function turns it off again (nested commands share it). */
export function beginGitMemo(): () => void {
  depth++;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    if (--depth <= 0) {
      depth = 0;
      stable.clear();
      volatile.clear();
    }
  };
}

function kindOf(args: string[]): Kind | undefined {
  const [sub, ...rest] = args;
  if (sub === "rev-parse") {
    let onlyStable = rest.length > 0;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--git-path") i++;
      else if (!STABLE_REV_PARSE.has(rest[i])) onlyStable = false;
    }
    return onlyStable ? "stable" : "volatile";
  }
  if (sub === "config") return rest.length === 2 && rest[0] === "--get" ? "stable" : undefined;
  if (sub === "branch") return rest.length === 1 && rest[0] === "--show-current" ? "volatile" : undefined;
  if (sub === "merge-base") return "volatile";
  // the worktrees of a clone: `worktree open` of a set asked three times; a `worktree add` or `remove` is a write and clears it
  if (sub === "worktree") return rest[0] === "list" ? "volatile" : undefined;
  if (sub === "symbolic-ref") return isGitWrite(args) ? undefined : "volatile";
  return undefined;
}

interface Opts {
  cwd?: string;
  encoding?: string;
  env?: unknown;
  input?: unknown;
}

/** The key of a memoizable `spawnSync("git", args, opts)`, or undefined. */
function keyOf(command: unknown, args: unknown, opts: unknown): { key: string; kind: Kind } | undefined {
  if (!depth || command !== "git" || !Array.isArray(args)) return undefined;
  const o = (opts ?? {}) as Opts;
  if (o.encoding !== "utf8" || o.env !== undefined || o.input !== undefined) return undefined;
  const kind = kindOf(args.map(String));
  if (!kind) return undefined;
  return { key: `${resolve(o.cwd ?? process.cwd())}\0${args.join("\0")}`, kind };
}

/** A remembered answer for this spawn, or undefined. */
export function gitMemoGet(command: unknown, args: unknown, opts: unknown): unknown {
  const k = keyOf(command, args, opts);
  if (!k) return undefined;
  const e = (k.kind === "stable" ? stable : volatile).get(k.key);
  if (!e) return undefined;
  if (k.kind === "volatile" && Date.now() - e.at > VOLATILE_MS) {
    volatile.delete(k.key);
    return undefined;
  }
  return { ...(e.result as object) };
}

export function gitMemoPut(command: unknown, args: unknown, opts: unknown, result: unknown): void {
  const k = keyOf(command, args, opts);
  if (!k || !result || (result as { error?: unknown }).error) return;
  const at = Date.now();
  (k.kind === "stable" ? stable : volatile).set(k.key, { result, at });
  const r = result as { status?: number | null; stdout?: string };
  if (r.status !== 0 || typeof r.stdout !== "string") return;
  const list = (args as unknown[]).map(String);
  const also = (other: string[], stdout: string, into: Map<string, Entry>) => {
    const ok = keyOf(command, other, opts);
    if (ok) into.set(ok.key, { result: { ...r, stdout, output: [null, stdout, ""] }, at });
  };
  const [sub, ...rest] = list;
  // `rev-parse --show-toplevel --git-common-dir` (aihub status) also answers `rev-parse --show-toplevel` alone
  if (sub === "rev-parse" && rest.length > 1 && rest.every((a) => ONE_LINE.has(a))) {
    const lines = r.stdout.replace(/\r\n/g, "\n").split("\n").filter((l, i, all) => i < all.length - 1 || l !== "");
    if (lines.length === rest.length) rest.forEach((flag, i) => also(["rev-parse", flag], `${lines[i]}\n`, stable));
  }
  // the branch, asked in two forms by different parts of a command; the same answer unless HEAD is detached
  const name = r.stdout.trim();
  if (name && name !== "HEAD") {
    if (list.join(" ") === "rev-parse --abbrev-ref HEAD") also(["branch", "--show-current"], r.stdout, volatile);
    else if (list.join(" ") === "branch --show-current") also(["rev-parse", "--abbrev-ref", "HEAD"], r.stdout, volatile);
  }
}

/** Called before every child process: forgets what that process may change. */
export function gitMemoBeforeSpawn(command: unknown, args: unknown): void {
  if (!depth) return;
  const list = Array.isArray(args) ? args.map(String) : [];
  const isGit = /(^|[\\/])git(\.exe)?$/i.test(String(command));
  let i = 0;
  while (isGit && i < list.length && list[i].startsWith("-")) i += list[i] === "-c" || list[i] === "-C" ? 2 : 1;
  const sub = isGit ? (list[i] ?? "") : "";
  const write = isGit && isGitWrite(list);
  if (isGit && ((!write && LEAVES_REFS.has(sub)) || INDEX_ONLY.has(sub))) return;
  volatile.clear();
  // only git itself changes the configuration (a test or az does not): the top folder and the remote URL stay
  if (write && ["config", "remote", "init", "clone", "worktree", "submodule"].includes(sub)) stable.clear();
}
