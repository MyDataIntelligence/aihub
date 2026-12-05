import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { cpus, freemem } from "node:os";
import { basename, join } from "node:path";
import { aihubDir, ensureDir } from "./aihubDir.js";
import { projectVenv, testEnv } from "./commit.js";
import type { Ctx } from "./context.js";
import { workItemFromBranch } from "./git.js";
import { addJob, boardFor, readJobs, setState, type Board } from "./jobs.js";
import { allLocalRuns, countsOf, outcomeOf, recordLocalRun, type LocalRun } from "./localTests.js";
import { firstErrorOf, parseLines } from "./pipelineLog.js";
import { spawn, spawnSync } from "./proc.js";
import { noteWorkErrorsNow } from "./workErrors.js";

/**
 * Long local test runs: `aihub test changed --run` remembers per repository how long a run took (test-results.json). A run
 * expected to take longer than BACKGROUND_AFTER_MS starts in one detached aihub process with its output in a file, a job on the
 * board and a milestone note; the command answers at once and `aihub test status` / `aihub wait --tests` give the outcome. So a
 * run never hits the shell time-out of the agent (opencode: 120 s) and is never started a second time on the same work.
 */

/** Expected longer than this: the run goes to the background (under the 120 s shell limit of the agent clients). */
export const BACKGROUND_AFTER_MS = 90_000;
/** Parallel workers pay off only for a run this long: each worker starts its own interpreter. */
export const PARALLEL_AFTER_MS = 20_000;

export interface BackgroundRun {
  schema: 1;
  pid?: number;
  root: string;
  /** the commands as test changed chose them (recorded like this, so the tree check knows them) */
  commands: string[];
  /** what really runs: the commands with their workers */
  run: string[];
  workers?: number;
  /** the project's .venv first on PATH (pytest-xdist was found there) */
  venv?: boolean;
  startedAt: string;
  expectedMs: number;
  tree: string;
  head: string;
  branch: string;
  files: string[];
  criterion?: number;
  state: "running" | "passed" | "failed";
  exit?: number;
  endedAt?: string;
  outcome?: string;
  log: string;
  board?: Board;
  job?: string;
}

const key = (root: string) => createHash("sha1").update(root.replace(/\\/g, "/").toLowerCase()).digest("hex").slice(0, 10);
/** One background run per work tree (worktrees share the git folder, so the file name carries the folder). */
export const backgroundFile = (root: string) => aihubDir(root, `test-background-${key(root)}.json`);

export function readBackground(root: string): BackgroundRun | undefined {
  try {
    return JSON.parse(readFileSync(backgroundFile(root), "utf8")) as BackgroundRun;
  } catch {
    return undefined;
  }
}

function writeBackground(r: BackgroundRun): void {
  const file = backgroundFile(r.root);
  ensureDir(aihubDir(r.root));
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(r, null, 2), "utf8");
  renameSync(tmp, file);
}

const alive = (pid: number | undefined): boolean => {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** Still running: the state says so and its process lives (a run whose process died has no outcome). */
export const isRunning = (r: BackgroundRun | undefined): boolean => !!r && r.state === "running" && (r.pid === undefined || alive(r.pid));

/**
 * How long these commands take with one worker: the last run of the same command in this repository (any branch), else the
 * last run at all; a parallel run counts its time times its workers (so the next run is parallel again, not 10 times slower).
 */
export function expectedMs(root: string, commands: string[]): number {
  const newestFirst = allLocalRuns(root).sort((a, b) => b.at.localeCompare(a.at));
  const oneWorker = (r: LocalRun | undefined) => (r ? r.durationMs * (r.workers ?? 1) : 0);
  return commands.reduce((sum, c) => sum + oneWorker(newestFirst.find((r) => r.command === c) ?? newestFirst[0]), 0);
}

/** How busy the cores are right now (0..1), measured over a short moment. */
export function cpuBusy(sampleMs = 200): number {
  const snap = () => cpus().reduce((a, c) => ({ idle: a.idle + c.times.idle, total: a.total + c.times.user + c.times.nice + c.times.sys + c.times.irq + c.times.idle }), { idle: 0, total: 0 });
  const a = snap();
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, sampleMs);
  const b = snap();
  const total = b.total - a.total;
  return total > 0 ? Math.min(1, Math.max(0, 1 - (b.idle - a.idle) / total)) : 0;
}

