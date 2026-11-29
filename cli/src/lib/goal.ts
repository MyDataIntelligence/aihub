import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Ctx } from "./context.js";
import { AihubError } from "./errors.js";
import { readState, setFolderOf, stateFile, withStateLock, writeState, type RunState } from "./e2e/state.js";
import { gitCommonDir } from "./storyWorktrees.js";

/**
 * The goal of a story run: the user sets it (or Run End to End does) and the agent goes on until it is reached. While it is
 * active aihub runs on autopilot: a question that has a reversible default (draft PR, reuse a worktree, the default branch as
 * base) is answered with that default and a `chose:` line; only real blockers (sign-in, a real conflict, an irreversible step,
 * a missing team setting) still ask.
 */
export interface Goal {
  text: string;
  state: "active" | "paused" | "done";
  setAt: string;
  by?: "user" | "run";
}

const EMPTY = (id: number): RunState => ({ schema: 1, id, running: false, step: 0, total: 0, label: "", steps: [], updatedAt: "" });
const RUN_FILE = /^\.aihub-run-(\d+)\.json$/;

/** The story whose goal is meant: --id, else the one run file with a goal in the set folder here. */
export function goalStory(ctx: Ctx, id?: number): number {
  if (id) return id;
  const set = setFolderOf(ctx.cwd);
  const ids = set ? readdirSync(set).map((f) => RUN_FILE.exec(f)?.[1]).filter(Boolean).map(Number) : [];
  const withGoal = ids.filter((n) => !!readGoalFile(join(set!, `.aihub-run-${n}.json`)));
  if (withGoal.length === 1) return withGoal[0];
  if (ids.length === 1) return ids[0];
  throw new AihubError("which story? pass --id <story id>");
}

function readGoalFile(file: string): Goal | undefined {
  try {
    return (JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as RunState & { goal?: Goal }).goal;
  } catch {
    return undefined;
  }
}

export function readGoal(ctx: Ctx, id: number): Goal | undefined {
  return readGoalFile(stateFile(ctx, id, "run"));
}

export function writeGoal(ctx: Ctx, id: number, change: (g: Goal | undefined) => Goal | undefined): Goal | undefined {
  const file = stateFile(ctx, id, "run");
  return withStateLock(file, () => {
    const cur = readState<RunState & { goal?: Goal; autopilot?: boolean }>(file, EMPTY(id));
    const next = change(cur.goal);
    if (next) cur.goal = next;
    else delete cur.goal;
    cur.autopilot = next?.state === "active";
    if (!cur.autopilot) delete cur.autopilot;
    cur.updatedAt = new Date((ctx.now ?? Date.now)()).toISOString();
    writeState(file, cur);
    return next;
  });
}

/** Autopilot: AIHUB_AUTOPILOT=1 (0 switches it off), else an active goal in a run file of the set folder here. */
export function autopilotOn(ctx: Ctx): boolean {
  const v = ctx.env.AIHUB_AUTOPILOT;
  if (v !== undefined && v !== "") return v !== "0";
  // the run files: in the set folder, else (a plain clone or worktree) in the repository's .git/aihub
  const set = setFolderOf(ctx.cwd);
  const common = set ? undefined : gitCommonDir(ctx.cwd);
  const dir = set ?? (common ? join(common, "aihub") : undefined);
  const name = set ? RUN_FILE : /^run-(\d+)\.json$/;
  if (!dir || !existsSync(dir)) return false;
  try {
    return readdirSync(dir).some((f) => name.test(f) && readGoalFile(join(dir, f))?.state === "active");
  } catch {
    return false;
  }
}

/** Open on the job board (`aihub jobs`): queued, running, stale, waiting (the user), and failed until it is started again. */
const OPEN_JOB = new Set(["queued", "running", "stale", "waiting", "failed"]);

/** Open tasks on the story's job board (`.aihub-jobs-<id>/`, one JSON file per task with a `state`); 0 without a board. */
export function openJobs(ctx: Ctx, id: number): number {
  const dir = join(dirname(stateFile(ctx, id, "run")), `.aihub-jobs-${id}`);
  if (!existsSync(dir)) return 0;
  let n = 0;
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".json"))) {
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
    for (const pr of await getWorkItemPrIds(s.c, id)) {
      const p = await s.c.get<{ status?: string }>(`git/pullrequests/${pr}`).catch(() => undefined);
      if (p?.status === "active" || p?.status === "completed") return `PR !${pr} ${p.status === "active" ? "open" : "completed"} and ${st.proven}/${st.total} criteria proven`;
    }
  } catch {
    return undefined;
  }
  return undefined;
}
