import { readFileSync } from "node:fs";
import { AihubError } from "../lib/errors.js";
import { classifyError } from "../lib/fabric-diag.js";
import { executionDataFromParams, isDone, type FabricClient, type FabricItem, type FabricWorkspace, type JobInstance } from "../lib/fabric.js";
import { durationText, oneLine, toTable } from "../lib/fabric-ops.js";
import { refreshAfterCopyRun } from "../lib/fabric-sql-refresh.js";
import { heartbeat } from "../lib/jobs.js";
import { releaseWarmSessions } from "../lib/fabric-livy-warm.js";
import { CAPACITY_HINT, formatChain, rootCause, type Link } from "./fabric-deep.js";
import { dryRun, emit, type Setup } from "./fabric.js";

/**
 * `aihub fabric run --item A --item B ... [--wait]` (or `--items A,B,C`): several items of one workspace in one call.
 *
 * Pipelines start at once, all of them. Spark items (notebooks) start up to `fabric.maxParallelSpark` (team.yaml, default 6) at a
 * time: the capacity runs only so many Spark sessions, and a start that Fabric refuses because the capacity is full (430
 * TooManyRequestsForCapacity) goes back into the queue instead of failing. With --wait the call waits for all of them together and
 * ends with one line per item (status, duration, job, the short cause of a failure); the exit code is the worst result. Without
 * --wait it starts what may start now and says which items still wait for a Spark slot.
 *
 * Independent tests belong in one call; a step that needs another's result is a separate call after it.
 */

export const DEFAULT_MAX_PARALLEL_SPARK = 6;
const SPARK_TYPES = new Set(["Notebook", "SparkJobDefinition"]);
export const isSparkItem = (type: string) => SPARK_TYPES.has(type);

/** The item names of a call: every --item, and --items a,b,c; duplicates once, in order. */
export function itemNames(v: Record<string, unknown>): string[] {
  const raw = [...(Array.isArray(v.itemList) ? (v.itemList as string[]) : v.item ? [String(v.item)] : []), ...String(v.items ?? "").split(",")];
  const seen = new Set<string>();
  return raw.map((x) => x.trim()).filter((x) => x && !seen.has(x.toLowerCase()) && seen.add(x.toLowerCase()));
}

/** fabric.maxParallelSpark from team.yaml: a whole number from 1; anything else is the default. */
export function maxParallelSpark(team: unknown): number {
  const n = Number((team as { fabric?: { maxParallelSpark?: unknown } } | undefined)?.fabric?.maxParallelSpark);
  return Number.isInteger(n) && n >= 1 ? n : DEFAULT_MAX_PARALLEL_SPARK;
}

export interface RunRow {
  item: FabricItem;
  spark: boolean;
  state: "queued" | "running" | "done" | "error";
  jobId?: string;
  job?: JobInstance;
  error?: string;
  /** how often Fabric said the capacity was full when this item was started */
  capacityWaits: number;
  /** after a full capacity: not started again before this time (15 s more per refusal), so a freeing capacity is not hammered */
  notBefore?: number;
  chain?: Link[];
}

/** One scheduling step: which queued rows may start now (pipelines always, Spark items while fewer than `max` Spark items run). */
export function startable(rows: RunRow[], max: number, now = Date.now()): RunRow[] {
  let sparkRunning = rows.filter((r) => r.spark && r.state === "running").length;
  const out: RunRow[] = [];
  for (const r of rows) {
    if (r.state !== "queued" || (r.notBefore ?? 0) > now) continue;
    if (!r.spark) out.push(r);
    else if (sparkRunning < max) {
      out.push(r);
      sparkRunning++;
    }
  }
  return out;
}

const isCapacityFull = (message: string) => /TooManyRequestsForCapacity|\b430\b/.test(message) || classifyError(message).kind === "capacity";

