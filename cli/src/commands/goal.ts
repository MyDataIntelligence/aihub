import { readFileSync } from "node:fs";
import { parse } from "../lib/args.js";
import type { Ctx } from "../lib/context.js";
import { AihubError } from "../lib/errors.js";
import { repoRoot } from "../lib/git.js";
import { agentStatusFile } from "./session.js";
import { openTodos } from "../lib/todo.js";
import { goalStory, isTaskId, openJobs, parseGoalId, reachedByWork, readGoal, taskCheck, writeGoal, type Goal, type GoalCriterion } from "../lib/goal.js";

const USAGE =
  'usage: aihub goal suggest [--id <story>] [--json] | set --text "<goal>" [--id <story>|task-<slug>] [--criterion "<c>"]... [--criteria-file f] | show | check | done | pause | resume | clear [--id …] [--json] | criterion --n <k> --result pass|fail [--evidence e] [--reason r]';

/** Criteria from a file: its list lines ("- …", "1. …", "- [ ] …"), else its non-empty lines. */
function criteriaOf(text: string): string[] {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).map((l) => l.trim());
  const list = lines.map((l) => /^(?:[-*]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)(.+)$/.exec(l)?.[1]).filter((x): x is string => !!x);
  return (list.length ? list : lines.filter((l) => l && !l.startsWith("#"))).slice(0, 20);
}

/**
 * aihub goal set|show|check|done|pause|resume|clear|criterion: the goal of a run, in its run state. A goal belongs to a story
 * (--id <story>) or to a free task without one (no --id: `task-<slug>` from the text, or the free task of this set). While it is
 * active the agent goes on until `goal check` says it is reached; a check that cannot decide something says so and never fails.
 */
export async function run(argv: string[], ctx: Ctx): Promise<void> {
  const [sub, ...rest] = argv;
  const p = parse(
    rest,
    { id: { type: "string" }, text: { type: "string" }, criterion: { type: "string", multiple: true }, "criteria-file": { type: "string" }, n: { type: "string" }, result: { type: "string" }, evidence: { type: "string" }, reason: { type: "string" }, json: { type: "boolean" } },
    true,
  );
  const v = p.values;
  if (sub === "suggest") return void ctx.out(await suggest(ctx, v.id, !!v.json));
  if (!sub || !["set", "show", "check", "done", "pause", "resume", "clear", "criterion"].includes(sub)) throw new AihubError(USAGE);
  const text = sub === "set" ? (v.text ?? p.positionals.join(" ")).trim() : undefined;
  let id: ReturnType<typeof goalStory>;
  try {
    id = goalStory(ctx, parseGoalId(v.id), text);
  } catch (e) {
    // show/check with no aihub goal here is a fact, not an error: the chat's own goal (opencode /goal) may be the goal
    if ((sub !== "show" && sub !== "check") || !/^no goal here/.test((e as Error).message)) throw e;
    const oc = opencodeGoal(ctx);
    if (v.json) return void ctx.out(JSON.stringify({ id: null, goal: null, autopilot: false, ...(oc ? { opencodeGoal: oc } : {}) }));
    return void ctx.out(
      oc
        ? oc.status === "reached"
          ? `opencode goal reached${oc.reachedAt ? ` at ${oc.reachedAt}` : ""}: ${oc.text || "(no text)"}${oc.reason ? ` (opencode: ${oc.reason})` : ""}; nothing left to do for it (no aihub goal here)`
          : `opencode goal: ${oc.text || "(no text)"}, ${oc.status === "paused" ? "paused" : "active"} since ${oc.setAt}${oc.lastFollowUpAt ? `, last follow-up ${oc.lastFollowUpAt}` : ""} (opencode itself decides when it is reached; no aihub goal here)`
        : "no aihub goal here (no story on this branch, no goal set); a goal of the chat itself (opencode /goal) still applies: follow it",
    );
  }
  const what = isTaskId(id) ? `task ${id}` : `story ${id}`;
  const now = new Date((ctx.now ?? Date.now)()).toISOString();
  const show = (g: Goal | undefined, extra: Record<string, unknown> = {}) =>
    v.json ? JSON.stringify({ id, goal: g ?? null, autopilot: g?.state === "active", ...extra }) : g ? `${what} goal (${g.state}): ${g.text}${g.criteria?.length ? `\n${g.criteria.map((c, i) => `${i + 1}. [${c.result ?? "open"}] ${c.text}`).join("\n")}` : ""}` : `${what} has no goal`;

  if (sub === "set") {
    if (!text) throw new AihubError('aihub goal set needs the goal: --text "<what is done when it is reached>"');
    const listed = [...((v.criterion as string[] | undefined) ?? []), ...(v["criteria-file"] ? criteriaOf(readFileSync(v["criteria-file"], "utf8")) : [])];
    const criteria: GoalCriterion[] | undefined = listed.length ? listed.map((c) => ({ text: c.trim() })).filter((c) => c.text) : undefined;
    const g = writeGoal(ctx, id, (cur) => ({ text, state: "active", setAt: now, by: "user", ...(criteria ? { criteria } : cur?.criteria ? { criteria: cur.criteria } : {}) }));
    return void ctx.out(v.json ? show(g) : `${show(g)}\nautopilot on: questions with a reversible default are answered with it (a chose: line); only sign-in, a real conflict, an irreversible step or a missing team setting still ask`);
  }
  if (sub === "show") return void ctx.out(show(readGoal(ctx, id)));

  if (sub === "criterion") {
    const n = Number(v.n);
    const result = v.result as "pass" | "fail" | undefined;
    if (!Number.isInteger(n) || n < 1) throw new AihubError("aihub goal criterion needs --n <number of the criterion>");
    if (result !== "pass" && result !== "fail") throw new AihubError("--result is pass or fail");
    if (result === "pass" && !v.evidence?.trim()) throw new AihubError("a passed criterion needs --evidence (a run link, a test name, a query and its outcome)");
    const g = writeGoal(ctx, id, (cur) => {
      if (!cur?.criteria?.[n - 1]) throw new AihubError(`${what}'s goal has ${cur?.criteria?.length ?? 0} criteria; there is no criterion ${n}`);
      const criteria = cur.criteria.map((c, i) => (i === n - 1 ? { ...c, result, ...(v.evidence ? { evidence: v.evidence } : {}), ...(v.reason ? { reason: v.reason } : {}) } : c));
      return { ...cur, criteria };
    });
    return void ctx.out(show(g));
  }

  if (sub === "check") {
    let g = readGoal(ctx, id);
    const open = openJobs(ctx, id);
    // the to-do list of this chat (only when the user asked for one): an open point holds the goal open, like an open job
    const todo = openTodos(ctx);
    let by: string | undefined;
    let missing: string[] = [];
    let facts: string[] = [];
    if (g?.state === "active" && !open && !todo) {
      if (isTaskId(id)) {
        // a free task: its own criteria, pushed, a PR when the goal asks for one; what cannot be checked is a fact, not an error
        const t = await taskCheck(ctx, g);
        ({ missing, facts } = t);
        if (t.reached) by = `${g.criteria!.length}/${g.criteria!.length} criteria passed${t.pushed ? ", pushed" : ""}`;
      } else by = await reachedByWork(ctx, id);
    }
    if (by) g = writeGoal(ctx, id, (cur) => (cur ? { ...cur, state: "done" } : cur));
    const reached = !g || g.state === "done";
    const state = !g ? "no goal" : reached ? "reached" : g.state === "paused" ? "paused" : open ? `not reached: ${open} open task(s) on the board` : todo ? `not reached: ${todo} open point(s) on the to-do list (aihub todo list)` : missing.length ? `not reached: ${missing.join("; ")}` : "not reached";
    if (v.json) return void ctx.out(JSON.stringify({ id, reached, state: g?.state ?? null, openJobs: open, ...(todo ? { openTodos: todo } : {}), goal: g?.text ?? null, ...(by ? { by } : {}), ...(missing.length ? { missing } : {}), ...(facts.length ? { facts } : {}) }));
    return void ctx.out([`goal ${state}${g ? `: ${g.text}` : ""}${by ? ` (${by})` : ""}`, ...facts.map((f) => `note: ${f}`)].join("\n"));
  }

  const g = writeGoal(ctx, id, (cur) => {
    if (sub === "clear") return undefined;
    if (!cur) throw new AihubError(`${what} has no goal; set one with aihub goal set --text "..."`);
    return { ...cur, state: sub === "done" ? "done" : sub === "pause" ? "paused" : "active" };
  });
  ctx.out(show(g));
}

