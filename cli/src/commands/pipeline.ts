import * as admin from "./pipeline-admin.js";
import { num, parse } from "../lib/args.js";
import type { Ctx } from "../lib/context.js";
import { AihubError } from "../lib/errors.js";
import { repoRoot } from "../lib/git.js";
import { loadTeam } from "../lib/team.js";
import { LOGS_BYTES, parseRunRef, runLinkPlace, pipelineFailed, pipelineFollow, pipelineLogs, pipelineRerun, pipelineRetry, pipelineRun, pipelineRunMany, pipelineRuns, pipelineStatus } from "../lib/pipeline.js";
import { ensureProtocol } from "../lib/open.js";
import { startWatch } from "../lib/watch.js";
import { pipelineList, pipelineLog, pipelinePoll, pipelineRunAgain, pipelineShow } from "../lib/pipelineView.js";

export async function run(argv: string[], ctx: Ctx): Promise<void> {
  const [sub, ...rest] = argv;
  if (admin.PIPELINE_ADMIN_SUBS.includes(sub)) return admin.run(argv, ctx);
  const v = parse(rest, {
    pr: { type: "string" },
    branch: { type: "string" },
    run: { type: "string" },
    target: { type: "string" },
    definition: { type: "string" },
    name: { type: "string", multiple: true },
    top: { type: "string" },
    timeout: { type: "string" },
    step: { type: "string" },
    stage: { type: "string" },
    search: { type: "string", multiple: true },
    context: { type: "string" },
    out: { type: "string" },
    tail: { type: "string" },
    "params-file": { type: "string" },
    failed: { type: "boolean" },
    json: { type: "boolean" },
    mine: { type: "boolean" },
    today: { type: "boolean" },
    status: { type: "string" },
    "repo-dir": { type: "string", multiple: true },
    "rows-repo-dir": { type: "string" },
    project: { type: "string" },
    org: { type: "string" },
    "from-line": { type: "string" },
    plan: { type: "boolean" },
    commit: { type: "string" },
    "changes-file": { type: "string" },
  }).values;
  const sel = { pr: v.pr, branch: v.branch, run: v.run && !/^\d+$/.test(v.run) ? parseRunRef(v.run) : num(v.run, "--run"), definition: v.definition, top: num(v.top, "--top") };
  const repoDir = v["repo-dir"]?.[0];
  // --project (and --org): a run outside every repository of this PC
  // a run link names its organisation and project: it works outside a repository and for a run of another project
  const link = v.run ? runLinkPlace(v.run) : {};
  const place = { repoDir, project: v.project ?? link.project, org: v.org ?? link.org };
  const needRun = () => {
    if (!sel.run) throw new AihubError(`aihub pipeline ${sub} needs --run <id> (see 'aihub pipeline list')`);
    return sel.run;
  };
  // the reads behind the bar: always JSON
  if (sub === "list") return void ctx.out(JSON.stringify(await pipelineList(ctx, { mine: v.mine, today: v.today, status: v.status, branch: v.branch, top: sel.top, repoDirs: v["repo-dir"], rowsRepoDir: v["rows-repo-dir"] })));
  if (sub === "show") return void ctx.out(JSON.stringify(await pipelineShow(ctx, { run: needRun(), ...place })));
  if (sub === "poll") return void ctx.out(JSON.stringify(await pipelinePoll(ctx, { run: needRun(), ...place })));
  if (sub === "log") return void ctx.out(JSON.stringify(await pipelineLog(ctx, { run: needRun(), step: v.step, tail: num(v.tail, "--tail"), fromLine: num(v["from-line"], "--from-line"), ...place })));
  if (sub === "run-again") return void ctx.out(JSON.stringify(await pipelineRunAgain(ctx, { run: needRun(), plan: v.plan, commit: v.commit, changesFile: v["changes-file"], ...place })));
  if (sub === "since-green") {
    if (!v.run) throw new AihubError("aihub pipeline since-green needs --run <id|link> (the failed run)");
    const { pipelineSinceGreen, formatSinceGreen } = await import("../lib/pipelineSinceGreen.js");
    const d = await pipelineSinceGreen(ctx, { run: v.run, project: place.project, org: place.org, target: v.target });
    return void ctx.out(v.json ? JSON.stringify(d) : formatSinceGreen(d));
  }
  if (sub === "follow") return pipelineFollow(ctx, { ...sel, timeout: v.timeout });
  if (sub === "status") return void ctx.out(await pipelineStatus(ctx, { ...sel, json: v.json }));
  if (sub === "runs") return void ctx.out(await pipelineRuns(ctx, { ...sel, json: v.json }));
  // logs on the terminal stay under LOGS_BYTES; --out <file> writes everything, an explicit --tail N is printed as asked
  if (sub === "logs" && v.failed) return void ctx.out(await pipelineFailed(ctx, { run: v.run, tail: num(v.tail, "--tail"), json: v.json, out: v.out, budget: LOGS_BYTES, project: place.project, org: place.org }, protectedOfTeam(ctx.cwd)));
  if (sub === "logs") {
    if (!sel.run) throw new AihubError("aihub pipeline logs needs --run <id> (see 'aihub pipeline runs')");
    if (v.context !== undefined && !/^\d+$/.test(v.context)) throw new AihubError("--context must be a number of lines (0 or more)");
    const context = Number(v.context ?? 0);
    return void ctx.out(await pipelineLogs(ctx, { run: sel.run, step: v.step, search: v.search, context, tail: num(v.tail, "--tail"), json: v.json, out: v.out, budget: LOGS_BYTES, project: place.project, org: place.org }));
  }
  if (sub === "run" && (v.name?.length ?? 0) > 1) return void ctx.out(await pipelineRunMany(ctx, { names: v.name!, branch: v.branch, paramsFile: v["params-file"], json: v.json }));
  if (sub === "run") return void ctx.out(await pipelineRun(ctx, { name: v.name?.[0], branch: v.branch, paramsFile: v["params-file"], json: v.json }));
  // after a pushed fix: the new run of the failed pipeline (started by the push, or queued now), followed in the background
  if (sub === "rerun") {
    const r = await pipelineRerun(ctx, { run: v.run });
    const watch = startWatch(ctx, { run: String(r.id), notify: true }, undefined, undefined, () => ensureProtocol());
    return void ctx.out(v.json ? JSON.stringify({ ...r, watch }) : `run ${r.id} of ${r.pipeline} on ${r.branch} ${r.queued ? "queued" : "started by the push"}; ${watch}`);
  }
  if (sub === "retry") {
    if (!sel.run) throw new AihubError("aihub pipeline retry needs --run <id> (see 'aihub pipeline runs')");
    return void ctx.out(await pipelineRetry(ctx, { run: sel.run, stage: v.stage, json: v.json, project: place.project, org: place.org }));
  }
  throw new AihubError("usage: aihub pipeline follow|status|runs|logs|since-green|run|rerun|retry|list|show|log|poll|run-again [flags]");
}

/** The team's protected branches; outside a repository (a run link from anywhere) only the defaults. */
function protectedOfTeam(cwd: string): string[] {
  try {
    return loadTeam(repoRoot(cwd)).branches?.protected ?? [];
  } catch {
    return [];
  }
}
