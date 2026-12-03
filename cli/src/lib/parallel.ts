import { gitSignInEnv } from "./gitSignIn.js";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "./proc.js";
import { configHome } from "./configHome.js";
import { AihubError } from "./errors.js";
import { bareHint, originSha, type GitResult } from "./git.js";
import { gitCommonDir } from "./storyWorktrees.js";
import { gitGate } from "./trace.js";
import { pool } from "./pool.js";
import { answerFromFiles } from "./gitFiles.js";

/**
 * Independent work at the same time: one repository per worker, at most `parallelRepos` workers. Two git processes never
 * run in the same repository (worktrees of one clone share it): work for one repository waits for the one before.
 */

export const DEFAULT_PARALLEL_REPOS = 15;
const MAX_PARALLEL_REPOS = 50;

/**
 * How many repositories aihub works on at the same time (commit, pr create/update, pipeline follow and status with
 * --all-repos; the fetches before a set or story). AIHUB_PARALLEL_REPOS, else `parallelRepos` in <config home>/settings.json,
 * else 15. 1 is one after the other, at most 50. A ceiling, because the hooks of a commit may run a test suite per repository.
 */
export function parallelRepos(env: NodeJS.ProcessEnv): number {
  const of = (v: unknown): number | undefined => {
    const n = Number(v);
    return Number.isInteger(n) && n >= 1 ? Math.min(n, MAX_PARALLEL_REPOS) : undefined;
  };
  const fromEnv = of(env.AIHUB_PARALLEL_REPOS);
  if (fromEnv) return fromEnv;
  try {
    const fromFile = of((JSON.parse(readFileSync(join(configHome(env), "settings.json"), "utf8")) as { parallelRepos?: unknown }).parallelRepos);
    if (fromFile) return fromFile;
  } catch {
    /* no settings file */
  }
  return DEFAULT_PARALLEL_REPOS;
}

/** Runs `fn` over `items` with at most `n` at the same time (lib/pool.ts). */
export { pool };

/** The repository a folder belongs to: its git common dir (shared by all worktrees of a clone), or the folder itself. */
export const repoKey = (dir: string): string => resolve(gitCommonDir(dir) ?? dir).toLowerCase();

/**
 * Runs `fn` over `items` in parallel per repository: items of the same repository (worktrees of one clone) go one after
 * the other in one worker, so no two of its git processes overlap. Results keep the order of `items`.
 */
export async function perRepository<T, R>(items: T[], dirOf: (x: T) => string, n: number, fn: (x: T, i: number) => Promise<R>): Promise<R[]> {
  const groups = new Map<string, number[]>();
  items.forEach((x, i) => {
    const k = repoKey(dirOf(x));
    groups.set(k, [...(groups.get(k) ?? []), i]);
  });
  const out: R[] = new Array(items.length);
  await pool([...groups.values()], n, async (idx) => {
    for (const i of idx) out[i] = await fn(items[i], i);
  });
  return out;
}

const locks = new Map<string, Promise<unknown>>();

/** One git process per repository at a time, for the async git calls of this process. */
export function withRepoLock<R>(dir: string, fn: () => Promise<R>): Promise<R> {
  const k = repoKey(dir);
  const before = locks.get(k) ?? Promise.resolve();
  const run = before.then(fn, fn);
  const tail = run.catch(() => undefined);
  locks.set(k, tail);
  void tail.then(() => {
    if (locks.get(k) === tail) locks.delete(k);
  });
  return run;
}

