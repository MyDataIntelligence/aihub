import { num, parse } from "../lib/args.js";
import type { Ctx } from "../lib/context.js";
import { AihubError } from "../lib/errors.js";
import { goalStory, openJobs, reachedByWork, readGoal, writeGoal, type Goal } from "../lib/goal.js";

const USAGE = "usage: aihub goal set --id <story> --text \"<goal>\" | show | check | done | pause | resume | clear [--id <story>] [--json]";

/**
 * aihub goal set|show|check|done|pause|resume|clear: the goal of a story run, in its run state. While it is active the agent goes
 * on until `goal check` says it is reached, and aihub answers questions that have a reversible default itself (`chose:` lines).
 */
export async function run(argv: string[], ctx: Ctx): Promise<void> {
  const [sub, ...rest] = argv;
  const p = parse(rest, { id: { type: "string" }, text: { type: "string" }, json: { type: "boolean" } }, true);
  const v = p.values;
  if (!sub || !["set", "show", "check", "done", "pause", "resume", "clear"].includes(sub)) throw new AihubError(USAGE);
  const id = goalStory(ctx, num(v.id, "--id"));
  const now = new Date((ctx.now ?? Date.now)()).toISOString();
  const show = (g: Goal | undefined, extra: Record<string, unknown> = {}) =>
    v.json ? JSON.stringify({ id, goal: g ?? null, autopilot: g?.state === "active", ...extra }) : g ? `story ${id} goal (${g.state}): ${g.text}` : `story ${id} has no goal`;
  if (sub === "set") {
    const text = (v.text ?? p.positionals.join(" ")).trim();
    if (!text) throw new AihubError("aihub goal set needs the goal: --text \"<what is done when it is reached>\"");
    const g = writeGoal(ctx, id, () => ({ text, state: "active", setAt: now, by: "user" }));
    return void ctx.out(v.json ? show(g) : `${show(g)}\nautopilot on: questions with a reversible default are answered with it (a chose: line); only sign-in, a real conflict, an irreversible step or a missing team setting still ask`);
  }
  if (sub === "show") return void ctx.out(show(readGoal(ctx, id)));
  if (sub === "check") {
    let g = readGoal(ctx, id);
    const open = openJobs(ctx, id);
    // the work itself can reach it: a linked PR open and every criterion proven (then the goal is marked done)
    const by = g?.state === "active" && !open ? await reachedByWork(ctx, id) : undefined;
    if (by) g = writeGoal(ctx, id, (cur) => (cur ? { ...cur, state: "done" } : cur));
    const reached = !g || g.state === "done";
    const state = !g ? "no goal" : reached ? "reached" : g.state === "paused" ? "paused" : open ? `not reached: ${open} open task(s) on the board` : "not reached";
    return void ctx.out(v.json ? JSON.stringify({ id, reached, state: g?.state ?? null, openJobs: open, goal: g?.text ?? null, ...(by ? { by } : {}) }) : `goal ${state}${g ? `: ${g.text}` : ""}${by ? ` (${by})` : ""}`);
  }
  const g = writeGoal(ctx, id, (cur) => {
    if (sub === "clear") return undefined;
    if (!cur) throw new AihubError(`story ${id} has no goal; set one with aihub goal set --id ${id} --text "..."`);
    return { ...cur, state: sub === "done" ? "done" : sub === "pause" ? "paused" : "active" };
  });
  ctx.out(show(g));
}
