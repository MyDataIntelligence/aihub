import { parse } from "../lib/args.js";
import type { Ctx } from "../lib/context.js";
import { resume } from "../lib/resume.js";
import { formatStatus, getStatus, setFoldersLine } from "../lib/status.js";
import { findSet } from "../lib/setInfo.js";
import { isInside } from "../lib/gitx.js";
import { AihubError } from "../lib/errors.js";
import { otherChatsLine, otherChatsOnBranch } from "../lib/otherChats.js";
import { weeklyOn, weeklyTick } from "../lib/insightsWeekly.js";
import { idleChatsLine } from "../lib/idleChats.js";

/** aihub status [--json]: where this branch stands and the next step. --resume: the same from the local journal, without network (after a compaction or in a new chat). */
export async function run(argv: string[], ctx: Ctx): Promise<void> {
  const v = parse(argv, { json: { type: "boolean" }, resume: { type: "boolean" } }).values;
  if (v.resume) {
    const r = resume(ctx);
    ctx.out(v.json ? JSON.stringify({ branch: r.branch, story: r.story, last: r.last, done: r.done, rest: r.rest, next: r.next, dirty: r.dirty, unpushed: r.unpushed, note: r.note }) : r.text);
    return;
  }
  // the folder of a set (not a repository itself): name its repositories and their folders, the agent works in those
  const set = findSet(ctx.cwd);
  if (set && !set.repos.some((r) => isInside(ctx.cwd, r.path))) {
    const paths = Object.fromEntries(set.repos.map((r) => [r.name, r.path]));
    if (v.json) return void ctx.out(JSON.stringify({ set: { folder: set.folder, story: set.story, branch: set.branch, group: set.group, repos: set.repos } }));
    if (!set.repos.length) throw new AihubError(`the set in ${set.folder} has no repository folder left: aihub worktree repair`);
    ctx.out(`Set folder ${set.folder}: ${set.story ? `story-${set.story}` : (set.group ?? set.branch)}, ${set.repos.length} repository(ies) on ${set.branch}`);
    ctx.out(setFoldersLine(paths));
    ctx.out(`Status per repository: aihub status --all-repos (run in one of them), or cd <folder> && aihub status`);
    return;
  }
  let s: Awaited<ReturnType<typeof getStatus>>;
  try {
    s = await getStatus(ctx, { reviewTodos: true });
  } catch (e) {
    // outside a repository (the start of many chats) is a fact, not a failure: no error, no "same answer" count
    if (!/not a git repository/i.test((e as Error).message)) throw e;
    const next = "aihub repos local";
    ctx.out(v.json ? JSON.stringify({ repository: null, folder: ctx.cwd, next }) : `no repository here (${ctx.cwd}): fine for a question; for work in a repository go to its clone (${next} lists them) or name it`);
    return weeklyReportLine(v.json, ctx);
  }
  // another chat on this branch (another copy of the repository, or another chat here): one line, from the plugin's status files
  const others = otherChatsOnBranch(ctx.env, ctx.cwd, (ctx.now ?? Date.now)());
  // branches whose pull request is completed go by themselves: at most once a day per repository, only when signed in;
  // not for --json, which the editor's bar polls in the background (its process budget, and no deletes nobody reads about)
  const cleaned = s.signedIn && !v.json ? await (await import("../lib/branchCleanup.js")).autoBranchCleanup(ctx) : "";
  ctx.out(v.json ? JSON.stringify(others.length ? { ...s, otherChats: others } : s) : formatStatus(s));
  if (cleaned) ctx.out(cleaned);
  if (!v.json && others.length) ctx.out(otherChatsLine(ctx.env, ctx.cwd, (ctx.now ?? Date.now)()));
  // idle chats aihub closed: one line while it is fresh (one small file read)
  const idle = v.json ? "" : idleChatsLine(ctx.env, (ctx.now ?? Date.now)());
  if (idle) ctx.out(idle);
  // the agent's first line in the team's language (it does not read team.yaml)
  const hint = v.json ? undefined : (await import("../lib/language.js")).approachHint(ctx.cwd);
  if (hint) ctx.out(hint);
  weeklyReportLine(v.json, ctx);
}

/** The weekly report of aihub insights, only when the user turned it on: one line while a report waits to be opened. */
function weeklyReportLine(json: boolean | undefined, ctx: Ctx): void {
  const report = !json && weeklyOn(ctx.env) ? weeklyTick(ctx) : undefined;
  if (report) ctx.out(report);
}