/** git without blocking: other repositories go on meanwhile (a hook running tests, a push, a fetch). Same result as gitRaw. */
export function gitRawAsync(cwd: string, args: string[], env?: Record<string, string>): Promise<GitResult> {
  if (gitGate(cwd, args)) return Promise.resolve({ status: 0, stdout: "", stderr: "" });
  return withRepoLock(
    cwd,
    () =>
      new Promise<GitResult>((done, fail) => {
        const child = spawn("git", args, { cwd, env: env ? { ...process.env, ...env } : undefined, stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        child.stdout?.setEncoding("utf8").on("data", (d: string) => (stdout += d));
        child.stderr?.setEncoding("utf8").on("data", (d: string) => (stderr += d));
        child.on("error", (e) => fail(new AihubError(`git is not available: ${e.message}`)));
        child.on("close", (code) => {
          const err = stderr.trim();
          done({ status: code ?? 1, stdout: stdout.split("\r\n").join("\n").trimEnd(), stderr: code ? err + bareHint(cwd, err) : err });
        });
      }),
  );
}

/** gitRawAsync that throws like git(): the trimmed output, or "" with allowFail. */
export async function gitAsync(cwd: string, args: string[], opts: { allowFail?: boolean; env?: Record<string, string> } = {}): Promise<string> {
  const r = await gitRawAsync(cwd, args, opts.env);
  if (r.status !== 0) {
    if (opts.allowFail) return "";
    throw new AihubError(`git ${args.join(" ")} failed: ${r.stderr.split("\n")[0]}`);
  }
  return r.stdout;
}

const FETCH = ["fetch", "--quiet", "--prune", "origin"];

/** One folder per repository: worktrees of the same clone share their refs, so one fetch is enough for all of them. */
export function onePerRepository(dirs: string[]): string[] {
  const seen = new Set<string>();
  return dirs.filter((d) => {
    const k = repoKey(d);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** `git fetch origin` in every repository at the same time (at most parallelRepos); a failed fetch is no error (offline works on). */
export async function fetchOrigins(dirs: string[], env: NodeJS.ProcessEnv): Promise<void> {
  await pool(onePerRepository(dirs), parallelRepos(env), (d) => gitRawAsync(d, FETCH));
}

/**
 * The same for code that cannot wait (opening a set is synchronous): one small node process starts the fetches side by
 * side and ends when all are done. One repository needs no helper. A failed fetch is no error.
 */
export function fetchOriginsSync(dirs: string[], env: NodeJS.ProcessEnv): void {
  const todo = onePerRepository(dirs).filter((d) => !gitGate(d, FETCH));
  if (!todo.length) return;
  if (todo.length === 1) {
    spawnSync("git", FETCH, { cwd: todo[0], stdio: "ignore" });
    return;
  }
  // the helper's git processes inherit its environment: aihub's sign-in for git when that setting is on (gitSignIn.ts)
  const signIn = gitSignInEnv(todo[0], FETCH, process.env);
  spawnSync(process.execPath, ["-e", FETCH_HELPER, String(parallelRepos(env)), JSON.stringify(FETCH), ...todo], { stdio: "ignore", timeout: 10 * 60_000, ...(signIn ? { env: { ...process.env, ...signIn } } : {}) });
}

/** argv: n, the git arguments as JSON, the folders. Every git process hidden; at most n at once. */
export const FETCH_HELPER = `
const { spawn } = require("node:child_process");
const [n, argsJson, ...dirs] = process.argv.slice(1);
const args = JSON.parse(argsJson);
let next = 0;
const one = () => {
  if (next >= dirs.length) return Promise.resolve();
  const cwd = dirs[next++];
  return new Promise((done) => {
    const c = spawn("git", args, { cwd, stdio: "ignore", windowsHide: true });
    c.on("error", done);
    c.on("close", done);
  }).then(one);
};
Promise.all(Array.from({ length: Math.min(Number(n) || 1, dirs.length) }, one)).then(() => process.exit(0));
`;

/** pushIfNeeded without blocking (the push of `pr create` may run a pre-push hook): true when a push happened. */
export async function pushIfNeededAsync(cwd: string, branch: string, noVerify = false): Promise<boolean> {
  const remoteSha = originSha(cwd, branch); // the remote-tracking ref, not a network call (see originSha)
  // HEAD and the upstream from the .git files (gitFiles.ts): no git process unless the files cannot answer
  const head = fromFiles(cwd, ["rev-parse", "HEAD"]);
  const local = (head?.status === 0 ? head.stdout : await gitAsync(cwd, ["rev-parse", "HEAD"])).trim();
  const pushArgs = ["push", ...(noVerify ? ["--no-verify"] : []), "--set-upstream", "origin", `HEAD:refs/heads/${branch}`];
  if (remoteSha === local) {
    // on origin already: still make origin/<branch> the upstream (see pushIfNeeded)
    if (!(await upstreamIsOrigin(cwd, branch))) await gitAsync(cwd, pushArgs);
    return false;
  }
  await gitAsync(cwd, pushArgs);
  return true;
}

/**
 * Is origin/<branch> the upstream of <branch>: branch.<b>.remote is origin and branch.<b>.merge is refs/heads/<b> (what
 * `rev-parse --abbrev-ref @{u}` names origin/<branch>; the caller already knows the remote-tracking ref exists). From the
 * .git files; git is asked only when they cannot answer.
 */
async function upstreamIsOrigin(cwd: string, branch: string): Promise<boolean> {
  const remote = fromFiles(cwd, ["config", "--get", `branch.${branch}.remote`]);
  const merge = fromFiles(cwd, ["config", "--get", `branch.${branch}.merge`]);
  if (remote && merge) return remote.status === 0 && merge.status === 0 && remote.stdout.trim() === "origin" && merge.stdout.trim() === `refs/heads/${branch}`;
  return (await gitAsync(cwd, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], { allowFail: true })).trim() === `origin/${branch}`;
}

/** answerFromFiles, unless AIHUB_GIT_FROM_FILES=0 switched it off (then git is asked, as in proc.ts). */
const fromFiles = (cwd: string, args: string[]) => (process.env.AIHUB_GIT_FROM_FILES === "0" ? undefined : answerFromFiles(cwd, args));