/**
 * `aihub goal suggest`: the goal to start an end-to-end run with (the team's done: PR to the target with the template filled,
 * the integration test green, functional tests in the PR), with the `/goal` line for the chat and the `aihub goal set` line.
 */
async function suggest(ctx: Ctx, id: string | undefined, json: boolean): Promise<string> {
  const { basename } = await import("node:path");
  const { currentBranch, git, originDefaultBranch, workItemFromBranch } = await import("../lib/git.js");
  const { defaultTargetFor, loadTeam } = await import("../lib/team.js");
  const { teamLanguage } = await import("../lib/language.js");
  const { pendingFunctionalTest } = await import("../lib/prPendingTest.js");
  const { suggestGoal, formatGoalSuggestion } = await import("../lib/goalSuggest.js");
  const root = repoRoot(ctx.cwd);
  const team = loadTeam(root);
  const branch = currentBranch(root);
  const story = id ? Number(id) || undefined : workItemFromBranch(branch);
  const target = defaultTargetFor(team, basename(root)) ?? (originDefaultBranch(root) || "staging");
  let files: string[] = [];
  const lines = (s: string) => s.split("\n").map((l) => l.trim()).filter(Boolean);
  try {
    files = lines(git(root, ["diff", "--name-only", `origin/${target}...HEAD`]));
  } catch {
    /* no origin/<target> here: the integration test without the changed files */
  }
  const nl = teamLanguage(team) !== "en";
  const g = suggestGoal({ story, branch, target, nl, integration: pendingFunctionalTest(root, team, { files, branch, storyId: story, nl }) });
  return json ? JSON.stringify({ story: story ?? null, branch, target, ...g }) : formatGoalSuggestion(g, nl);
}

/** The opencode goal (`/goal`) of the chat in this folder, as the opencode 2.0 plugin notes it in the folder's agent status. */
type OpencodeGoal = { id?: string; text: string; setAt: string; lastFollowUpAt?: string; status?: "active" | "paused" | "reached"; reachedAt?: string; reason?: string };
function opencodeGoal(ctx: Ctx): OpencodeGoal | undefined {
  const folders = [ctx.cwd];
  try {
    folders.unshift(repoRoot(ctx.cwd));
  } catch {
    /* not in a repository: this folder only */
  }
  for (const f of folders) {
    try {
      const s = JSON.parse(readFileSync(agentStatusFile(ctx.env, f), "utf8").replace(/^\uFEFF/, "")) as { goal?: OpencodeGoal };
      if (s.goal?.setAt) return s.goal;
    } catch {
      /* no status for this folder */
    }
  }
  return undefined;
}
