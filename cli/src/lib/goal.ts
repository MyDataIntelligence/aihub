import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { configHome } from "./configHome.js";
import type { Ctx } from "./context.js";
import { AihubError } from "./errors.js";
import { readState, setFolderOf, stateFile, writeState, type RunState } from "./e2e/state.js";
import { currentBranch, repoRoot, workItemFromBranch } from "./git.js";
import { gitCommonDir } from "./storyWorktrees.js";
import { boardFor } from "./jobs.js";
import { readSetFile } from "./setFile.js";
import { folderKey } from "./folderKey.js";

/**
 * The goal of a run: the user sets it (or Run End to End does) and the agent goes on until it is reached. A goal belongs to a
 * story (its id) or to a free task without a story (`task-<slug>`, the same id as a free task's set). While it is active aihub
 * runs on autopilot: a question that has a reversible default (draft PR, reuse a worktree, the default branch as base) is
 * answered with that default and a `chose:` line; only real blockers (sign-in, a real conflict, an irreversible step, a missing
 * team setting) still ask.
 */
export interface GoalCriterion {
  text: string;
  result?: "pass" | "fail";
  evidence?: string;
  reason?: string;
}
export interface Goal {
  text: string;
  state: "active" | "paused" | "done";
  setAt: string;
  by?: "user" | "run";
  /** a free task's own criteria (a story's criteria live in the story) */
  criteria?: GoalCriterion[];
  /** paused by `aihub handoff --new-chat`: `aihub resume` in the new chat switches it on again */
  pausedForNewChat?: boolean;
}

/** A story id (a number) or a free task's id (`task-<slug>`). */
export type GoalId = number | string;

const RUN_FILE = /^\.aihub-run-(\d+|task-[a-z0-9-]+)\.json$/;
const GIT_RUN_FILE = /^run-(\d+|task-[a-z0-9-]+)\.json$/;
const idFrom = (s: string): GoalId => (/^\d+$/.test(s) ? Number(s) : s);
export const isTaskId = (id: GoalId): id is string => typeof id === "string";

