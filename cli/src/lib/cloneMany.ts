import { AihubError } from "./errors.js";
import { parallelRepos, pool } from "./parallel.js";
import { spawn } from "./proc.js";
import { newCloneOptions } from "./team.js";
import { gitGate } from "./trace.js";

/**
 * Several `git clone`s at the same time (at most 4, or fewer with parallelRepos), each into its own new folder. The sign-in
 * header travels in the environment of that one git process (GIT_CONFIG_COUNT/KEY/VALUE, as gitSignIn.ts does), scoped to the
 * host of the clone URL: never on the command line (process list, audit logs) and never sent to another host.
 */
export interface CloneJob {
  /** the folder git runs in (the parent of `dir`; exists) */
  cwd: string;
  url: string;
  dir: string;
  /** the Authorization value ("Basic ...", "Bearer ..."), or undefined for the user's own credential helper */
  header?: string;
}

export interface CloneDone {
  ok: boolean;
  /** the last lines of git's error output when it failed */
  err: string;
}

export const MAX_PARALLEL_CLONES = 4;

/** The git configuration in the environment that adds `header` for the host of `url` only; undefined without a header or an http(s) URL. */
export function cloneAuthEnv(url: string, header: string | undefined, env: NodeJS.ProcessEnv): Record<string, string> | undefined {
  if (!header) return undefined;
  let host: string;
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" && u.protocol !== "http:") return undefined;
    host = `${u.protocol}//${u.host}/`;
  } catch {
    return undefined;
  }
  const n = Number(env.GIT_CONFIG_COUNT) || 0;
  return { GIT_CONFIG_COUNT: String(n + 1), [`GIT_CONFIG_KEY_${n}`]: `http.${host}.extraHeader`, [`GIT_CONFIG_VALUE_${n}`]: `Authorization: ${header}` };
}

function cloneOne(job: CloneJob, args: string[]): Promise<CloneDone> {
  if (gitGate(job.cwd, args)) return Promise.resolve({ ok: true, err: "" });
  // like tryGit: the environment of this process, plus the sign-in for this clone
  const extra = cloneAuthEnv(job.url, job.header, process.env);
  return new Promise<CloneDone>((done, fail) => {
    const child = spawn("git", args, { cwd: job.cwd, env: { ...process.env, ...(extra ?? {}) }, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr?.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    child.on("error", (e) => fail(new AihubError(`git is not available: ${e.message}`)));
    child.on("close", (code) => done({ ok: code === 0, err: stderr.split(/\r?\n/).filter(Boolean).slice(-2).join(" ").trim() }));
  });
}

/** Clones every job at the same time (at most MAX_PARALLEL_CLONES); the results keep the order of `jobs`. */
export function cloneMany(jobs: CloneJob[], o: { env: NodeJS.ProcessEnv; cwd: string }): Promise<CloneDone[]> {
  const n = Math.max(1, Math.min(parallelRepos(o.env), MAX_PARALLEL_CLONES));
  return pool(jobs, n, (j) => cloneOne(j, ["clone", "--quiet", ...newCloneOptions(o.cwd), j.url, j.dir]));
}