/** Workers for a test run: never more than cores - 1, fewer as the machine is busier or short of memory; at least 1. */
export function workersFor(cores: number, busy: number, freeBytes = Number.POSITIVE_INFINITY): number {
  const max = Math.max(1, cores - 1);
  let n = Math.floor(max * (1 - busy));
  if (freeBytes < 2 * 1024 ** 3) n = Math.min(n, 2);
  return Math.max(1, Math.min(max, n));
}

/** pytest-xdist in the project's own virtual environment (.venv or venv): pytest may then run with -n. */
export function venvWithXdist(root: string): boolean {
  // the environment the tests run in (a linked worktree may borrow the main checkout's), else the folders by name
  const used = projectVenv(root)?.venv;
  for (const venv of used ? [used] : [".venv", "venv"].map((v) => join(root, v))) {
    if (existsSync(join(venv, "Lib", "site-packages", "xdist"))) return true;
    try {
      for (const py of readdirSync(join(venv, "lib"))) if (existsSync(join(venv, "lib", py, "site-packages", "xdist"))) return true;
    } catch {
      /* no posix venv here */
    }
  }
  return false;
}

/** The command with its own parallel workers: pytest -n (only with xdist), vitest and jest --maxWorkers; untouched when it names its workers. */
export function withWorkers(cmd: string, workers: number, xdist: boolean): string {
  if (workers < 2) return cmd;
  if (/\bpytest\b/.test(cmd)) {
    if (!xdist || /(^|\s)(-n\s*\S|--numprocesses|-p\s+no:xdist|--dist\b)/.test(cmd)) return cmd;
    return cmd.replace(/\bpytest\b/, `pytest -n ${workers}`);
  }
  if (/\b(vitest|jest)\b/.test(cmd) && !/--maxWorkers|--pool|--no-file-parallelism|--runInBand|(^|\s)-i(\s|$)/.test(cmd)) {
    return cmd.replace(/\b(vitest run|vitest|jest)\b/, `$1 --maxWorkers=${workers}`);
  }
  return cmd;
}

export interface Parallel {
  run: string[];
  workers?: number;
  venv?: boolean;
}

/** The commands as they run: parallel when the run is long enough to gain from it. */
export function parallelPlan(root: string, commands: string[], expected: number, machine: () => { cores: number; busy: number; freeBytes: number } = () => ({ cores: cpus().length, busy: cpuBusy(), freeBytes: freemem() })): Parallel {
  if (expected < PARALLEL_AFTER_MS || !commands.some((c) => /\b(pytest|vitest|jest)\b/.test(c))) return { run: commands };
  const m = machine();
  const workers = workersFor(m.cores, m.busy, m.freeBytes);
  const xdist = commands.some((c) => /\bpytest\b/.test(c)) && venvWithXdist(root);
  const run = commands.map((c) => withWorkers(c, workers, xdist));
  if (run.every((c, i) => c === commands[i])) return { run: commands };
  return { run, workers, venv: xdist && run.some((c, i) => c !== commands[i] && /\bpytest\b/.test(c)) };
}

export const minutes = (ms: number): string => (ms < 90_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : `${Math.round(ms / 60_000)} min`);
const hhmm = (iso: string) => iso.slice(11, 16);

/** The board of the run: the story of the branch, else the board "tests". */
function boardOf(ctx: Ctx, branch: string): Board {
  const story = workItemFromBranch(branch);
  return story ? boardFor(ctx, { id: String(story) }) : boardFor(ctx, { board: "tests" });
}
/** The board's brakes are for subagents; a test run is not held by them. */
const unbraked = { cores: Number.MAX_SAFE_INTEGER, freeBytes: Number.MAX_SAFE_INTEGER };

function jobStart(ctx: Ctx, r: BackgroundRun, note: string): { board: Board; job: string } | undefined {
  try {
    const board = boardOf(ctx, r.branch);
    const task = `tests: ${basename(r.root)}`.slice(0, 40);
    const now = (ctx.now ?? Date.now)();
    const open = readJobs(board).find((j) => j.state !== "done" && j.task.toLowerCase() === task.toLowerCase());
    const id = open ? open.id : addJob(board, { task, agent: "aihub", folder: r.root }, now, unbraked).job.id;
    setState(board, id, "running", { last: note, reason: "" }, now, unbraked);
    return { board, job: id };
  } catch {
    return undefined; // the board is a view; the run goes on without it
  }
}

