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
  const all = parse(argv, {
    run: { type: "string", multiple: true },
    robot: { type: "string", multiple: true },
    "fabric-job": { type: "string" },
    pr: { type: "string" },
    branch: { type: "string" },
    until: { type: "string" },
    max: { type: "string" },
    interval: { type: "string" },
    json: { type: "boolean" },
  }).values;
  const builds = [...(all.run ?? []).map((x) => ({ kind: "run" as const, ref: x })), ...(all.robot ?? []).map((x) => ({ kind: "robot" as const, ref: x }))];
  // under the shell-tool limit of the agent clients (opencode: 300 s), so the agent gets an answer and calls again
  const maxMs = parseDuration(all.max ?? "4m", 4 * 60_000, { flag: "--max", unitRequired: true });
  // at most one REST call per 10 s (the speed rules): a shorter --interval is raised to 10 s
  const intervalMs = Math.max(10_000, parseDuration(all.interval ?? "30s", 30_000, { flag: "--interval", unitRequired: true }));
  if (builds.length > 1) {
    if (all["fabric-job"] || all.pr || all.branch || all.until) throw new AihubError("several runs: only --run and --robot together (the first that ends answers)");
    return waitFirst(ctx, builds, maxMs, intervalMs, !!all.json);
  }
  const v = { ...all, run: all.run?.[0], robot: all.robot?.[0] };
  const runs = [v.run, v.robot, v["fabric-job"]].filter(Boolean).length;
  if (runs > 1 || (runs && (v.pr || v.branch)) || (v.pr && v.branch)) throw new AihubError("aihub wait follows one thing: --run, --robot, --fabric-job, --pr or --branch (several --run/--robot: the first that ends)");
  if (!runs && !v.pr && !v.branch) throw new AihubError("usage: aihub wait --run <id|link> [--run ...] | --robot <build> | --fabric-job <ws/item/job> | --pr <n> | --branch <b> [--until done|comment|vote] [--max 4m]");
  if (runs && v.until) throw new AihubError("--until is for --pr and --branch; a run waits until it ends");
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

/**
 * Several runs at once (`--run A --run B --robot C`): one look at all of them per interval (side by side), and the answer as soon as
 * the first one ends, with the ones still running, so the agent acts on it while the rest goes on. Nothing yet before --max: exit 6.
 */
async function waitFirst(ctx: Ctx, list: { kind: "run" | "robot"; ref: string }[], maxMs: number, intervalMs: number, json: boolean): Promise<void> {
  const { repoClient } = await import("../lib/context.js");
  const { parseRunRef } = await import("../lib/pipeline.js");
  const { summarize } = await import("../lib/robot.js");
  const { client } = repoClient(ctx);
  const now = ctx.now ?? Date.now;
  const sleep = ctx.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const targets = list.map((t) => ({ ...t, build: parseRunRef(t.ref) }));
  const label = (t: (typeof targets)[number]) => `${t.kind} ${t.build}`;
  const start = now();
  type B = { id: number; status?: string; result?: string; buildNumber?: string; sourceBranch?: string; definition?: { name?: string } };
  for (;;) {
    const seen = await Promise.all(targets.map((t) => client.get<B>(`build/builds/${t.build}`)));
    const ended = targets.map((t, i) => ({ t, b: seen[i] })).filter((x) => x.b.status === "completed");
    if (ended.length) {
      const running = targets.filter((t) => !ended.some((e) => e.t === t)).map(label);
      const outcomes = await Promise.all(
        ended.map(async ({ t, b }) => {
          const branch = (b.sourceBranch ?? "").replace(/^refs\/heads\//, "");
          const head = `${label(t)} (${b.definition?.name ?? b.buildNumber ?? ""}) ${b.result ?? "completed"}${branch ? ` on ${branch}` : ""}`;
          const message = t.kind === "robot" ? (await summarize(client, b as never).catch(() => head)).split("\n").slice(0, 4).join(" | ") : head;
          return { what: label(t), failed: b.result !== "succeeded", outcome: message };
        }),
      );
      if (json) return void ctx.out(JSON.stringify({ done: true, ended: outcomes, running }));
      return void ctx.out([...outcomes.map((o) => o.outcome), running.length ? `still running: ${running.join(", ")} (aihub wait again with those)` : "all ended"].join("\n"));
    }
    if (now() - start + intervalMs > maxMs) {
      if (json) ctx.out(JSON.stringify({ done: false, running: targets.map(label) }));
      throw new WaitAgain(`still waiting: none of ${targets.map(label).join(", ")} ended after ${Math.round(maxMs / 60000)} min; run the same aihub wait again`);
    }
    await sleep(intervalMs);
  }
}
