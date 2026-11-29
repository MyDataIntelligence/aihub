import { parse } from "../lib/args.js";
import type { Ctx } from "../lib/context.js";
import { AihubError } from "../lib/errors.js";
import { parseDuration } from "../lib/pipeline.js";

/** Nothing happened before --max: the agent runs the same `aihub wait` again (its shell tool has a time limit). */
export const WAIT_AGAIN_EXIT = 6;

class WaitAgain extends AihubError {
  readonly exitCode = WAIT_AGAIN_EXIT;
}

/**
 * aihub wait --run <id|link> | --robot <build> | --fabric-job <ws/item/job> | --pr N | --branch B [--until done|comment|vote]
 * [--max 4m] [--interval 30s] [--json]: waits in the foreground until there is an outcome the agent can act on (a run ended, a
 * Fabric job ended, a comment or vote on the PR) and prints it in one line. The agent's turn does not end while it waits; the
 * user's `aihub watch --notify` stays for the user. Nothing is recorded or notified: the answer is the output.
 */
export async function run(argv: string[], ctx: Ctx): Promise<void> {
  const v = parse(argv, {
    run: { type: "string" },
    robot: { type: "string" },
    "fabric-job": { type: "string" },
    pr: { type: "string" },
    branch: { type: "string" },
    until: { type: "string" },
    max: { type: "string" },
    interval: { type: "string" },
    json: { type: "boolean" },
  }).values;
  const runs = [v.run, v.robot, v["fabric-job"]].filter(Boolean).length;
  if (runs > 1 || (runs && (v.pr || v.branch)) || (v.pr && v.branch)) throw new AihubError("aihub wait follows one thing: --run, --robot, --fabric-job, --pr or --branch");
  if (!runs && !v.pr && !v.branch) throw new AihubError("usage: aihub wait --run <id|link> | --robot <build> | --fabric-job <ws/item/job> | --pr <n> | --branch <b> [--until done|comment|vote] [--max 4m]");
  if (runs && v.until) throw new AihubError("--until is for --pr and --branch; a run waits until it ends");
  // under the shell-tool limit of the agent clients (opencode: 300 s), so the agent gets an answer and calls again
  const maxMs = parseDuration(v.max ?? "4m", 4 * 60_000, { flag: "--max", unitRequired: true });
  // at most one REST call per 10 s (the speed rules): a shorter --interval is raised to 10 s
  const intervalMs = Math.max(10_000, parseDuration(v.interval ?? "30s", 30_000, { flag: "--interval", unitRequired: true }));
  const { repoClient } = await import("../lib/context.js");
  const { root } = repoClient(ctx);
  const watch = await import("../lib/watch.js");
  const base = { id: "wait", notify: false, timeoutMs: maxMs, intervalMs, started: (ctx.now ?? Date.now)(), repo: root };
  let what: string;
  let r: { reason: string; message: string; failed: boolean };
  if (runs) {
    const wr = await import("../lib/watchRun.js");
    const { parseRunRef } = await import("../lib/pipeline.js");
    const target = v["fabric-job"] ? wr.parseFabricJob(v["fabric-job"]) : { kind: (v.robot ? "robot" : "run") as "robot" | "run", build: parseRunRef((v.robot ?? v.run)!) };
    what = wr.targetLabel(target);
    const o = await wr.runTargetWatch(ctx, { ...base, until: "done", target }, { record: false });
    r = { reason: o.reason, message: o.outcome ?? what, failed: o.reason === "failed" };
  } else {
    const until = (v.until ?? "done") as (typeof watch.UNTILS)[number];
    if (!watch.UNTILS.includes(until)) throw new AihubError(`--until must be one of ${watch.UNTILS.join(", ")}`);
    const { parsePrRef } = await import("../lib/pr.js");
    const pr = v.pr ? parsePrRef(v.pr) : undefined;
    const branch = pr ? undefined : (v.branch as string);
    what = pr ? `PR !${pr}` : `branch ${branch}`;
    // a PR without any pipeline run and without a build policy: nothing will run, so nothing to wait for (at once)
    if (pr && until === "done") {
      const { client } = repoClient(ctx);
      const [snap, policies] = await Promise.all([watch.takeSnapshot(client, root, { pr }), (await import("../lib/policy.js")).evaluations(client, pr).catch(() => undefined)]);
      if (!snap.builds.length && policies && !policies.some((x) => x.kind === "build"))
        return void ctx.out(v.json ? JSON.stringify({ done: true, what, failed: false, outcome: "no checks" }) : `${what}: no checks or build policies, ready for review`);
    }
    // no pipeline run at all after a minute (a build policy that has not started yet, a branch): nothing to wait for
    const o = await watch.runWatch(ctx, { ...base, pr, branch, until }, { record: false, noChecksAfterMs: 60_000 });
    if (o.reason === "no-checks") return void ctx.out(v.json ? JSON.stringify({ done: true, what, failed: false, outcome: "no checks" }) : `no pipeline run or check on ${what} after 1 min: nothing to wait for`);
    const last = o.events.filter((e) => e.kind !== "timeout").map((e) => e.message);
    r = { reason: o.reason, message: last.length ? last.join("; ") : o.reason, failed: o.events.some((e) => /fail|rejected/i.test(e.message)) };
  }
  if (r.reason === "timeout") {
    const again = `still waiting: nothing new on ${what} after ${Math.round(maxMs / 60000)} min; run the same aihub wait again`;
    if (v.json) ctx.out(JSON.stringify({ done: false, what }));
    throw new WaitAgain(again);
  }
  if (r.reason === "error") throw new AihubError(`aihub wait stopped: ${r.message}`);
  ctx.out(v.json ? JSON.stringify({ done: true, what, failed: r.failed, outcome: r.message }) : r.message);
}
