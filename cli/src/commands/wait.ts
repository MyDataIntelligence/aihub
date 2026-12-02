import { parse } from "../lib/args.js";
import type { Ctx } from "../lib/context.js";
import { AihubError } from "../lib/errors.js";
import { parseDuration } from "../lib/pipeline.js";
import type { AdoClient } from "../lib/ado.js";
import type { Board } from "../lib/jobs.js";
import type { RunTarget } from "../lib/watchRun.js";

/** Nothing happened before --max: the agent runs the same `aihub wait` again (its shell tool has a time limit). */
export const WAIT_AGAIN_EXIT = 6;

class WaitAgain extends AihubError {
  readonly exitCode = WAIT_AGAIN_EXIT;
}

/** One thing to wait for. */
type Thing =
  | { kind: "run"; target: RunTarget; place?: { org?: string; project?: string } }
  | { kind: "pr"; pr: number; repo?: string }
  | { kind: "branch"; branch: string }
  | { kind: "job"; board: Board; id: string; task: string }
  | { kind: "tests"; root: string };

/** What one thing came to. "timeout" and "stopped" are not an outcome: the agent waits again, or another thing answered first. */
interface Result {
  what: string;
  reason: "done" | "failed" | "no-checks" | "timeout" | "error" | "stopped";
  message: string;
  failed: boolean;
}

const USAGE =
  "usage: aihub wait --run <id|link> | --robot <build> | --fabric-job <ws/item/job> | --pr <n> | --branch <b> | --id <story> | --board <name> | --tests (each may repeat) [--first | --all] [--until done|comment|vote] [--max 100s]";

/**
 * aihub wait --run <id|link> | --robot <build> | --fabric-job <ws/item/job> | --pr N | --branch B | --id <story> (each may repeat)
 * [--first | --all] [--until done|comment|vote] [--max 100s] [--interval 30s] [--json]: waits in the foreground until there is an
 * outcome the agent can act on (a run ended, a Fabric job ended, a comment or vote on the PR, a job on the story's board ended)
 * and prints it in one line. With several things (or --id: every open pull request of the story and every open job on its
 * board) they are followed side by side: one line per outcome as it comes; --all (the default) waits for every one, --first
 * stops at the first. Nothing is recorded or notified: the answer is the output. Before --max ends without the outcome: exit
 * 6, and the agent runs the same command again (--max stays under the 300 s shell limit of the agent clients).
 */