/** `--id 123`, `--id AB#123` or `--id task-<slug>`. */
export function parseGoalId(v: string | undefined): GoalId | undefined {
  if (v === undefined || v === "") return undefined;
  const t = v.trim().replace(/^AB#/i, "");
  if (/^\d+$/.test(t) && Number(t) > 0) return Number(t);
  if (/^task-[a-z0-9-]+$/.test(t)) return t;
  throw new AihubError(`--id is a story number or a task id (task-<slug>), not "${v}"`);
}

/** The run file of a goal: a story's run state, or a free task's next to it (the set folder, else the repository's .git/aihub). */
export function goalFile(ctx: Ctx, id: GoalId): string {
  if (!isTaskId(id)) return stateFile(ctx, id, "run");
  const set = setFolderOf(ctx.cwd);
  if (set) return join(set, `.aihub-run-${id}.json`);
  const common = gitCommonDir(ctx.cwd);
  if (common) return join(common, "aihub", `run-${id}.json`);
  return join(configHome(ctx.env), "stories", `run-${id}.json`);
}

/** The run files with a goal here: the set folder's, else the repository's .git/aihub. */
function goalFilesHere(ctx: Ctx): { id: GoalId; file: string }[] {
  const set = setFolderOf(ctx.cwd);
  const common = set ? undefined : gitCommonDir(ctx.cwd);
  const dir = set ?? (common ? join(common, "aihub") : undefined);
  if (!dir || !existsSync(dir)) return [];
  const re = set ? RUN_FILE : GIT_RUN_FILE;
  try {
    return readdirSync(dir)
      .map((f) => ({ m: re.exec(f), f }))
      .filter((x) => x.m)
      .map((x) => ({ id: idFrom(x.m![1]), file: join(dir, x.f) }));
  } catch {
    return [];
  }
}

/**
 * The goal meant: --id; else the one active goal here (a story's or a free task's); else the only goal here; else the free task
 * of this set. `text` (goal set without --id): a new free task's id from the goal's text.
 */
export function goalStory(ctx: Ctx, id?: GoalId, text?: string): GoalId {
  if (id !== undefined) return id;
  const here = goalFilesHere(ctx).map((x) => ({ ...x, goal: readGoalFile(x.file) })).filter((x) => x.goal);
  const active = here.filter((x) => x.goal!.state === "active");
  if (active.length === 1) return active[0].id;
  if (here.length === 1) return here[0].id;
  const task = setTaskId(ctx);
  if (task) return task;
  const story = storyOfBranch(ctx);
  if (story) return story;
  if (text) return taskIdOf(text);
  if (active.length > 1 || here.length > 1) throw new AihubError(`several goals here (${here.map((x) => x.id).join(", ")}): pass --id`);
  throw new AihubError("no goal here: set one with aihub goal set --text \"<what is done when it is reached>\" (or --id <story>)");
}

/** The story of the current branch (`feature/123-x`), if any. */
function storyOfBranch(ctx: Ctx): number | undefined {
  try {
    return workItemFromBranch(currentBranch(ctx.cwd));
  } catch {
    return undefined; // not in a repository, or detached
  }
}

/** The free task of the set this runs in (its set file), if it is one. */
function setTaskId(ctx: Ctx): string | undefined {
  const set = setFolderOf(ctx.cwd);
  return set ? readSetFile(set)?.top.task?.id : undefined;
}

/** The id of a free task from its title: `task-` and its slug (the same rule as a free task's set). */
export function taskIdOf(title: string): string {
  const slug = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return `task-${slug || "untitled"}`;
}

function readGoalFile(file: string): Goal | undefined {
  try {
    return (JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as RunState & { goal?: Goal }).goal;
  } catch {
    return undefined;
  }
}

export function readGoal(ctx: Ctx, id: GoalId): Goal | undefined {
  return readGoalFile(goalFile(ctx, id));
}

export function writeGoal(ctx: Ctx, id: GoalId, change: (g: Goal | undefined) => Goal | undefined): Goal | undefined {
  const file = goalFile(ctx, id);
  const empty = { schema: 1, id, running: false, step: 0, total: 0, label: "", steps: [], updatedAt: "" } as unknown as RunState;
  const cur = readState<RunState & { goal?: Goal; autopilot?: boolean }>(file, empty as RunState & { goal?: Goal; autopilot?: boolean });
  const next = change(cur.goal);
  if (next) cur.goal = next;
  else delete cur.goal;
  cur.autopilot = next?.state === "active";
  if (!cur.autopilot) delete cur.autopilot;
  cur.updatedAt = new Date((ctx.now ?? Date.now)()).toISOString();
  writeState(file, cur);
  return next;
}

/** Autopilot: AIHUB_AUTOPILOT=1 (0 switches it off), else an active goal here (a story's, a free task's, or the chat's own opencode /goal). */
export function autopilotOn(ctx: Ctx): boolean {
  const v = ctx.env.AIHUB_AUTOPILOT;
  if (v !== undefined && v !== "") return v !== "0";
  if (goalFilesHere(ctx).some((x) => readGoalFile(x.file)?.state === "active")) return true;
  const oc = opencodeGoal(ctx);
  return !!oc && (oc.status ?? "active") === "active";
}

/** The opencode goal (`/goal`) of the chat in this folder, as the opencode 2.0 plugin notes it in the folder's agent status. */
export type OpencodeGoal = { id?: string; text: string; setAt: string; lastFollowUpAt?: string; status?: "active" | "paused" | "reached"; reachedAt?: string; reason?: string };
export function opencodeGoal(ctx: Ctx): OpencodeGoal | undefined {
  const folders = [ctx.cwd];
  try {
    folders.unshift(repoRoot(ctx.cwd));
  } catch {
    /* not in a repository: this folder only */
  }
  for (const f of folders) {
    try {
      const s = JSON.parse(readFileSync(join(configHome(ctx.env), "sessions", `${folderKey(f)}.agent.json`), "utf8").replace(/^﻿/, "")) as { goal?: OpencodeGoal };
      if (s.goal?.setAt) return s.goal;
    } catch {
      /* no status for this folder */
    }
  }
  return undefined;
}

/** Open on the job board (`aihub jobs`): queued, running, stale, waiting (the user), and failed until it is started again. */
const OPEN_JOB = new Set(["queued", "running", "stale", "waiting", "failed"]);

/** Open tasks on the board of a story (`.aihub-jobs-<id>/` next to its run state) or of a free task (`--board <task id>`). */
export function openJobs(ctx: Ctx, id: GoalId): number {
  const dir = boardFor(ctx, isTaskId(id) ? { board: id } : { id: String(id) }).dir;
  if (!existsSync(dir)) return 0;
  let n = 0;
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".json") && !x.startsWith("_"))) {
    try {
      const s = String((JSON.parse(readFileSync(join(dir, f), "utf8").replace(/^\uFEFF/, "")) as { state?: string }).state ?? "").toLowerCase();
      if (OPEN_JOB.has(s)) n++;
    } catch {
      // a task file that cannot be read does not hold the goal open
    }
  }
  return n;
}