export async function runItems(s: Setup, client: FabricClient, ws: FabricWorkspace, wsId: string, names: string[]): Promise<void> {
  const { ctx, v } = s;
  const type = v.type as string | undefined;
  const items: FabricItem[] = [];
  for (const n of names) items.push(await client.resolveItem(wsId, n, type));
  const notRunnable = items.filter((i) => !["Notebook", "DataPipeline", "CopyJob"].includes(i.type));
  if (notRunnable.length) throw new AihubError(`only notebooks, pipelines and Copy jobs run on demand: ${notRunnable.map((i) => `${i.displayName} (${i.type})`).join(", ")}. Nothing was started.`);
  const max = maxParallelSpark(s.team);
  const exec = (item: FabricItem) => (v["params-file"] ? executionDataFromParams(readFileSync(v["params-file"] as string, "utf8"), item) : undefined);
  if (v["dry-run"]) {
    dryRun(s, [
      `start in ${ws.name} (${ws.environment})${v.wait ? " and wait for all together" : ""}:`,
      ...items.map((i) => `  ${i.type} ${i.displayName}${isSparkItem(i.type) ? " (Spark)" : ""}`),
      `Spark items: at most ${max} at a time (fabric.maxParallelSpark); pipelines all at once`,
    ]);
    return;
  }
  const rows: RunRow[] = items.map((item) => ({ item, spark: isSparkItem(item.type), state: "queued", capacityWaits: 0 }));
  // our own warm Livy sessions in this workspace would hold Spark slots the notebooks need: closed first
  if (rows.some((r) => r.spark)) {
    const freed = await releaseWarmSessions(ctx.env, wsId, (lh, sid) => client.request("DELETE", `/workspaces/${wsId}/lakehouses/${lh}/livyapi/versions/2023-12-01/sessions/${sid}`));
    if (freed.length && !v.json) ctx.out(`closed ${freed.length} warm Livy session(s) of this PC in ${ws.name} to free the capacity for the notebooks`);
  }
  const pollMs = Number(ctx.env.AIHUB_POLL_MS ?? 5000);
  const started = Date.now();
  const timeoutMs = 6 * 3600_000;
  const refreshed: string[] = [];

  const startNow = async () => {
    for (const r of startable(rows, max)) {
      try {
        r.jobId = await client.startJob(wsId, r.item, exec(r.item));
        r.state = "running";
        if (!v.json) ctx.out(`started ${r.item.type} ${r.item.displayName}: job ${r.jobId}`);
      } catch (e) {
        const m = (e as Error).message;
        // the capacity is full: the item stays in the queue and starts when a Spark slot frees or at the next round
        if (isCapacityFull(m)) {
          r.capacityWaits++;
          r.notBefore = Date.now() + (pollMs > 0 ? 15_000 * r.capacityWaits : 0);
        }
        else {
          r.state = "error";
          r.error = m;
        }
      }
    }
  };

  await startNow();
  if (v.wait) {
    while (rows.some((r) => r.state === "queued" || r.state === "running")) {
      if (Date.now() - started > timeoutMs) break;
      if (pollMs > 0) await new Promise((res) => setTimeout(res, pollMs));
      // the job of this subagent stays fresh on the board while the run takes long (fabric:<workspace> is stale after 30 min)
      heartbeat(ctx, `fabric run: ${rows.filter((x) => x.state === "done").length} of ${rows.length} done, ${rows.filter((x) => x.state === "running").length} running`);
      for (const r of rows.filter((x) => x.state === "running")) {
        try {
          const j = await client.jobStatus(wsId, r.item.id, r.jobId!);
          if (isDone(j.status)) {
            r.job = j;
            r.state = "done";
            // a Spark job that failed because the capacity was full is started again, not reported as a failure
            if (r.spark && j.status === "Failed" && isCapacityFull(String(j.failureReason?.message ?? "")) && r.capacityWaits < 10) {
              r.capacityWaits++;
              r.notBefore = Date.now() + (pollMs > 0 ? 15_000 * r.capacityWaits : 0);
              r.state = "queued";
              r.job = undefined;
              r.jobId = undefined;
            }
          }
        } catch (e) {
          r.state = "error";
          r.error = (e as Error).message;
        }
      }
      // a queued item that hit a full capacity ten times: stop asking, report it with the way to free the capacity
      for (const r of rows.filter((x) => x.state === "queued" && x.capacityWaits >= 10)) {
        r.state = "error";
        r.error = `the capacity stayed full: ${CAPACITY_HINT(ws.name)}`;
      }
      await startNow();
    }
    for (const r of rows.filter((x) => x.job?.status === "Failed")) {
      r.chain = await rootCause(client, wsId, r.item, r.job!).catch(() => []);
    }
    // after a copy the SQL endpoint of the lakehouses it wrote to (each once), so a query sees the new tables and rows
    const done = new Set<string>();
    for (const r of rows.filter((x) => x.job?.status === "Completed")) refreshed.push(...(await refreshAfterCopyRun(client, wsId, ws.name, r.item, s.team, ctx.env, done)));
  }
  report(s, ws, rows, Date.now() - started, refreshed);
}