export async function run(argv: string[], ctx: Ctx): Promise<void> {
  const v = parse(argv, {
    run: { type: "string", multiple: true },
    robot: { type: "string", multiple: true },
    "fabric-job": { type: "string", multiple: true },
    pr: { type: "string", multiple: true },
    branch: { type: "string", multiple: true },
    id: { type: "string" },
    board: { type: "string" },
    tests: { type: "boolean" },
    first: { type: "boolean" },
    all: { type: "boolean" },
    until: { type: "string" },
    max: { type: "string" },
    interval: { type: "string" },
    json: { type: "boolean" },
  }).values;
  const list = (x: unknown) => (Array.isArray(x) ? (x as string[]) : typeof x === "string" ? [x] : []);
  const runs = list(v.run), robots = list(v.robot), fabric = list(v["fabric-job"]), prs = list(v.pr), branches = list(v.branch);
  if (!runs.length && !robots.length && !fabric.length && !prs.length && !branches.length && !v.id && !v.board && !v.tests) throw new AihubError(USAGE);
  if (v.first && v.all) throw new AihubError("--first or --all, not both");
  if (v.until && !prs.length && !branches.length && !v.id) throw new AihubError("--until is for --pr and --branch; a run waits until it ends");
  const until = (v.until ?? "done") as "done" | "comment" | "vote";
  // under the shell-tool limit of the agent clients (opencode: 300 s), so the agent gets an answer and calls again
  // 100 s: under the shell timeout an agent sets itself (opencode 2.0, Terra: 120 s), so the answer and the card are never cut off
  const maxMs = parseDuration(v.max ?? "100s", 100_000, { flag: "--max", unitRequired: true });
  // at most one REST call per 10 s per thing (the speed rules): a shorter --interval is raised to 10 s
  // a --max shorter than that: one read at the start and one at the end, so the answer comes after --max, not after the interval
  const intervalMs = Math.min(maxMs, Math.max(10_000, parseDuration(v.interval ?? "30s", 30_000, { flag: "--interval", unitRequired: true })));
  const watch = await import("../lib/watch.js");
  if (!watch.UNTILS.includes(until)) throw new AihubError(`--until must be one of ${watch.UNTILS.join(", ")}`);

  const wr = await import("../lib/watchRun.js");
  const { parseRunRef, runLinkPlace } = await import("../lib/pipeline.js");
  const { parsePrRef } = await import("../lib/pr.js");
  const things: Thing[] = [
    ...runs.map((r): Thing => ({ kind: "run", target: { kind: "run", build: parseRunRef(r) }, place: runLinkPlace(r) })),
    ...robots.map((r): Thing => ({ kind: "run", target: { kind: "robot", build: parseRunRef(r) } })),
    ...fabric.map((f): Thing => ({ kind: "run", target: wr.parseFabricJob(f) })),
    ...prs.map((p): Thing => ({ kind: "pr", pr: parsePrRef(p) })),
    ...branches.map((b): Thing => ({ kind: "branch", branch: b })),
  ];
  if (v.id) things.push(...(await storyThings(ctx, v.id)));
  // the background test run of this folder (aihub test changed --run): a file on this PC, no process, no network
  if (v.tests) {
    const { gitFolders } = await import("../lib/aihubDir.js");
    things.push({ kind: "tests", root: gitFolders(ctx.cwd)?.root ?? (await import("../lib/git.js")).repoRoot(ctx.cwd) });
  }
  // a named board (a task without a story): the open jobs on it; a file on this PC, no repository needed
  if (v.board) {
    const { boardFor, readJobs } = await import("../lib/jobs.js");
    const board = boardFor(ctx, { board: v.board });
    things.push(...readJobs(board).filter((j) => j.state === "queued" || j.state === "running" || j.state === "waiting").map((j): Thing => ({ kind: "job", board, id: j.id, task: j.task })));
  }
  // the same pull request named twice (by --pr and by --id) is followed once
  const seen = new Set<string>();
  const todo = things.filter((t) => {
    const k = keyOf(t);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const label = v.id ? `story ${v.id}` : v.board ? `board ${v.board}` : "tests";
  if (!todo.length) return void ctx.out(v.json ? JSON.stringify({ done: true, what: label, failed: false, outcome: "nothing open" }) : `${label}: no open pull request or job to wait for`);

  // a board in the wait: its status card follows every answer, so the user sees the whole board without asking
  const jobBoard = todo.find((t): t is Extract<Thing, { kind: "job" }> => t.kind === "job")?.board;
  const card = async () => {
    if (!jobBoard || v.json) return;
    const { cardText, view } = await import("../lib/jobs.js");
    const { teamLanguage } = await import("../lib/language.js");
    let lang: string | undefined;
    try {
      lang = teamLanguage((await import("../lib/team.js")).loadTeam((await import("../lib/git.js")).repoRoot(ctx.cwd)));
    } catch {
      lang = undefined;
    }
    const now = (ctx.now ?? Date.now)();
    ctx.out(cardText(view(jobBoard, now), lang, now));
  };

  // ---- one thing: the answer exactly as before --------------------------------------------------------------------------
  if (todo.length === 1) {
    const r = await waitOne(ctx, todo[0], { maxMs, intervalMs, until });
    if (r.reason === "timeout") {
      if (v.json) ctx.out(JSON.stringify({ done: false, what: r.what }));
      await card();
      throw new WaitAgain(`still waiting: nothing new on ${r.what} after ${maxMs % 60_000 ? `${Math.round(maxMs / 1000)} s` : `${Math.round(maxMs / 60000)} min`}; run the same aihub wait again`);
    }
    if (r.reason === "error") throw new AihubError(`aihub wait stopped: ${r.message}`);
    ctx.out(v.json ? JSON.stringify({ done: true, what: r.what, failed: r.failed, outcome: r.reason === "no-checks" ? "no checks" : r.message }) : r.message);
    await card();
    return;
  }

  // ---- several things side by side: one line per outcome as it comes -----------------------------------------------------
  let stopped = false;
  const wakers = new Set<() => void>();
  const sleep = (ms: number) =>
    new Promise<void>((res) => {
      if (stopped) return res();
      if (ctx.sleep) return void ctx.sleep(ms).then(() => res());
      const w = () => {
        clearTimeout(h);
        wakers.delete(w);
        res();
      };
      const h = setTimeout(w, ms);
      wakers.add(w);
    });
  const stopAll = () => {
    stopped = true;
    for (const w of [...wakers]) w();
  };
  const wctx: Ctx = { ...ctx, sleep };
  const answered: Result[] = [];
  const print = (r: Result) => {
    if (v.json) ctx.out(JSON.stringify({ done: true, what: r.what, failed: r.failed, outcome: r.reason === "no-checks" ? "no checks" : r.message }));
    else ctx.out(r.message.toLowerCase().includes(r.what.toLowerCase()) ? r.message : `${r.what}: ${r.message}`);
  };
  const results = await Promise.all(
    todo.map(async (t) => {
      let r: Result;
      try {
        r = await waitOne(wctx, t, { maxMs, intervalMs, until, stop: () => stopped });
      } catch (e) {
        // one pull request this account cannot read (another project, no access) never stops the wait for the others
        if (t.kind !== "pr" || !(await import("../lib/crossRepo.js")).cannotRead(e)) throw e;
        ctx.err(`warning: PR !${t.pr}${t.repo ? ` (${t.repo})` : ""} cannot be read (another project or no access): skipped`);
        return { what: `PR !${t.pr}`, reason: "stopped" as const, message: "", failed: false };
      }
      if (r.reason === "timeout" || r.reason === "stopped") return r;
      if (stopped) return { ...r, reason: "stopped" as const };
      answered.push(r);
      print(r);
      if (v.first) stopAll();
      return r;
    }),
  );
  if (v.first ? answered.length : results.every((r) => r.reason !== "timeout")) return void (await card());
  const open = results.filter((r) => r.reason === "timeout").map((r) => r.what);
  if (v.json) for (const w of open) ctx.out(JSON.stringify({ done: false, what: w }));
  await card();
  throw new WaitAgain(`still waiting on ${open.join(", ")} after ${maxMs % 60_000 ? `${Math.round(maxMs / 1000)} s` : `${Math.round(maxMs / 60000)} min`}; run the same aihub wait again`);
}

function keyOf(t: Thing): string {
  if (t.kind === "pr") return `pr:${t.pr}`;
  if (t.kind === "branch") return `branch:${t.branch}`;
  if (t.kind === "job") return `job:${t.id}`;
  if (t.kind === "tests") return `tests:${t.root}`;
  return `run:${JSON.stringify(t.target)}`;
}

/** --id: the story's open pull requests (any repository) and the open jobs on its board. */
async function storyThings(ctx: Ctx, ref: string): Promise<Thing[]> {
  const m = /^(?:AB#)?(\d+)$/i.exec(ref.trim());
  if (!m) throw new AihubError("--id needs a story number (123 or AB#123)");
  const story = Number(m[1]);
  const { repoClient } = await import("../lib/context.js");
  const { storyPrs } = await import("../lib/crossRepo.js");
  const { boardFor, readJobs } = await import("../lib/jobs.js");
  const { client } = repoClient(ctx);
  const unreachable: number[] = [];
  const prs = (await storyPrs(client, story, { unreachable })).filter((p) => p.status === "active");
  for (const id of unreachable) ctx.err(`warning: PR !${id} linked to story ${story} cannot be read (another project or no access): skipped`);
  const board = boardFor(ctx, { id: String(story) });
  const jobs = readJobs(board).filter((j) => j.state === "queued" || j.state === "running" || j.state === "waiting");
  return [
    ...prs.map((p): Thing => ({ kind: "pr", pr: p.pullRequestId, repo: p.repository?.name && p.repository.name.toLowerCase() !== client.remote.repo.toLowerCase() ? p.repository.name : undefined })),
    ...jobs.map((j): Thing => ({ kind: "job", board, id: j.id, task: j.task })),
  ];
}

/** Follows one thing until its outcome, --max, or (with several things and --first) another answer. */
async function waitOne(ctx: Ctx, t: Thing, o: { maxMs: number; intervalMs: number; until: "done" | "comment" | "vote"; stop?: () => boolean }): Promise<Result> {
  const r = await waitOnce(ctx, t, o);
  if (t.kind !== "pr" || r.reason === "timeout" || r.reason === "stopped" || r.reason === "error") return r;
  // an outcome on a pull request: its new review threads become to-do points (one read of the threads)
  const { repoClient } = await import("../lib/context.js");
  let client: AdoClient = repoClient(ctx).client;
  if (t.repo) client = (await import("../lib/crossRepo.js")).clientForRepo(ctx, client.remote, t.repo);
  const review = await (await import("../lib/reviewTodos.js")).reviewTodosFor(ctx, client, t.pr, t.repo);
  return review ? { ...r, message: `${r.message}\n${review}` } : r;
}

async function waitOnce(ctx: Ctx, t: Thing, o: { maxMs: number; intervalMs: number; until: "done" | "comment" | "vote"; stop?: () => boolean }): Promise<Result> {
  const watch = await import("../lib/watch.js");
  // the background test run: its state file, read every few seconds (no process, no network)
  if (t.kind === "tests") {
    const { backgroundStatus } = await import("../lib/testBackground.js");
    const now = ctx.now ?? Date.now;
    const sleep = ctx.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const start = now();
    for (;;) {
      const st = backgroundStatus(t.root, now());
      if (!st) return { what: "tests", reason: "done", message: "no background test run in this folder: nothing to wait for", failed: false };
      if (st.state !== "running") return { what: "tests", reason: st.state === "passed" ? "done" : "failed", message: st.text, failed: st.state !== "passed" };
      if (now() - start >= o.maxMs) return { what: "the background tests", reason: "timeout", message: "tests", failed: false };
      await sleep(Math.min(3_000, o.maxMs));
      if (o.stop?.()) return { what: "tests", reason: "stopped", message: "tests", failed: false };
    }
  }
  // a job on a board first: a file on this PC, no repository needed
  if (t.kind === "job") {
    const { isStale, readJob } = await import("../lib/jobs.js");
    const what = `job ${t.id} (${t.task})`;
    const now = ctx.now ?? Date.now;
    const sleep = ctx.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const start = now();
    for (;;) {
      // a file on this PC: no REST call
      const j = readJob(t.board, t.id);
      if (!j) return { what, reason: "done", message: `${what}: removed from the board`, failed: false };
      if (j.state === "done" || j.state === "failed") return { what, reason: j.state, message: `${what} ${j.state}${j.last ? `: ${j.last}` : ""}`, failed: j.state === "failed" };
      // a job that waits with a question: back to the orchestrator, which answers it (it has the user's request) or marks it failed
      if (j.state === "waiting") return { what, reason: "done", message: `${what} waits: ${j.question?.text ?? j.reason ?? "for an answer"}${j.question?.choices?.length ? ` (choices: ${j.question.choices.map((c) => c.label).join(" | ")})` : ""}; answer it in its session, or mark it failed`, failed: false };
      // a running job without an update for its stale time: its subagent hangs or stopped; the orchestrator acts (aihub-retry)
      if (isStale(j, now())) return { what, reason: "failed", message: `${what} stale: no update for ${Math.round((now() - Date.parse(j.updatedAt)) / 60000)} min; start it again with aihub-retry or mark it failed`, failed: true };
      if (now() - start >= o.maxMs) return { what, reason: "timeout", message: what, failed: false };
      await sleep(o.intervalMs);
      if (o.stop?.()) return { what, reason: "stopped", message: what, failed: false };
    }
  }

  // a run link of any project (it names organisation and project): no repository needed
  if (t.kind === "run" && t.place?.project) {
    const wr = await import("../lib/watchRun.js");
    const what = wr.targetLabel(t.target);
    const client = await (await import("../lib/pipelineView.js")).runClient(ctx, { project: t.place.project, org: t.place.org });
    const r = await wr.runTargetWatch(ctx, { id: "wait", notify: false, timeoutMs: o.maxMs, intervalMs: o.intervalMs, started: (ctx.now ?? Date.now)(), until: "done", target: t.target }, { record: false, stop: o.stop, client });
    if (r.reason === "timeout" || r.reason === "stopped") return { what, reason: r.reason, message: what, failed: false };
    return { what, reason: r.reason === "failed" ? "failed" : "done", message: r.outcome ?? what, failed: r.reason === "failed" };
  }

  const { repoClient } = await import("../lib/context.js");
  const { root, client: own } = repoClient(ctx);
  const base = { id: "wait", notify: false, timeoutMs: o.maxMs, intervalMs: o.intervalMs, started: (ctx.now ?? Date.now)(), repo: root };

  if (t.kind === "run") {
    const wr = await import("../lib/watchRun.js");
    const what = wr.targetLabel(t.target);
    const r = await wr.runTargetWatch(ctx, { ...base, until: "done", target: t.target }, { record: false, stop: o.stop });
    if (r.reason === "timeout" || r.reason === "stopped") return { what, reason: r.reason, message: what, failed: false };
    return { what, reason: r.reason === "failed" ? "failed" : "done", message: r.outcome ?? what, failed: r.reason === "failed" };
  }



  const pr = t.kind === "pr" ? t.pr : undefined;
  const branch = t.kind === "branch" ? t.branch : undefined;
  const what = pr ? `PR !${pr}${t.kind === "pr" && t.repo ? ` (${t.repo})` : ""}` : `branch ${branch}`;
  let client: AdoClient = own;
  if (t.kind === "pr" && t.repo) client = (await import("../lib/crossRepo.js")).clientForRepo(ctx, own.remote, t.repo);
  // a PR without any pipeline run and without a build policy: nothing will run, so nothing to wait for (at once)
  if (pr && o.until === "done") {
    const [snap, policies] = await Promise.all([watch.takeSnapshot(client, root, { pr }), (await import("../lib/policy.js")).evaluations(client, pr).catch(() => undefined)]);
    if (!snap.builds.length && policies && !policies.some((x) => x.kind === "build")) return { what, reason: "no-checks", message: `${what}: no checks or build policies, ready for review`, failed: false };
  }
  // no pipeline run at all after a minute (a build policy that has not started yet, a branch): nothing to wait for
  const w = await watch.runWatch(ctx, { ...base, pr, branch, until: o.until }, { record: false, noChecksAfterMs: 60_000, client, stop: o.stop });
  if (w.reason === "no-checks") return { what, reason: "no-checks", message: `no pipeline run or check on ${what} after 1 min: nothing to wait for`, failed: false };
  if (w.reason === "timeout" || w.reason === "stopped") return { what, reason: w.reason, message: what, failed: false };
  if (w.reason === "error") return { what, reason: "error", message: w.events.map((e) => e.message).join("; ") || "error", failed: true };
  const last = w.events.filter((e) => e.kind !== "timeout").map((e) => e.message);
  const failed = w.events.some((e) => /fail|rejected/i.test(e.message));
  return { what, reason: failed ? "failed" : "done", message: last.length ? last.join("; ") : w.reason, failed };
}
