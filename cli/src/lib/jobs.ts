import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { cpus, freemem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { configHome } from "./configHome.js";
import type { Ctx } from "./context.js";
import { storySetFolder } from "./e2e/state.js";
import { currentBranch, workItemFromBranch } from "./git.js";
import { gitFolders, headBranch } from "./aihubDir.js";
import { AihubError } from "./errors.js";
import { renameInPlace, withFileLock } from "./fileLock.js";

/**
 * The jobs board: what the orchestrator handed out to its subagents (and what it does itself), with the owner, the state,
 * the last line of progress and what is still to do. One small JSON file per job in one folder, so subagents that write
 * at the same time never touch the same file; `list` merges them into one compact table (tokens: the board is read often).
 *
 * The folder of a story's board is the same from every folder on this PC: `.aihub-jobs-<id>/` in the story's set folder
 * (beside `.aihub-run-<id>.json`, which the bar already watches), else <config home>/stories/.aihub-jobs-<id>/; a board without a
 * story is <config home>/jobs/<name>/. So a subagent in another folder (a worktree, the home folder) sees the same board.
 *
 * A job with a key (`repo:<name>`, `pr:<id>`, `workitem:<id>`) holds that key while it runs: a second job on the same key
 * stays queued with the reason. The brakes are here, in the CLI, not in the agent text: free memory, busy cores and a
 * model limit (429) keep a job queued with the reason on the board instead of starting it.
 *
 * Writers at the same time: every change of a job is one read-change-write under a lock on that job's file, and raises
 * its `rev`; a start with a key also holds a lock on the key, so two starts on the same key never both run. A writer that
 * says which rev it read (`rev`) and finds a newer one is refused with what changed. A subagent (AIHUB_JOB set) changes
 * only its own job; the orchestrator (no AIHUB_JOB) and the user's answer change any job. Everyone reads the whole board.
 */

export const JOB_STATES = ["queued", "running", "waiting", "done", "failed"] as const;
export type JobState = (typeof JOB_STATES)[number];

/** What a waiting job asks the user; the bar shows it and answers with `aihub jobs answer`. */
export interface JobQuestion {
  text: string;
  choices?: { label: string; description?: string }[];
  kind: "question" | "permission" | "chat";
}

export interface Job {
  schema: 1;
  id: string;
  /** raised by every write; a writer that read an older rev is refused (no "the last one wins") */
  rev?: number;
  task: string;
  /** who does it: the subagent (aihub-repo, aihub-tests, ...) or the orchestrator itself */
  agent?: string;
  /** a resource only one running job may hold: repo:<name>, pr:<id>, workitem:<id> */
  key?: string;
  /** the folder the job works in (checked to exist when the job is added); `jobs start` prints it, so a subagent never types the path */
  folder?: string;
  /** jobs that must be done first */
  after?: string[];
  state: JobState;
  /** the last line of progress or the result */
  last?: string;
  /** why it waits or stays queued (a brake, a key, the user) */
  reason?: string;
  /** what is still to do */
  todo?: string;
  /** the acceptance criteria and hard requirements of this part, word for word from the story, the contract or the user (never a summary): `jobs start` prints them */
  criteria?: string;
  /** the subagent's word per criterion at done ("1 met; 2 met; 3 not met: only 5 test files") */
  checked?: string;
  link?: string;
  /** where the work runs, so a click can open it: the opencode session id of the subagent, or a terminal name */
  session?: string;
  /** set while the job waits for the user's answer */
  question?: JobQuestion;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  /** how many times it ran (a failed job may run once more on a stronger model) */
  attempts: number;
  /** after this long without an update a running job is stale (per kind of job, staleMsFor): the bar reads it from the file */
  staleAfterMs?: number;
  /** the subagent's notes (the full diagnosis, the log lines it read), kept beside the job: `jobs done --details-file` */
  details?: string;
}

/** The notes of a job are kept up to this size; a longer file is cut with a line that says so. */
export const DETAILS_MAX = 256 * 1024;

/** A running job without an update for this long is shown as stale (its subagent may have stopped): the default. */
export const STALE_MS = 15 * 60_000;
/** A job that only reads (research, review, PR text): it answers in minutes, so 5 minutes without a word is stale. */
export const STALE_READ_MS = 5 * 60_000;
/** A Fabric test job (key fabric:<workspace>): a run with notebooks and pipelines takes long; the CLI beats every minute while it waits. */
export const STALE_FABRIC_MS = 30 * 60_000;

/** How long a running job may go without an update before the board calls it stale: per kind of job. */
export function staleMsFor(j: Pick<Job, "key" | "agent">): number {
  if (j.key?.startsWith("fabric:")) return STALE_FABRIC_MS;
  if (j.agent && LIGHT_AGENTS.includes(j.agent)) return STALE_READ_MS;
  return STALE_MS;
}
/** After a model limit (429, quota) the board starts at most half as many jobs for this long. */
export const THROTTLE_MS = 10 * 60_000;
/** Below this much free memory no new job starts. */
export const MIN_FREE_BYTES = 1.5 * 1024 ** 3;
/** A task is a title on the board and in the bar: short, and different from the other open jobs. */
export const TASK_MAX = 40;

/** Jobs that only read or write text count half against the cores. */
export const LIGHT_AGENTS = ["aihub-researcher", "aihub-diagnose", "aihub-pr-text", "aihub-review"];

export interface Board {
  dir: string;
  /** what the user sees as the board's name */
  label: string;
}

const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80);