const cause = (r: RunRow): string => {
  if (r.error) return oneLine(r.error, 160);
  if (r.job?.status !== "Failed") return "";
  // the deepest real error of the chain (failed cell, exception); a log that could not be read is no cause
  const deepest = (r.chain ?? []).filter((l) => l.error && !/not available|HTTP \d{3}\)?$/i.test(l.error)).at(-1);
  return oneLine(deepest?.error ?? r.job.failureReason?.message ?? "no details from Fabric", 160);
};
const duration = (j?: JobInstance) => (j?.startTimeUtc ? durationText(j.startTimeUtc, j.endTimeUtc) : "-");
const seconds = (ms: number) => (ms >= 60_000 ? `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s` : `${Math.round(ms / 1000)}s`);

function report(s: Setup, ws: FabricWorkspace, rows: RunRow[], wallMs: number, refreshed: string[] = []): void {
  const status = (r: RunRow) => (r.state === "error" ? "Error" : r.job?.status ?? (r.state === "queued" ? "Waiting for a Spark slot" : "Started"));
  const lines = [
    `${rows.length} item(s) in ${ws.name} (${ws.environment})${s.v.wait ? `, ${seconds(wallMs)} for all together` : ""}`,
    toTable([["item", "type", "status", "duration", "job", "cause"], ...rows.map((r) => [r.item.displayName, r.item.type, status(r), duration(r.job), r.jobId ?? "-", cause(r) || "-"])]),
  ];
  lines.push(...refreshed);
  const queued = rows.filter((r) => r.state === "queued");
  if (!s.v.wait && queued.length) lines.push(`${queued.length} Spark item(s) wait for a free slot (fabric.maxParallelSpark): run the same call with --wait to start them as slots free`);
  for (const r of rows.filter((x) => x.job?.status === "Failed")) {
    if ((r.chain ?? []).length > 1) lines.push(`${r.item.displayName}:`, ...formatChain(r.chain!, 1).map((l) => `  ${l}`));
    lines.push(`full log: aihub fabric logs --workspace ${ws.name} --item ${r.item.displayName} --job ${r.jobId}`);
  }
  emit(
    s,
    { workspace: ws.name, wallMs: s.v.wait ? wallMs : undefined, ...(refreshed.length ? { sqlEndpointRefresh: refreshed } : {}), items: rows.map((r) => ({ item: r.item.displayName, type: r.item.type, status: status(r), job: r.jobId ?? null, duration: duration(r.job), cause: cause(r) || null })) },
    lines.join("\n"),
  );
  const bad = rows.filter((r) => r.state === "error" || (s.v.wait && r.job?.status !== "Completed"));
  if (bad.length) throw new AihubError(`${bad.length} of ${rows.length} item(s) did not complete: ${bad.map((r) => r.item.displayName).join(", ")}`);
}
