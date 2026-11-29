import { parse } from "../lib/args.js";
import type { Ctx } from "../lib/context.js";
import { AihubError } from "../lib/errors.js";
import { addJob, boardFor, boardText, clearDone, JOB_STATES, setState, view, type Change, type JobState } from "../lib/jobs.js";

export const JOBS_USAGE =
  'aihub jobs add --id <story>|--board <name> --task "<short unique title, max 40>" [--agent aihub-repo] [--key repo:<name>|pr:<id>|workitem:<id>|fabric:<workspace>] [--after T1,T2] [--todo "..."] [--session <opencode session id|terminal>] [--start] [--json] | start --job T1 [--session S] | update --job T1 [--state running|queued|waiting|failed] [--last "<one line>"] [--reason "..."] [--todo "..."] [--link url] | done --job T1 [--result "<one line>"] [--link url] [--failed] | list [--json] | clear\n' +
  "    The jobs board of the orchestrator and its subagents: one file per job, safe when they write at the same time. A job with --key holds it while it runs. start (or --state running) keeps a job queued with the reason when its key is busy, a job in --after is not done, memory is low, the cores are busy, or a model limit (429) was hit in the last 10 minutes. waiting = it waits for the user. --job defaults to AIHUB_JOB, the board to AIHUB_BOARD. A running job is stale after 5 min without an update for a reading job (researcher, review, PR text), 30 min for a Fabric job (key fabric:<workspace>; fabric run --wait, Livy and aihub wait keep it fresh every minute), else 15 min.";

const list = (v: unknown): string[] | undefined => (typeof v === "string" && v.trim() ? v.split(",").map((x) => x.trim()).filter(Boolean) : undefined);

export async function run(argv: string[], ctx: Ctx): Promise<void> {
  const [sub, ...rest] = argv;
  const { values: v } = parse(rest, {
    id: { type: "string" },
    board: { type: "string" },
    job: { type: "string" },
    task: { type: "string" },
    agent: { type: "string" },
    key: { type: "string" },
    after: { type: "string" },
    todo: { type: "string" },
    start: { type: "boolean" },
    state: { type: "string" },
    last: { type: "string" },
    result: { type: "string" },
    reason: { type: "string" },
    link: { type: "string" },
    session: { type: "string" },
    failed: { type: "boolean" },
    json: { type: "boolean" },
  });
  if (!sub || !["add", "start", "update", "done", "list", "clear"].includes(sub)) throw new AihubError(`usage: ${JOBS_USAGE}`);
  const board = boardFor(ctx, { id: v.id, board: v.board });
  const now = (ctx.now ?? Date.now)();
  const say = (c: Change, what: string) => {
    if (v.json) return ctx.out(JSON.stringify({ job: c.job, started: c.started, held: c.held }));
    ctx.out(c.held ? `${c.job.id} stays queued: ${c.held}; start it again when that changes` : `${c.job.id} ${what}${c.job.task ? `: ${c.job.task}` : ""}`);
  };
  if (sub === "list") {
    const b = view(board, now);
    return ctx.out(v.json ? JSON.stringify(b) : boardText(b));
  }
  if (sub === "clear") return ctx.out(`removed ${clearDone(board)} done job(s) from the board ${board.label}`);
  if (sub === "add") {
    const c = addJob(board, { task: v.task ?? "", job: v.job, agent: v.agent, key: v.key, after: list(v.after), todo: v.todo, session: v.session, start: v.start }, now);
    if (c.held && !c.started && c.job.state === "queued" && c.held.includes("starts")) return ctx.out(v.json ? JSON.stringify({ job: c.job, started: false, note: c.held }) : `${c.job.id} ${c.held}`);
    return say(c, c.started ? "added and running" : "added");
  }
  const job = v.job ?? ctx.env.AIHUB_JOB;
  if (!job) throw new AihubError("which job? --job T1 (or set AIHUB_JOB)");
  if (sub === "start") return say(setState(board, job, "running", { agent: v.agent, session: v.session }, now), "running");
  if (sub === "done") {
    const c = setState(board, job, v.failed ? "failed" : "done", { last: v.result, link: v.link, reason: v.reason }, now);
    return say(c, v.failed ? "failed" : "done");
  }
  const state = v.state as JobState | undefined;
  if (state && !JOB_STATES.includes(state)) throw new AihubError(`--state must be one of ${JOB_STATES.join(", ")}`);
  if (state === "done") throw new AihubError("a finished job: aihub jobs done --job " + job);
  say(setState(board, job, state, { last: v.last, reason: v.reason, todo: v.todo, link: v.link, agent: v.agent, session: v.session }, now), state ?? "updated");
}