/**
 * A story goal reached by the work itself: a pull request linked to the story is open (or completed) and every acceptance
 * criterion is proven. Then the agent ends without a manual `aihub goal done`. Undefined when it cannot tell (no story, no
 * criteria, Azure DevOps not reachable).
 */
export async function reachedByWork(ctx: Ctx, id: number): Promise<string | undefined> {
  try {
    const { noRepoStories } = await import("./storyNoRepo.js");
    const s = await noRepoStories(ctx, {}, id);
    const { criteriaStatus } = await import("./e2e/workitem.js");
    const st = await criteriaStatus(ctx, s, id);
    if (!st.total || st.proven < st.total) return undefined;
    const { getWorkItemPrIds } = await import("./ado.js");
    // the linked pull requests side by side (one round trip, not one per PR); the first open or completed one in link order
    const { ADO_PARALLEL, pool } = await import("./pool.js");
    const ids = await getWorkItemPrIds(s.c, id);
    const prs = await pool(ids, ADO_PARALLEL, (pr) => s.c.get<{ status?: string }>(`git/pullrequests/${pr}`).catch(() => undefined));
    const i = prs.findIndex((p) => p?.status === "active" || p?.status === "completed");
    if (i >= 0) return `PR !${ids[i]} ${prs[i]!.status === "active" ? "open" : "completed"} and ${st.proven}/${st.total} criteria proven`;
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * A free task's goal, from what can be seen here: its own criteria (all passed), the branch pushed (no commit only here), a PR
 * open when the goal asks for one. What cannot be checked is a fact in the answer, never an error and never a pause.
 */
export async function taskCheck(ctx: Ctx, g: Goal): Promise<{ reached: boolean; missing: string[]; facts: string[]; pushed: boolean }> {
  const missing: string[] = [];
  const facts: string[] = [];
  const crit = g.criteria ?? [];
  const open = crit.map((c, i) => ({ c, n: i + 1 })).filter((x) => x.c.result !== "pass");
  for (const x of open) missing.push(`criterion ${x.n} ${x.c.result === "fail" ? "failed" : "not proven"}: ${x.c.text}`);
  const repos = reposHere(ctx);
  let pushed = repos.length > 0;
  const { tryGit } = await import("./gitx.js");
  for (const r of repos) {
    // one git status per repository gives the branch, how far it is ahead of its upstream and the uncommitted changes (it was
    // three or four processes per repository, on every goal check)
    const st = tryGit(r, ["status", "--porcelain=v2", "--branch"]);
    const lines = st.out.split("\n");
    const head = lines.find((l) => l.startsWith("# branch.head "))?.slice(14).trim() ?? "";
    const ab = lines.find((l) => l.startsWith("# branch.ab "));
    // the upstream, else origin/<the branch> (a branch pushed without -u)
    let ahead = ab ? { ok: true, out: String(Number(/\+(\d+)/.exec(ab)?.[1] ?? 0)) } : { ok: false, out: "" };
    if (!ahead.ok && head && head !== "(detached)") ahead = tryGit(r, ["rev-list", "--count", `origin/${head}..HEAD`]);
    if (!ahead.ok) {
      pushed = false;
      facts.push(`${r}: not pushed yet (no branch on origin)`);
    }
    else if (Number(ahead.out) > 0) missing.push(`${r}: ${ahead.out} commit(s) not pushed`);
    if (lines.some((l) => l && !l.startsWith("#"))) missing.push(`${r}: uncommitted changes`);
  }
  if (/\b(pr|pull request|pull-request)\b/i.test(g.text)) {
    try {
      const { repoClient } = await import("./context.js");
      const { findActivePr } = await import("./ado.js");
      const { currentBranch } = await import("./git.js");
      const { client, root } = repoClient(ctx);
      const pr = await findActivePr(client, currentBranch(root));
      if (!pr) missing.push("no open pull request for this branch");
    } catch (e) {
      facts.push(`could not check the pull request (${String((e as Error).message).split("\n")[0].slice(0, 80)}); going on`);
    }
  }
  if (!crit.length) facts.push("the goal has no criteria of its own: when it is done, run aihub goal done");
  return { reached: crit.length > 0 && !missing.length, missing, facts, pushed: pushed && !missing.some((m) => /not pushed/.test(m)) };
}

/** The repositories this runs in: the set's, else the clone here. */
function reposHere(ctx: Ctx): string[] {
  const set = setFolderOf(ctx.cwd);
  if (set) return (readSetFile(set)?.top.repos ?? []).map((r) => r.path).filter((p) => existsSync(p));
  return gitCommonDir(ctx.cwd) ? [ctx.cwd] : [];
}