function jobEnd(ctx: Ctx, r: BackgroundRun): void {
  if (!r.board || !r.job) return;
  try {
    setState(r.board, r.job, r.state === "passed" ? "done" : "failed", { last: r.outcome ?? r.state }, (ctx.now ?? Date.now)(), unbraked);
  } catch {
    /* the board is a view */
  }
}

/**
 * Starts the run in the background: one detached `aihub test background-run` with its output in a file. The state file
 * says what runs; the board gets a job with the milestone note. Returns the line for the agent.
 */
export function startBackground(ctx: Ctx, r: Omit<BackgroundRun, "schema" | "state" | "log" | "pid">): string {
  const log = backgroundFile(r.root).replace(/\.json$/, ".log");
  const run: BackgroundRun = { schema: 1, ...r, state: "running", log };
  const note = `tests run in the background, expected ~${minutes(r.expectedMs)}${r.workers ? `, ${r.workers} workers` : ""}`;
  Object.assign(run, jobStart(ctx, run, note) ?? {});
  writeBackground(run);
  const fd = openSync(log, "w");
  try {
    if (ctx.spawnBackground) ctx.spawnBackground(["test", "background-run", "--state", backgroundFile(r.root)]);
    else if (!process.env.VITEST) {
      // never a detached process from a test run of aihub itself
      const child = spawn(process.execPath, [process.argv[1], "test", "background-run", "--state", backgroundFile(r.root)], { cwd: r.root, detached: true, stdio: ["ignore", fd, fd], windowsHide: true });
      child.unref();
      run.pid = child.pid;
      writeBackground(run);
    }
  } finally {
    closeSync(fd);
  }
  const where = run.board && run.job ? `; job ${run.job} on the board ${run.board.label}` : "";
  return `${note} (from the last run here)${where}. The outcome: aihub wait --tests (or aihub test status). Work on meanwhile; do not start them again.`;
}

/** `aihub test background-run --state <file>`: the detached process. Runs the commands, records each run, writes the outcome. */
export function runBackground(ctx: Ctx, stateFile: string): void {
  const r = JSON.parse(readFileSync(stateFile, "utf8")) as BackgroundRun;
  r.pid = process.pid;
  writeBackground(r);
  // the project's own Python for every run (the same environment as a run in the foreground)
  const env = { ...process.env, ...(testEnv(r.root)?.env ?? {}) };
  const runs: LocalRun[] = [];
  let exit = 0;
  for (let i = 0; i < r.commands.length && exit === 0; i++) {
    const from = existsSync(r.log) ? statSync(r.log).size : 0;
    const fd = openSync(r.log, "a");
    const started = Date.now();
    let code: number;
    try {
      writeFileSync(fd, `running: ${r.run[i]}\n`);
      const p = spawnSync(r.run[i], { cwd: r.root, shell: true, env, stdio: ["ignore", fd, fd], windowsHide: true });
      code = p.status ?? 1;
    } finally {
      closeSync(fd);
    }
    const output = readFileSync(r.log, "utf8").slice(from);
    const run: LocalRun = { command: r.commands[i], exit: code, ...countsOf(output), durationMs: Date.now() - started, at: new Date((ctx.now ?? Date.now)()).toISOString(), head: r.head, branch: r.branch, files: r.files, ...(r.criterion ? { criterion: r.criterion } : {}), ...(r.tree ? { tree: r.tree } : {}), ...(r.workers ? { workers: r.workers } : {}) };
    runs.push(run);
    if (r.branch) recordLocalRun(r.root, run);
    exit = code;
    // the work error log: the first real error of the test output, as a foreground run keeps it
    const failure = code !== 0 ? firstErrorOf(parseLines(output.slice(-200_000))) : null;
    if (failure) noteWorkErrorsNow(ctx, [{ source: /pytest/.test(r.commands[i]) ? "pytest" : "test", message: failure.text, branch: r.branch || undefined, ref: `${r.head} ${r.commands[i]}` }]);
  }
  const took = runs.reduce((s, x) => s + x.durationMs, 0);
  const done: BackgroundRun = { ...r, state: exit === 0 ? "passed" : "failed", exit, endedAt: new Date((ctx.now ?? Date.now)()).toISOString(), outcome: `${runs.map((x) => outcomeOf(x, false)).join("; ")} in ${minutes(took)}` };
  writeBackground(done);
  jobEnd(ctx, done);
}