/** The board of the last `aihub jobs add` on this PC: the default for a subagent that was given no board. */
const lastBoardFile = (ctx: Ctx) => join(configHome(ctx.env), "jobs", "last-board");

export function rememberBoard(ctx: Ctx, ref: string): void {
  const file = lastBoardFile(ctx);
  try {
    if (existsSync(file) && readFileSync(file, "utf8").trim() === ref) return;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${ref}\n`, "utf8");
  } catch {
    /* only a default for later */
  }
}

/** No --id/--board: AIHUB_BOARD, else the story of this branch when its board has jobs, else the board of the last `jobs add`. */
function defaultBoardRef(ctx: Ctx): { id?: string; board?: string } | Board | undefined {
  if (ctx.env.AIHUB_BOARD?.trim()) return { id: ctx.env.AIHUB_BOARD.trim() };
  try {
    const folders = gitFolders(ctx.cwd); // the HEAD file: a card or a list needs no git process
    const story = workItemFromBranch((folders && headBranch(folders.gitDir)) ?? currentBranch(ctx.cwd));
    if (story) {
      // the board itself: boardFor need not look for the story's set a second time
      const b = boardFor(ctx, { id: String(story) });
      if (existsSync(b.dir)) return b;
    }
  } catch {
    /* not in a git repository: the last board */
  }
  try {
    const last = readFileSync(lastBoardFile(ctx), "utf8").trim();
    if (last) return /^(?:AB#)?\d+$/i.test(last) ? { id: last } : { board: last };
  } catch {
    /* no board yet */
  }
  return undefined;
}

/**
 * The board of a story (`--id`) or a named board (`--board`), the same from every folder; without either the default board
 * (AIHUB_BOARD, the story of this branch, the last board a job was added to).
 */
export function boardFor(ctx: Ctx, o: { id?: string; board?: string }): Board {
  const ref = o.id || o.board ? o : defaultBoardRef(ctx);
  if (ref && "dir" in ref) return ref;
  if (!ref) throw new AihubError("no board yet: the orchestrator adds the jobs first (aihub jobs add --id <story> --task \"...\"); a subagent reports this to its orchestrator and never asks the user for a board or job id");
  const name = (ref.id ?? ref.board) as string;
  const story = /^(?:AB#)?(\d+)$/i.exec(name.trim());
  if (story && !ref.board) {
    const id = Number(story[1]);
    const dir = storySetFolder(ctx, id) ?? join(configHome(ctx.env), "stories");
    return { dir: join(dir, `.aihub-jobs-${id}`), label: `story ${id}` };
  }
  return { dir: join(configHome(ctx.env), "jobs", safe(name)), label: name };
}

const jobFile = (b: Board, id: string) => join(b.dir, `${safe(id)}.json`);
const detailsFile = (b: Board, id: string) => join(b.dir, `${safe(id)}.details.md`);

/** Copies the notes of a job beside its file (at most DETAILS_MAX) and returns where they are. */
function keepDetails(b: Board, id: string, from: string | undefined, inline?: string): string {
  let text: string;
  if (inline !== undefined) text = inline.replace(/\\n/g, "\n");
  else {
    try {
      text = readFileSync(from as string, "utf8");
    } catch (e) {
      throw new AihubError(`--details-file ${from}: ${(e as Error).message}; or give the notes as text with --details "<notes>" (no file needed)`);
    }
  }
  if (text.length > DETAILS_MAX) text = `${text.slice(0, DETAILS_MAX)}\n\n(cut at ${DETAILS_MAX / 1024} KB${from ? `; the rest is in ${from}` : ""})\n`;
  const to = detailsFile(b, id);
  mkdirSync(dirname(to), { recursive: true });
  writeFileSync(to, text, "utf8");
  return to;
}
/** The lock of one job's file and of one key; names that readJobs (only *.json) and the bar never read as a job. */
const jobLock = (b: Board, id: string) => `${jobFile(b, id)}.lock`;
const keyLock = (b: Board, key: string) => join(b.dir, `_key-${safe(key)}.lock`);

function writeAtomic(file: string, data: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  writeFileSync(tmp, JSON.stringify(data) + "\n", "utf8");
  renameInPlace(tmp, file);
}

export function readJob(b: Board, id: string): Job | undefined {
  try {
    return JSON.parse(readFileSync(jobFile(b, id), "utf8")) as Job;
  } catch {
    return undefined;
  }
}

export function readJobs(b: Board): Job[] {
  if (!existsSync(b.dir)) return [];
  const out: Job[] = [];
  for (const f of readdirSync(b.dir)) {
    if (!f.endsWith(".json") || f.startsWith("_")) continue;
    try {
      out.push(JSON.parse(readFileSync(join(b.dir, f), "utf8")) as Job);
    } catch {
      /* a file being renamed into place */
    }
  }
  return out.sort((a, b2) => num(a.id) - num(b2.id) || a.id.localeCompare(b2.id));
}

const num = (id: string) => Number(/(\d+)$/.exec(id)?.[1] ?? 0);

let lastBeat = 0;
/**
 * While a long command waits (fabric run --wait, a Livy statement, aihub wait), it keeps the job of the subagent that started it
 * fresh on the board: at most once a minute it writes the progress line to the job in AIHUB_JOB on AIHUB_BOARD. Nothing without those
 * two, and never an error: the board is a convenience for the orchestrator.
 */
export function heartbeat(ctx: Ctx, progress: string, now = Date.now()): void {
  const job = ctx.env.AIHUB_JOB;
  if (!job || !ctx.env.AIHUB_BOARD || now - lastBeat < 60_000) return;
  lastBeat = now;
  try {
    setState(boardFor(ctx, {}), job, undefined, { last: progress }, now);
  } catch {
    /* no board, no job: nothing to keep fresh */
  }
}
/** Tests: the next heartbeat writes at once. */
export const resetHeartbeat = () => (lastBeat = 0);

/** A new id T<n> that no other writer can take at the same time: the file is created exclusively. */
function claimId(b: Board, wanted: string | undefined, job: Omit<Job, "id">): string {
  mkdirSync(b.dir, { recursive: true });
  const tryId = (id: string): boolean => {
    try {
      const fd = openSync(jobFile(b, id), "wx");
      writeSync(fd, JSON.stringify({ ...job, id, rev: 1 }) + "\n");
      closeSync(fd);
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw e;
    }
  };
  if (wanted) {
    if (!tryId(wanted)) throw new AihubError(`job ${wanted} is already on the board ${b.label}`);
    return wanted;
  }
  let n = Math.max(0, ...readJobs(b).map((j) => num(j.id))) + 1;
  while (!tryId(`T${n}`)) n++;
  return `T${n}`;
}

export interface Machine {
  cores: number;
  freeBytes: number;
}

export const thisMachine = (): Machine => ({ cores: Math.max(1, cpus().length), freeBytes: freemem() });

interface Throttle {
  until: number;
  reason: string;
}
const throttleFile = (b: Board) => join(b.dir, "_throttle.json");

function readThrottle(b: Board, now: number): Throttle | undefined {
  try {
    const t = JSON.parse(readFileSync(throttleFile(b), "utf8")) as Throttle;
    return t.until > now ? t : undefined;
  } catch {
    return undefined;
  }
}

/** A model limit in a reason or result: 429, rate limit, quota. */
export const isModelLimit = (text: string | undefined): boolean => /\b429\b|rate.?limit|quota|too many requests/i.test(text ?? "");

const weight = (j: Job) => (LIGHT_AGENTS.includes(j.agent ?? "") ? 0.5 : 1);

/**
 * Why a job may not start now, or undefined when it may. The order: its own predecessors, its key, then the brakes of
 * the machine (memory, cores) and of the model (a 429 halves the room for 10 minutes).
 */
export function whyNot(job: Job, all: Job[], m: Machine, throttle: Throttle | undefined, now: number): string | undefined {
  const open = (job.after ?? []).filter((a) => all.find((x) => x.id === a)?.state !== "done");
  if (open.length) return `after ${open.join(", ")}`;
  const running = all.filter((x) => x.id !== job.id && x.state === "running" && !isStale(x, now));
  // two reading jobs (diagnose, research, review, PR text) share a key safely: only a writer holds it
  const reads = (j: Job) => LIGHT_AGENTS.includes(j.agent ?? "");
  if (job.key) {
    const holder = running.find((x) => x.key === job.key && !(reads(x) && reads(job)));
    if (holder) return `${job.key} is busy with ${holder.id}`;
  }
  if (m.freeBytes < MIN_FREE_BYTES) return `low memory: ${(m.freeBytes / 1024 ** 3).toFixed(1)} GB free`;
  const room = throttle ? Math.max(1, Math.floor(m.cores / 2)) : m.cores;
  const load = running.reduce((s, x) => s + weight(x), 0);
  if (load + weight(job) > room) {
    return throttle ? `model limit (${throttle.reason}) until ${new Date(throttle.until).toISOString().slice(11, 16)}: ${load} of ${room} slots busy` : `${load} of ${m.cores} cores busy`;
  }
  return undefined;
}

export const isStale = (j: Job, now: number): boolean => j.state === "running" && now - Date.parse(j.updatedAt) > staleMsFor(j);

export interface AddOpts {
  task: string;
  folder?: string;
  job?: string;
  agent?: string;
  key?: string;
  after?: string[];
  todo?: string;
  session?: string;
  start?: boolean;
  /** the criteria word for word (`--criteria` or `--criteria-file`) */
  criteria?: string;
}

export interface Change {
  job: Job;
  started?: boolean;
  /** the reason a start did not happen */
  held?: string;
}

const iso = (now: number) => new Date(now).toISOString();

/** A title of at most TASK_MAX characters: cut at a word where it can, with "…". */
export function shortTitle(task: string): string {
  if (task.length <= TASK_MAX) return task;
  const cut = task.slice(0, TASK_MAX - 1);
  const word = cut.lastIndexOf(" ");
  return `${(word >= TASK_MAX / 2 ? cut.slice(0, word) : cut).replace(/[\s,;:.-]+$/, "")}…`;
}

export function addJob(b: Board, o: AddOpts, now: number, m: Machine = thisMachine()): Change {
  const given = (o.task ?? "").replace(/\s+/g, " ").trim();
  if (!given) throw new AihubError('what is the job? --task "<short title>", e.g. "test-project: orders module"');
  // a longer title is cut, not refused (a refusal cost two extra calls): the details belong in the prompt or --todo anyway
  const task = shortTitle(given);
  const same = readJobs(b).find((j) => j.state !== "done" && j.task.toLowerCase() === task.toLowerCase());
  if (same) throw new AihubError(`--task "${task}" is already the title of ${same.id}; start each title with what is different (the repository or the part)`);
  // the folder is checked here, once: a subagent then gets it from `jobs start` and never types a long path (a garbled one hung)
  const folder = o.folder ? resolve(o.folder) : undefined;
  if (folder && !existsSync(folder)) throw new AihubError(`--folder ${o.folder} does not exist; give the repository folder of the set (aihub status lists them)`);
  const criteria = o.criteria?.trim() || undefined;
  if (criteria && criteria.length > CRITERIA_MAX) throw new AihubError(`--criteria has ${criteria.length} characters, at most ${CRITERIA_MAX}: give only this part's criteria, word for word, or point to the contract (--criteria-file contract-<id>.md with only this part's section)`);
  const base: Omit<Job, "id"> = { schema: 1, task, agent: o.agent, key: o.key, ...(folder ? { folder } : {}), after: o.after?.length ? o.after : undefined, todo: o.todo, ...(criteria ? { criteria } : {}), session: o.session, state: "queued", createdAt: iso(now), updatedAt: iso(now), attempts: 0, staleAfterMs: staleMsFor({ key: o.key, agent: o.agent }) };
  const id = claimId(b, o.job, base);
  const job: Job = { ...base, id, rev: 1 };
  // a subagent's job is started by that subagent (aihub jobs start); started here, the board would say running while nobody works on it
  if (o.start && o.agent && o.agent !== "aihub") {
    // after another job: its subagent starts only when that one is done (started now, it stops on "stays queued")
    const open = (job.after ?? []).filter((a) => readJobs(b).find((x) => x.id === a)?.state !== "done");
    if (open.length) return { job, started: false, held: `added, not started: it comes after ${open.join(", ")}; start its subagent only when ${open.length > 1 ? "those are" : "that one is"} done, not now` };
    return { job, started: false, held: `added, not started: ${o.agent} starts it itself with aihub jobs start; start the subagent now` };
  }
  return o.start ? setState(b, id, "running", {}, now, m) : { job };
}

export interface UpdateOpts {
  last?: string;
  reason?: string;
  todo?: string;
  link?: string;
  agent?: string;
  session?: string;
  question?: JobQuestion;
  /** a file with the subagent's notes: copied beside the job file (the subagent's own copy may be temporary) */
  detailsFile?: string;
  /** at done: the subagent's word per criterion */
  checked?: string;
  /** the notes as text (`--details`): aihub writes them beside the job, so a subagent never writes a file outside the project (that asked a permission nobody answered) */
  details?: string;
  /** the rev the writer read; when the job has a newer one, nothing is written and the writer is told what changed */
  rev?: number;
  /** the job of the writer (AIHUB_JOB of a subagent): it may change only that job; absent = the orchestrator or the user */
  by?: string;
}

/** A subagent writes only its own job: a fact with what it can do instead, never a bare stop. */
function ownerCheck(b: Board, id: string, old: Job, by: string | undefined): void {
  if (!by || by === id) return;
  throw new AihubError(
    `${id} is not your job: you run as ${by} (AIHUB_JOB=${by}) and ${id} belongs to ${old.agent ?? "the orchestrator"}; nothing was changed. ` +
      `You can read the whole board (aihub jobs list) and write your own job (aihub jobs update --job ${by} --last "..."); ` +
      `a change to ${id} is for the orchestrator: put it in your report or in --last of ${by}.`,
  );
}

/**
 * The state of a job, with the brakes: `running` only when whyNot allows it, else the job stays queued with the reason.
 * A failed job with a model limit in its reason or result throttles the board for 10 minutes.
 */
export function setState(b: Board, id: string, state: JobState | undefined, o: UpdateOpts, now: number, m: Machine = thisMachine()): Change {
  if (!readJob(b, id)) throw new AihubError(`no job ${id} on the board ${b.label} (aihub jobs list shows them; a subagent reports this to its orchestrator, never to the user)`);
  // read, change and write as one step: a heartbeat, an answer and the subagent itself never overwrite each other
  return withFileLock(jobLock(b, id), `job ${id} on the board ${b.label}`, () => {
    const old = readJob(b, id);
    if (!old) throw new AihubError(`no job ${id} on the board ${b.label} (aihub jobs list shows them; a subagent reports this to its orchestrator, never to the user)`);
    ownerCheck(b, id, old, o.by);
    const rev = old.rev ?? 0;
    if (o.rev !== undefined && o.rev !== rev) {
      throw new AihubError(`${id} changed since you read it (you read rev ${o.rev}, it is rev ${rev} now: ${old.state}${old.last ? `, "${old.last}"` : ""}); nothing was changed: read it again (aihub jobs list --json) and send your change with --rev ${rev}`);
    }
    const starting = state === "running" && old.state !== "running";
    // two starts on the same key at the same moment: the second waits for the first and then sees it running
    if (starting && old.key) return withFileLock(keyLock(b, old.key), `the key ${old.key} on the board ${b.label}`, () => applyChange(b, id, old, state, o, now, m));
    return applyChange(b, id, old, state, o, now, m);
  });
}

function applyChange(b: Board, id: string, old: Job, state: JobState | undefined, o: UpdateOpts, now: number, m: Machine): Change {
  const next: Job = { ...old, rev: (old.rev ?? 0) + 1, updatedAt: iso(now) };
  if (o.last !== undefined) next.last = o.last;
  if (o.todo !== undefined) next.todo = o.todo || undefined;
  if (o.link !== undefined) next.link = o.link;
  if (o.agent !== undefined) next.agent = o.agent;
  next.staleAfterMs = staleMsFor(next);
  if (o.session !== undefined) next.session = o.session || undefined;
  if (o.question !== undefined) next.question = o.question;
  if (o.reason !== undefined) next.reason = o.reason || undefined;
  if (o.checked !== undefined) next.checked = o.checked.replace(/\s+/g, " ").trim().slice(0, 1000) || undefined;
  if (o.details !== undefined) next.details = keepDetails(b, id, undefined, o.details);
  else if (o.detailsFile !== undefined) next.details = keepDetails(b, id, o.detailsFile);
  let change: Change = { job: next };
  if (state === "running" && old.state !== "running") {
    const why = whyNot(next, readJobs(b), m, readThrottle(b, now), now);
    if (why) {
      next.state = "queued";
      next.reason = why;
      change = { job: next, started: false, held: why };
    } else {
      next.state = "running";
      next.reason = undefined;
      next.startedAt = iso(now);
      next.attempts = (old.attempts ?? 0) + 1;
      change = { job: next, started: true };
    }
  } else if (state) {
    next.state = state;
    if (state === "done") next.reason = undefined;
  }
  // a question belongs to a waiting job only
  if (next.state !== "waiting") delete next.question;
  if (state === "failed" && (isModelLimit(o.reason) || isModelLimit(o.last))) {
    writeAtomic(throttleFile(b), { until: now + THROTTLE_MS, reason: "429" });
  }
  writeAtomic(jobFile(b, id), next);
  return change;
}

/** Removes the jobs of a board that are done (the board starts clean for a new goal); failed and open jobs stay. */
export function clearDone(b: Board, by?: string): number {
  if (by) throw new AihubError(`clearing the board is for the orchestrator: you run as ${by} (AIHUB_JOB=${by}); nothing was removed. Your own job: aihub jobs done --job ${by} --result "..."`);
  let n = 0;
  for (const j of readJobs(b)) {
    if (j.state !== "done") continue;
    // under the job's lock: a job that was started again a moment ago is not removed
    n += withFileLock(jobLock(b, j.id), `job ${j.id} on the board ${b.label}`, () => {
      if (readJob(b, j.id)?.state !== "done") return 0;
      try {
        unlinkSync(jobFile(b, j.id));
        if (j.details && existsSync(j.details)) unlinkSync(j.details);
        return 1;
      } catch {
        return 0; /* gone already */
      }
    });
  }
  return n;
}

// ---- the board as text ---------------------------------------------------------------------------------------------

export const BOARD_ROWS = 12;
const ORDER: Record<string, number> = { waiting: 0, failed: 1, running: 2, stale: 2, queued: 3, done: 4 };

export interface BoardView {
  board: string;
  counts: Record<string, number>;
  /** shown: the state, or "stale"; staleAfterMs: this job's limit (per kind of job), so a UI reads it instead of guessing 15 min */
  jobs: (Job & { shown: string; seconds?: number; staleAfterMs: number })[];
  /** the measurement of the board: first start to last end, how many ran at the same time at most, the busy seconds summed */
  timing: { wallSeconds?: number; mostAtOnce: number; busySeconds: number };
}

/** How long a job ran: from its start to its end (done/failed) or to now while it runs; undefined before it started. */
export function secondsOf(j: Job, now: number): number | undefined {
  if (!j.startedAt) return undefined;
  const end = j.state === "running" || j.state === "waiting" ? now : Date.parse(j.updatedAt);
  return Math.max(0, Math.round((end - Date.parse(j.startedAt)) / 1000));
}

export function view(b: Board, now: number): BoardView {
  const jobs = readJobs(b).map((j) => ({ ...j, shown: isStale(j, now) ? "stale" : j.state, seconds: secondsOf(j, now), staleAfterMs: staleMsFor(j) }));
  const counts: Record<string, number> = {};
  for (const j of jobs) counts[j.shown] = (counts[j.shown] ?? 0) + 1;
  const spans = jobs.filter((j) => j.startedAt && j.seconds !== undefined).map((j) => [Date.parse(j.startedAt!), Date.parse(j.startedAt!) + j.seconds! * 1000] as const);
  const mostAtOnce = spans.reduce((m, [s]) => Math.max(m, spans.filter(([a, e]) => a <= s && s <= e).length), 0);
  const wallSeconds = spans.length ? Math.round((Math.max(...spans.map((x) => x[1])) - Math.min(...spans.map((x) => x[0]))) / 1000) : undefined;
  return { board: b.label, counts, jobs, timing: { wallSeconds, mostAtOnce, busySeconds: jobs.reduce((s, j) => s + (j.seconds ?? 0), 0) } };
}

const cut = (s: string | undefined, n: number) => {
  const t = (s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/**
 * One line of totals and at most 12 rows: what needs the user first, then failed, running, queued, the newest done.
 * Every row: state, job, owner, task, the last line (or the reason it waits). No header row, no borders: few tokens.
 */
export function boardText(v: BoardView): string {
  if (!v.jobs.length) return `board ${v.board}: no jobs yet (aihub jobs add --task "...")`;
  const c = v.counts;
  const total = v.jobs.length;
  const parts = ["running", "stale", "waiting", "queued", "failed"].filter((k) => c[k]).map((k) => `${c[k]} ${k}`);
  const t = v.timing;
  const timing = t?.wallSeconds !== undefined ? ` (${t.wallSeconds}s, at most ${t.mostAtOnce} at once)` : "";
  const head = `board ${v.board}: ${c.done ?? 0} of ${total} done${parts.length ? `, ${parts.join(", ")}` : ""}${timing}`;
  const sorted = [...v.jobs].sort((a, b) => ORDER[a.shown] - ORDER[b.shown] || (a.shown === "done" ? Date.parse(b.updatedAt) - Date.parse(a.updatedAt) : num(a.id) - num(b.id)));
  const rows = sorted.slice(0, BOARD_ROWS);
  const w = { s: Math.max(...rows.map((r) => r.shown.length)), id: Math.max(...rows.map((r) => r.id.length)), a: Math.max(...rows.map((r) => (r.agent ?? "-").length)) };
  const lines = rows.map((r) => {
    const tail = r.shown === "queued" || r.shown === "waiting" ? r.reason ?? r.last : r.last ?? r.reason;
    return `${r.shown.padEnd(w.s)}  ${r.id.padEnd(w.id)}  ${(r.agent ?? "-").padEnd(w.a)}  ${cut(r.task, 40)}${tail ? `  ${cut(tail, 70)}` : ""}${r.shown === "waiting" ? "  <- you" : ""}`;
  });
  const hidden = total - rows.length;
  const todo = v.jobs.filter((j) => j.todo && j.state !== "done").map((j) => `${j.id} ${cut(j.todo, 50)}`);
  // a stale job has nobody working on it any more: say what to do, never leave it standing
  const staleJobs = v.jobs.filter((j) => j.shown === "stale");
  const stale = staleJobs.map((j) => `${j.id} (${staleMsFor(j) / 60_000} min)`);
  const staleLine = stale.length ? [`stale ${stale.join(", ")}: no update for that long; start each again (aihub-retry) or aihub jobs done --job <job> --failed --reason "...", then go on`] : [];
  return [head, ...lines, ...(hidden > 0 ? [`(+${hidden} more done)`] : []), ...staleLine, ...(todo.length ? [`still to do: ${todo.join("; ")}`] : [])].join("\n");
}

export const CRITERIA_MAX = 8000;

/** What `jobs start` and `jobs done` say about a job's criteria: printed word for word, never summarised. */
export function criteriaLines(j: Job, at: "start" | "done"): string[] {
  if (!j.criteria) return [];
  if (at === "start") return ["criteria (word for word; meet every one, numbers and names exactly; at done say per criterion: --checked \"1 met; 2 not met: <why>\"):", ...j.criteria.split(/\r?\n/).map((l) => `  ${l}`)];
  return j.checked ? [] : [`note: ${j.id} has criteria and no --checked: say per criterion whether it is met (aihub jobs update --job ${j.id} --checked "1 met; 2 met"), the orchestrator compares them`];
}

const CARD_ROWS = 6;
const SYMBOL: Record<string, string> = { done: "✓", running: "⟳", queued: "…", waiting: "?", failed: "✗", stale: "!" };
const mins = (s: number | undefined) => (s === undefined ? "" : s < 60 ? `${s}s` : `${Math.round(s / 60)} min`);

/**
 * The status card of a board for the user, at most 8 lines, in the team language: one head with the counts and the minutes
 * since the first start, one line per job (what needs the user first, then failed, stale, running, queued, the newest done)
 * with its repository, title, last line and time, and what comes next. The orchestrator shows it as it is, unasked: when it
 * starts subagents, when a job is done, fails or waits, and at the end of every turn while jobs run.
 */
export function cardText(v: BoardView, lang: string | undefined, now: number): string {
  const nl = lang === "nl";
  if (!v.jobs.length) return nl ? `Bord ${v.board}: nog geen taken` : `Board ${v.board}: no jobs yet`;
  const c = (k: string) => v.counts[k] ?? 0;
  const total = v.jobs.length;
  const starts = v.jobs.filter((j) => j.startedAt).map((j) => Date.parse(j.startedAt!));
  const open = v.jobs.some((j) => j.shown !== "done" && j.shown !== "failed");
  const end = open ? now : Math.max(...v.jobs.map((j) => Date.parse(j.updatedAt)));
  const elapsed = starts.length ? Math.max(0, Math.round((end - Math.min(...starts)) / 1000)) : undefined;
  const parts = nl
    ? [`${c("done")}/${total} klaar`, c("running") && `${c("running")} bezig`, c("waiting") && `${c("waiting")} wacht op jou`, c("queued") && `${c("queued")} in de rij`, c("failed") && `${c("failed")} mislukt`, c("stale") && `${c("stale")} zonder teken van leven`]
    : [`${c("done")}/${total} done`, c("running") && `${c("running")} running`, c("waiting") && `${c("waiting")} waiting for you`, c("queued") && `${c("queued")} queued`, c("failed") && `${c("failed")} failed`, c("stale") && `${c("stale")} without a sign of life`];
  const head = `${nl ? "Bord" : "Board"} ${v.board}: ${parts.filter(Boolean).join(" · ")}${elapsed !== undefined ? ` · ${mins(elapsed)}` : ""}`;
  const rank: Record<string, number> = { waiting: 0, failed: 1, stale: 2, running: 3, queued: 4, done: 5 };
  const sorted = [...v.jobs].sort((a, b) => (rank[a.shown] ?? 9) - (rank[b.shown] ?? 9) || (a.shown === "done" ? Date.parse(b.updatedAt) - Date.parse(a.updatedAt) : num(a.id) - num(b.id)));
  const rows = sorted.slice(0, CARD_ROWS).map((j) => {
    const repo = j.key?.startsWith("repo:") ? `${j.key.slice(5)}: ` : "";
    const unchecked = j.shown === "done" && j.criteria && !j.checked ? (nl ? " · criteria niet nagelopen" : " · criteria not checked") : "";
    const tail = (j.shown === "waiting" ? (j.question?.text ?? j.reason) : j.shown === "queued" ? (j.reason ?? j.last) : (j.last ?? j.reason)) ?? "";
    const time = j.seconds !== undefined ? ` (${mins(j.seconds)})` : "";
    return `${SYMBOL[j.shown] ?? "-"} ${j.id} ${repo}${cut(j.task, 40)}${tail ? ` — ${cut(tail, 60)}` : ""}${unchecked}${time}`;
  });
  const hidden = total - rows.length;
  const waiting = v.jobs.filter((j) => j.shown === "waiting");
  const failed = v.jobs.filter((j) => j.shown === "failed");
  const stale = v.jobs.filter((j) => j.shown === "stale");
  const running = v.jobs.filter((j) => j.shown === "running");
  const queued = v.jobs.filter((j) => j.shown === "queued");
  const ids = (l: typeof v.jobs) => l.map((j) => j.id).join(", ");
  const next = waiting.length
    ? nl ? `${ids(waiting)} wacht op jouw antwoord` : `${ids(waiting)} waits for your answer`
    : failed.length || stale.length
      ? nl ? `${ids([...failed, ...stale])} opnieuw (aihub-retry) of als open punt melden` : `${ids([...failed, ...stale])} again (aihub-retry) or report as an open point`
      : running.length
        ? nl ? `wachten op ${ids(running)}${queued.length ? `, daarna ${ids(queued)}` : ""}` : `waiting for ${ids(running)}${queued.length ? `, then ${ids(queued)}` : ""}`
        : queued.length
          ? nl ? `${ids(queued)} starten` : `start ${ids(queued)}`
          : nl ? "alles klaar: de resultaten samenvoegen" : "all done: put the results together";
  return [head, ...rows, `${hidden > 0 ? `(+${hidden}) ` : ""}${nl ? "Volgende" : "Next"}: ${next}`].join("\n");
}