/** The failing tests (pytest, vitest, jest) and the end of the first stack trace: what the agent needs, not the whole output. */
export function failureSummary(output: string): { failing: string[]; trace: string[] } {
  const lines = output.replace(/\x1b\[[0-9;]*m/g, "").split(/\r?\n/);
  const failing: string[] = [
    ...new Set(
      lines
        .map((l) => /^(?:FAILED|ERROR) (\S+)/.exec(l)?.[1] ?? /^\s*(?:FAIL|×|✗)\s+(\S.*?)\s*$/.exec(l)?.[1] ?? /^\s*●\s+(\S.*?)\s*$/.exec(l)?.[1])
        .filter((x): x is string => !!x && !/^Test suite failed/i.test(x)),
    ),
  ];
  if (failing.length > 20) failing.splice(20, failing.length, `(+${failing.length - 20} more in the whole output)`);
  // pytest: the block under the first "____ test_x ____" header; vitest/jest: the block under the first FAIL/● line
  let start = lines.findIndex((l) => /^_{3,} .+ _{3,}$/.test(l));
  let end = start >= 0 ? lines.findIndex((l, i) => i > start && (/^_{3,} .+ _{3,}$/.test(l) || /^={3,} /.test(l))) : -1;
  if (start < 0) {
    start = lines.findIndex((l) => /^\s*(●|FAIL)\s/.test(l) && !/Test suite failed/.test(l));
    end = start >= 0 ? lines.findIndex((l, i) => i > start + 1 && (/^\s*(●|FAIL)\s/.test(l) || /^\s*(Test Files|Tests:)\s/.test(l) || /⎯{5,}/.test(l))) : -1;
  }
  const block = start >= 0 ? lines.slice(start + 1, end > start ? end : undefined) : lines;
  const trace = block.map((l) => l.replace(/\s+$/, "")).filter((l) => l.trim()).slice(-15);
  return { failing, trace };
}

/** The answer of `aihub test status` and `aihub wait --tests`; undefined when no run was started in this folder. */
export function backgroundStatus(root: string, now: number): { text: string; state: "running" | "passed" | "failed" | "stopped"; run: BackgroundRun } | undefined {
  const r = readBackground(root);
  if (!r) return undefined;
  if (r.state === "running") {
    if (isRunning(r)) {
      const so = now - Date.parse(r.startedAt);
      return { run: r, state: "running", text: `tests run in the background since ${hhmm(r.startedAt)} UTC (${minutes(so)} of expected ~${minutes(r.expectedMs)}): ${r.run.join(" && ")}; aihub wait --tests` };
    }
    return { run: r, state: "stopped", text: `the background test run stopped without an outcome (its process is gone); output so far: ${r.log}. Run aihub test changed --run again.` };
  }
  if (r.state === "passed") return { run: r, state: "passed", text: `tests passed in the background (${r.outcome}, ended ${hhmm(r.endedAt ?? r.startedAt)} UTC); this is for you, not for the PR (its test table holds only functional tests)` };
  let output = "";
  try {
    output = readFileSync(r.log, "utf8").slice(-400_000);
  } catch {
    /* the log is gone: the outcome alone */
  }
  const f = failureSummary(output);
  return {
    run: r,
    state: "failed",
    text: [
      `tests failed in the background (exit ${r.exit}: ${r.outcome}, ended ${hhmm(r.endedAt ?? r.startedAt)} UTC)`,
      ...(f.failing.length ? ["failing:", ...f.failing.map((x) => `  ${x}`)] : []),
      ...(f.trace.length ? ["end of the stack trace:", ...f.trace.map((x) => `  ${x}`)] : []),
      `whole output: ${r.log}. Fix the cause, then aihub test changed --run again; never skip, delete or weaken a test to get green (behaviour that changes on purpose, or the user asks: update the test to it).`,
    ].join("\n"),
  };
}
