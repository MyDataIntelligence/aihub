import { spawn as nodeSpawn, spawnSync } from "../lib/proc.js";
import { getWarm, keepWarmMs, MAX_WARM_LIFETIME_MS, processAlive, reaperStep, reusable, setWarm, warmKey } from "../lib/fabric-livy-warm.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AihubError } from "../lib/errors.js";
import { branchWhenNoWorkspaceLinked, FabricHttpError, guardEnv, inferEnv, type FabricClient, type FabricItem, type JobInstance } from "../lib/fabric.js";
import { MISSING_SETTING_EXIT } from "../lib/team-guide.js";
import { heartbeat } from "../lib/jobs.js";
import { refreshAfterCopy, refreshIfCopiedSince } from "../lib/fabric-sql-refresh.js";
import { DEFAULT_MAX_PARALLEL_QUERIES, inParallel } from "../lib/dataDiff.js";
import { isEndpointUnreachable, plannedRoute, rememberEndpointUnreachable, splitStatements, sqlRouteSetting, toSparkSql } from "../lib/fabric-sql-route.js";
import { causeOfChain, classifyError, NO_DETAIL, type Cause, codeRefusals, errorsOnly, failedCell, MAX_TAIL_LINES, parseSqlHost, rememberRun, searchLines, SPARK_VIEWS, sparkExecutor, sparkJob, sparkSql, sparkStage, sparkTask, sqlGuard, stagesSummary, tailLines, branchWorkspace, sqlNoDeleteGuard, pysparkDeleteRefusals, branchWorkspaceNames, isFeatureBranch, type SparkView } from "../lib/fabric-diag.js";
import { COMMANDS, findProfiles, findProjects, jobDefinition, projectFiles, readRunResults, logTail, safeProjectDir, scaffoldFiles, setHash, writeScaffold, routeOf, MAX_FILES } from "../lib/fabric-dbt.js";
import { durationText, extractStack, oneLine, parseUtc, toTable } from "../lib/fabric-ops.js";
import { redact } from "../lib/fabric-redact.js";
import { clampLines, errorExcerpt, WINDOW_BYTES } from "../lib/fabric-digest.js";
import { driverLog } from "../lib/fabric-logs.js";
import { isDroppedConnection, powershellSqlQuery } from "../lib/fabric-sql-fallback.js";
import { readKeyVaultSecret } from "../lib/fabric-auth.js";
import { dryRun, emit, itemArg, makeClient, need, target, where, type Setup, type Target } from "./fabric.js";
import { slim } from "./fabric-api.js";
import { ADO_PARALLEL, pool } from "../lib/pool.js";

const SEG: Record<string, string> = { Notebook: "notebooks", SparkJobDefinition: "sparkJobDefinitions", Lakehouse: "lakehouses" };
const segOf = (item: FabricItem) => {
  const s = SEG[item.type];
  if (!s) throw new AihubError(`${item.type} '${item.displayName}' has no Spark sessions (Notebook, SparkJobDefinition or Lakehouse)`);
  return s;
};
const isNum = (s: unknown) => typeof s === "string" && /^\d+$/.test(s);
const num = (s: Setup, key: string, d: number) => (s.v[key] === undefined ? d : Number(s.v[key]));
const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---- Spark monitoring --------------------------------------------------------------------------------------------

interface Session {
  livyId: string;
  sparkApplicationId?: string;
  state?: string;
  jobInstanceId?: string;
  itemName?: string;
  [k: string]: unknown;
}

async function findSession(client: FabricClient, wsId: string, item: FabricItem, want: { livy?: string; job?: string }): Promise<Session> {
  const all = await client.list<Session>(`/workspaces/${wsId}/${segOf(item)}/${item.id}/livySessions`);
  const hit = want.livy ? all.find((x) => x.livyId?.toLowerCase() === want.livy!.toLowerCase()) : want.job ? all.find((x) => String(x.jobInstanceId ?? "").toLowerCase() === want.job!.toLowerCase()) : all.sort((a, b) => String(b.submittedDateTime ?? b.startDateTime ?? "").localeCompare(String(a.submittedDateTime ?? a.startDateTime ?? "")))[0];
  if (!hit) throw new AihubError(want.livy || want.job ? `no Spark session ${want.livy ? `with id ${want.livy}` : `for job ${want.job}`} on ${item.displayName}; list them with: aihub fabric spark sessions --item ${item.displayName}` : `${item.displayName} has no Spark sessions`);
  return hit;
}

export const CAPACITY_HINT = (ws: string) => `the capacity is full (a trial capacity runs one Spark session at a time): free it with: aihub fabric spark stop --workspace ${ws} --all-mine --dry-run`;

/** Object id (`oid`) of the signed-in identity, read from the unverified Fabric token; undefined for an opaque token. */
function oidOf(token: string): string | undefined {
  try {
    return JSON.parse(Buffer.from(token.replace(/^Bearer /, "").split(".")[1], "base64url").toString("utf8")).oid;
  } catch {
    return undefined;
  }
}

const ENDED = /^(dead|killed|error|failed|cancelled|canceled|succeeded|success|completed|stopped|shutting_down|notstarted)$/i;

/** `aihub fabric spark stop`: closes idle or stuck Spark sessions that block the capacity (Livy API session: DELETE; notebook session: cancel its job). Dev/feature workspaces only. */
async function sparkStop(s: Setup, client: FabricClient): Promise<void> {
  const t = await target(s, client, true);
  const one = s.v.session as string | undefined;
  if (!one && !s.v["all-mine"]) throw new AihubError("usage: aihub fabric spark stop --workspace W (--session <livyId> | --all-mine) [--dry-run] [--yes]");
  const all = await client.list<Session>(`/workspaces/${t.id}/spark/livySessions`);
  // --all-mine: only sessions the signed-in identity submitted (oid of the Fabric token; an opaque token cannot tell, then every active session counts)
  const me = one ? undefined : oidOf(await client.identity!.token("fabric"));
  const pick = one ? all.filter((x) => x.livyId?.toLowerCase() === one.toLowerCase()) : all.filter((x) => !ENDED.test(String(x.state ?? "")) && (!me || String((x as any).submitter?.id ?? "").toLowerCase() === me.toLowerCase()));
  if (!pick.length) {
    if (one) throw new AihubError(`no Spark session ${one} in ${where(t)}; list them with: aihub fabric spark sessions --workspace ${t.ws.name}`);
    return emit(s, { stopped: [] }, `no active Spark session in ${where(t)}`);
  }
  // the monitoring API names the item in `item.itemId` and writes the type in lower case ("lakehouse"); a Lakehouse Livy API session reports its own id as job id
  const itemOf = (x: Session) => String((x.item as { itemId?: string } | undefined)?.itemId ?? x.itemId);
  const isLivy = (x: Session) => String(x.itemType).toLowerCase() === "lakehouse" || !x.jobInstanceId;
  const how = (x: Session) => (isLivy(x) ? "close the Livy session" : "cancel the job");
  const plan = pick.map((x) => `${how(x)} ${x.livyId} (${String(x.state ?? "?")}, ${String(x.itemName ?? x.itemId ?? "?")}) in ${where(t)}`);
  if (s.v["dry-run"]) return dryRun(s, plan);
  if (!one && !s.v.yes) throw new AihubError(`--all-mine stops ${pick.length} session(s) in ${where(t)}; add --yes after checking with --dry-run`);
  const stopped: string[] = [];
  const failed: string[] = [];
  for (const x of pick) {
    try {
      if (isLivy(x)) await client.request("DELETE", `/workspaces/${t.id}/${String(x.itemType).toLowerCase() === "notebook" ? "notebooks" : "lakehouses"}/${itemOf(x)}/livyapi/versions/2023-12-01/sessions/${x.livyId}`);
      else await client.cancelJob(t.id, itemOf(x), x.jobInstanceId!);
      stopped.push(x.livyId);
    } catch (e) {
      failed.push(`${x.livyId}: ${(e as Error).message}`);
    }
  }
  emit(s, { stopped, failed }, `stopped ${stopped.length} Spark session(s) in ${where(t)}${failed.length ? `; failed: ${failed.join("; ")}` : ""}`);
  if (failed.length) throw new AihubError(`${failed.length} Spark session(s) could not be stopped`);
}

/** `aihub fabric spark sessions|app|logs|stop`: Spark sessions of a workspace or item, application views, driver/executor/Livy logs. */
export async function sparkCmd(s: Setup, sub: string | undefined): Promise<void> {
  const client = makeClient(s.ctx, s.v);
  if (sub === "stop") return sparkStop(s, client);
  const t = await target(s, client, false);
  if (sub === "sessions") {
    const item = s.v.item ? await itemArg(s, client, t.id) : undefined;
    const path = item ? `/workspaces/${t.id}/${segOf(item)}/${item.id}/livySessions` : `/workspaces/${t.id}/spark/livySessions`;
    const state = (s.v.state as string | undefined)?.toLowerCase();
    let rows = await client.list<Session>(path);
    if (state) rows = rows.filter((x) => String(x.state ?? "").toLowerCase() === state);
    rows = rows.slice(0, num(s, "top", 20));
    return emit(s, rows, rows.length ? [`${rows.length} Spark session(s) in ${where(t)}`, toTable([["livy", "state", "item", "application", "job"], ...rows.map((x) => [x.livyId, String(x.state ?? "-"), String(x.itemName ?? item?.displayName ?? "-"), x.sparkApplicationId ?? "-", x.jobInstanceId ?? "-"])])].join("\n") : "no Spark sessions");
  }
  const item = await itemArg(s, client, t.id);
  const session = await findSession(client, t.id, item, { livy: s.v.livy as string | undefined, job: s.v.job as string | undefined });
  const base = `/workspaces/${t.id}/${segOf(item)}/${item.id}/livySessions/${session.livyId}/applications`;
  const app = session.sparkApplicationId;
  if (sub === "app") {
    if (!app) throw new AihubError(`Spark session ${session.livyId} has no Spark application (yet)`);
    const view = ((s.v.view as string | undefined) ?? "application") as SparkView | "advice";
    if (![...SPARK_VIEWS, "advice"].includes(view)) throw new AihubError(`--view must be one of ${[...SPARK_VIEWS, "advice"].join(", ")}`);
    const at = "1"; // Spark application attempt used by the Fabric history server views
    const status = s.v.status as string | undefined;
    if (status && !/^[A-Za-z]{1,20}$/.test(status)) throw new AihubError("--status is one word such as failed");
    const full = !!s.v.full;
    const stage = s.v.stage as string | undefined;
    const get = async (p: string) => (await client.request("GET", `${base}/${app}/${p}`)).data;
    let data: any;
    let text: string;
    if (view === "application") {
      data = await get(at);
      text = JSON.stringify(slim(data), null, 1);
    } else if (view === "jobs") {
      const jobs = ((await get(`${at}/jobs${status ? `?status=${status.toLowerCase()}` : ""}`)) as any[]).map(sparkJob);
      data = jobs;
      text = `${jobs.length} job(s)\n${toTable([["job", "status", "tasks", "failed", "ms", "name"], ...jobs.slice(0, 50).map((j: any) => [j.jobId, j.status, j.numTasks, j.numFailedTasks, j.durationMs ?? "-", oneLine(j.name, 50)])])}`;
    } else if (view === "stages") {
      const stages = stage ? [await get(`${at}/stages/${stage}`)].flat() : ((await get(`${at}/stages${status ? `?status=${status.toLowerCase()}` : ""}`)) as any[]);
      data = stages.map((x: any) => sparkStage(x, full));
      text = `${stages.length} stage(s); worst first\n${stagesSummary(stages).join("\n")}`;
    } else if (view === "tasks") {
      if (!stage) throw new AihubError("--view tasks needs --stage <id> (view stages lists them)");
      const tasks = ((await get(`${at}/stages/${stage}/${num(s, "stage-attempt", 0)}/taskList?length=${Math.min(num(s, "top", 100), 1000)}${status ? `&status=${status.toUpperCase()}` : ""}`)) as any[]).map(sparkTask);
      data = tasks;
      text = `${tasks.length} task(s)\n${tasks.map((x: any) => `task ${x.taskId} ${x.status} executor ${x.executorId}${x.errorMessage ? `: ${oneLine(x.errorMessage, 200)}` : ""}`).join("\n")}`;
    } else if (view === "executors") {
      const ex = ((await get(`${at}/allexecutors`)) as any[]).map(sparkExecutor);
      data = ex;
      text = `${ex.length} executor(s)\n${toTable([["id", "active", "failed tasks", "gc ms", "container"], ...ex.map((x: any) => [x.id, x.isActive, x.failedTasks ?? 0, x.totalGCTime ?? "-", x.containerId ?? "-"])])}`;
    } else if (view === "sql") {
      const id = s.v["sql-id"] as string | undefined;
      const q = id ? await get(`${at}/sql/${id}?details=true&planDescription=true`) : await get(`${at}/sql?details=false&planDescription=${full}&offset=0&length=${Math.min(num(s, "top", 100), 1000)}`);
      data = Array.isArray(q) ? q.map((x: any) => sparkSql(x, full)) : sparkSql(q, true);
      text = JSON.stringify(slim(data), null, 1);
    } else if (view === "environment") {
      const e = await get(`${at}/environment`);
      data = { sparkProperties: (e.sparkProperties ?? []).map(([k, v]: [string, string]) => [k, /secret|password|token|key/i.test(k) ? "<redacted>" : v]), runtime: e.runtime };
      text = JSON.stringify(slim(data), null, 1);
    } else {
      data = await get(view);
      text = JSON.stringify(slim(data), null, 1);
    }
    return emit(s, { session: session.livyId, view, data }, `Spark session ${session.livyId} (${session.state ?? "?"}), view ${view}\n${text}`);
  }
  if (sub === "logs") return sparkLogs(s, client, t, item, session, base);
  throw new AihubError("usage: aihub fabric spark sessions|app|logs|stop --workspace W --item I [--livy ID|--job ID]");
}

/** Driver, executor, Livy or rolling driver log of a session, with tail/search/errors/cell windows. */
async function sparkLogs(s: Setup, client: FabricClient, t: Target, item: FabricItem, session: Session, base: string): Promise<void> {
  const type = ((s.v["log-type"] as string | undefined) ?? "driver").toLowerCase();
  const app = session.sparkApplicationId;
  const file = (s.v.file as string | undefined) ?? "stderr";
  // Fabric Spark monitoring API: Livy log https://learn.microsoft.com/en-us/fabric/data-engineering/livy-log,
  // driver log https://learn.microsoft.com/en-us/fabric/data-engineering/driver-log (paths below are those pages' URL patterns)
  let path: string;
  if (type === "livy") path = `${base}/none/logs?type=livy`;
  else {
    if (!app) throw new AihubError(`Spark session ${session.livyId} has no Spark application (yet)`);
    if (type === "driver") path = `${base}/${app}/logs?type=driver&fileName=${encodeURIComponent(file)}`;
    else if (type === "executor") path = `${base}/${app}/logs?type=executor&containerId=${encodeURIComponent(need(s.v, "container", "container id from spark app --view executors"))}&fileName=${encodeURIComponent(file)}`;
    else throw new AihubError("--log-type must be driver, executor or livy");
  }
  const r = await client.request("GET", path, undefined, { accept: "*/*" });
  let text = redact(r.text);
  const cell = failedCell(text);
  if (s.v.cell) {
    if (!cell) return emit(s, { cell: null }, "no failed notebook cell found in this log (the cell traceback is in the driver stdout: --file stdout)");
    return emit(s, { cell }, `failed cell ${cell.cell}, line ${cell.line}${cell.code ? `: ${cell.code}` : ""}\n${cell.exception ?? ""}`);
  }
  if (s.v.errors) text = errorsOnly(text);
  if (s.v.search) {
    const r2 = searchLines(text, s.v.search as string, num(s, "context", 2));
    const shown = clampLines(r2.matches.map((m) => `-- line ${m.line}\n${m.text}`).join("\n").split("\n"), WINDOW_BYTES, "narrow --search or add --out <file>");
    return emit(s, { ...r2, matches: r2.matches.slice(0, 50) }, `${r2.matches.length} match(es)${r2.truncated ? " (truncated)" : ""} in ${type} log ${file}\n${shown.join("\n")}`);
  }
  // the cause comes from the whole log; stdout and --json get a window: --tail N (default the last 60 lines), capped in bytes
  const cause = classifyError(text);
  const total = text.split("\n").length;
  const out = s.v.out as string | undefined;
  if (out) writeFileSync(out, text, "utf8");
  const more = out ? `the whole log (${total} lines) is in ${out}` : `the whole log (${total} lines): add --out <file>`;
  text = clampLines(tailLines(text, s.v.tail ? num(s, "tail", 100) : Math.min(60, MAX_TAIL_LINES)).split("\n"), WINDOW_BYTES, more).join("\n");
  emit(s, { session: session.livyId, type, file, cause, lines: total, text, ...(out ? { fullLog: out } : {}) }, `${type} log ${type === "livy" ? "" : file} of session ${session.livyId}${cause.kind !== "unknown" ? ` (likely cause: ${cause.kind}: ${cause.hint})` : ""}\n${text}${total > 60 && !s.v.tail ? `\n(last 60 of ${total} lines; ${more})` : out ? `\n(${more})` : ""}`);
}

/** A detached process that outlives this call (the warm-session reaper); its pid. */
function spawnDetached(cmd: string, args: string[]): number | undefined {
  const child = nodeSpawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true });
  child.unref();
  return child.pid;
}

// ---- Livy statements ----------------------------------------------------------------------------------------------------

/**
 * `aihub fabric livy run`: Spark SQL or PySpark statements in a Lakehouse (legacy FabricLivyClient). Several --code run one after the
 * other in ONE session (one session start); the session is closed after, or kept warm for the next call (fabric.livyKeepWarmSeconds).
 * `aihub fabric livy reap` is the detached helper that closes a warm session once it has been idle long enough.
 */
export async function livyCmd(s: Setup, sub: string | undefined): Promise<void> {
  if (sub === "reap") return livyReap(s);
  if (sub !== "run") throw new AihubError("usage: aihub fabric livy run --workspace W --lakehouse L --code <text> [--code <text> ...]|--code-file F [--kind sql|pyspark]");
  const client = makeClient(s.ctx, s.v);
  const codes = s.v.codeList ? (s.v.codeList as string[]) : s.v.code ? [s.v.code as string] : s.v["code-file"] ? [readFileSync(s.v["code-file"] as string, "utf8")] : [];
  if (!codes.length || codes.some((c) => !c.trim())) throw new AihubError("needs --code <text> or --code-file <file>");
  if (codes.some((c) => c.length > 20_000)) throw new AihubError("the code is longer than 20000 characters");
  const k = ((s.v.kind as string | undefined) ?? "sql").toLowerCase();
  const kind = ["sql", "sparksql", "spark_sql"].includes(k) ? "sql" : ["pyspark", "python"].includes(k) ? "pyspark" : undefined;
  if (!kind) throw new AihubError(`--kind must be sql or pyspark (got '${k.slice(0, 40)}')`);
  const t = await target(s, client, true);
  const lh = await client.resolveItem(t.id, need(s.v, "lakehouse", "name|id"), "Lakehouse");
  // ACC/PRD stays refused; an unknown workspace is a block the user can override for this run (--override)
  const refusals = codeRefusals(codes.join("\n"), { id: t.id, name: t.ws.name }, await client.workspaces()).filter((r) => !s.v.override || /ACC and PRD/.test(r));
  if (refusals.length) throw new AihubError(`Blocked before the run: ${refusals.join(" ")} Nothing was run.`);
  // removes no data or tables without the user's go: SQL through the no-delete guard, PySpark through the same rule as far as
  // code can be read; the user's override never reaches an ACC or PRD workspace
  const stage = inferEnv(t.ws.name);
  const override = !!s.v.override && stage !== "acc" && stage !== "prd";
  if (kind === "sql") codes.forEach((c, i) => (codes[i] = sqlNoDeleteGuard(c, override).sql));
  else {
    const del = override ? [] : codes.flatMap(pysparkDeleteRefusals);
    if (del.length) throw new AihubError(`Blocked: ${del[0]}. Nothing was run.`);
  }
  if (s.v["dry-run"]) return dryRun(s, codes.map((c) => `run a ${kind} statement in ${lh.displayName} (${where(t)}): ${oneLine(c, 80)}`));
  const max = num(s, "top", 100);
  const session = await openLivySession(s, client, t.id, lh.id, t.ws.name);
  const results: LivyResult[] = [];
  let threw = false;
  try {
    for (const c of codes) results.push(await session.run(c, kind, max));
  } catch (e) {
    threw = true;
    throw e;
  } finally {
    await session.close(threw);
  }
  const view = (r: LivyResult) => {
    const { ok, rows, ...rest } = r;
    return { ...rest, ...(r.columns ? { rows: rows.slice(0, max) } : {}) };
  };
  const text = (r: LivyResult) => `${r.ok ? "statement ok" : "statement failed"} (${kind}, session ${r.livyId}${session.reused ? ", warm" : ""})\n${r.ok ? (r.text ?? JSON.stringify(r.rows.slice(0, max))) : r.error}`;
  if (results.length === 1) emit(s, view(results[0]), text(results[0]));
  else emit(s, { session: session.sid, reused: session.reused, results: results.map(view) }, results.map((r, i) => `-- statement ${i + 1}: ${oneLine(codes[i], 80)}\n${text(r)}`).join("\n"));
  const bad = results.filter((r) => !r.ok).length;
  if (bad) throw new AihubError(results.length === 1 ? "the Spark statement failed (see above)" : `${bad} of ${results.length} statements failed (see above)`);
}

export interface LivyResult {
  ok: boolean;
  status: "ok" | "error";
  livyId: string;
  statementId: unknown;
  kind: string;
  progress: string[];
  columns?: { name: string; type: string }[];
  rows: unknown[];
  rowCount?: number;
  truncated?: boolean;
  text?: string;
  error?: string;
  sessionClosed: boolean;
}

export interface LivySession {
  sid: string;
  /** a warm session of an earlier call was used: no session start */
  reused: boolean;
  run(code: string, kind: "sql" | "pyspark", max: number): Promise<LivyResult>;
  /** closes the session, or keeps it warm for the next call (never after a failure of the session itself) */
  close(failed?: boolean): Promise<void>;
}

/**
 * A Livy session of a lakehouse for one or more statements: a warm one of an earlier call when it is idle and young enough, else a new
 * one (asked again when a trial capacity is still full: 430 right after the last session).
 */
export async function openLivySession(s: Setup, client: FabricClient, workspaceId: string, lakehouseId: string, workspaceName?: string): Promise<LivySession> {
  const base = `/workspaces/${workspaceId}/lakehouses/${lakehouseId}/livyapi/versions/2023-12-01/sessions`;
  const timeoutMs = num(s, "timeout", 300) * 1000;
  const poll = Number(s.ctx.env.AIHUB_POLL_MS ?? 3000);
  const env = s.ctx.env;
  // warm only in DEV and feature workspaces: in ACC and PRD a session is closed right after its statements
  const keepMs = workspaceName && inferEnv(workspaceName) !== "dev" ? 0 : keepWarmMs(s.team, env);
  const key = warmKey(workspaceId, lakehouseId);
  const progress: string[] = [];
  const now = () => (s.ctx.now ?? Date.now)();
  const state = async (sid: string) => ((await client.request("GET", `${base}/${sid}`)).data ?? {}) as any;
  const wait = async (read: () => Promise<string>, final: string[], deadline: number) => {
    let st = await read();
    while (!final.includes(st) && Date.now() < deadline) {
      if (progress.at(-1) !== st) progress.push(st);
      heartbeat(s.ctx, `livy: ${st}`);
      if (poll > 0) await new Promise((r) => setTimeout(r, poll));
      st = await read();
    }
    if (progress.at(-1) !== st) progress.push(st);
    return st;
  };
  let sid = "";
  let reused = false;
  let started = now();
  const warm = getWarm(env, key);
  if (warm && reusable(warm, keepMs, now())) {
    const st = String((await state(warm.sessionId).catch(() => ({}))).state ?? "").toLowerCase();
    if (st === "idle" || st === "busy") {
      sid = warm.sessionId;
      reused = true;
      started = warm.started;
      // claimed: a reaper that wakes now sees a fresh use
      setWarm(env, key, { ...warm, lastUsed: now() });
    }
  }
  if (!sid) {
    if (warm) setWarm(env, key, undefined);
    for (let attempt = 0; ; attempt++) {
      const created = await client.request("POST", base, { name: `aihub-${Date.now()}`, conf: {} });
      sid = (created.data?.id as string | undefined) ?? "";
      if (!sid) throw new AihubError("Fabric started no Livy session (no id)");
      const first = await state(sid);
      const why = String(first?.fabricSessionStateInfo?.errorMessage ?? "");
      const full = /TooManyRequestsForCapacity|\b430\b/.test(why) && ["dead", "error", "killed"].includes(String(first?.state ?? "").toLowerCase());
      if (!full) break;
      await client.request("DELETE", `${base}/${sid}`).catch(() => undefined);
      if (attempt >= 2) throw new AihubError(`the Spark session could not start: ${CAPACITY_HINT(s.v.workspace ? String((s.v.workspace as string[])[0]) : "<workspace>")}. Nothing was run.`);
      progress.push("capacity full, asked again");
      if (poll > 0) await new Promise((r) => setTimeout(r, 15_000 * (attempt + 1)));
    }
    const st = await wait(async () => String((await state(sid)).state ?? "unknown").toLowerCase(), ["idle", "busy", "error", "dead", "killed"], Date.now() + timeoutMs);
    if (!["idle", "busy"].includes(st)) {
      const info = String((await state(sid).catch(() => ({})))?.fabricSessionStateInfo?.errorMessage ?? "");
      await client.request("DELETE", `${base}/${sid}`).catch(() => undefined);
      throw new AihubError(`the Spark session ended as '${st}' before the statement could run${info ? ` (${oneLine(redact(info), 200)})` : ""}; the session was closed`);
    }
  }
  let broken = false;
  return {
    sid,
    reused,
    async run(code, kind, max) {
      const sub2 = await client.request("POST", `${base}/${sid}/statements`, { code, kind });
      const stmt = sub2.data?.id;
      if (stmt === undefined) {
        broken = true;
        throw new AihubError("Fabric accepted no Livy statement (no id)");
      }
      let last: any = {};
      const sst = await wait(async () => {
        last = (await client.request("GET", `${base}/${sid}/statements/${stmt}`)).data;
        return String(last.state ?? "unknown");
      }, ["available", "error", "cancelled"], Date.now() + timeoutMs);
      if (!["available", "error", "cancelled"].includes(sst)) {
        broken = true;
        throw new AihubError(`the statement did not finish in ${num(s, "timeout", 300)}s (state ${sst}); the session was closed`);
      }
      const out = last.output ?? {};
      const ok = sst === "available" && String(out.status ?? "ok").toLowerCase() === "ok";
      const table = out.data?.["application/json"];
      const rows: unknown[] = table?.data ?? [];
      const result: LivyResult = { ok, status: ok ? "ok" : "error", livyId: sid, statementId: stmt, kind, progress: [...progress], rows, sessionClosed: keepMs === 0 };
      if (!ok) result.error = redact([out.ename, out.evalue, (out.traceback ?? []).join("")].filter(Boolean).join("\n") || "Spark reported no details.").slice(0, 8000);
      if (table?.schema?.fields) Object.assign(result, { columns: table.schema.fields.map((f: any) => ({ name: f.name, type: typeof f.type === "string" ? f.type : JSON.stringify(f.type) })), rowCount: Math.min(rows.length, max), truncated: rows.length > max });
      if (out.data?.["text/plain"]) result.text = redact(String(out.data["text/plain"])).slice(0, 8000);
      return result;
    },
    async close(failed) {
      if (keepMs > 0 && !failed && !broken && now() - started < MAX_WARM_LIFETIME_MS) {
        const prev = getWarm(env, key);
        const reaperPid = prev?.sessionId === sid && processAlive(prev.reaperPid) ? prev.reaperPid : startReaper(s, workspaceId, lakehouseId, sid, keepMs);
        setWarm(env, key, { sessionId: sid, lastUsed: now(), started, reaperPid });
        return;
      }
      setWarm(env, key, undefined);
      try {
        await client.request("DELETE", `${base}/${sid}`);
      } catch {
        /* closing is best effort; the session times out by itself */
      }
    },
  };
}

/** Starts the detached reaper of a warm session; its pid (undefined when started through the test hook). */
function startReaper(s: Setup, workspaceId: string, lakehouseId: string, sid: string, keepMs: number): number | undefined {
  const args = ["fabric", "livy", "reap", "--workspace", workspaceId, "--lakehouse", lakehouseId, "--session", sid, "--keep-ms", String(keepMs)];
  if (s.ctx.spawnReaper) {
    s.ctx.spawnReaper(args);
    return undefined;
  }
  // never a detached process from a test run
  if (process.env.VITEST) return undefined;
  try {
    const child = spawnDetached(process.execPath, [process.argv[1], ...args]);
    return child;
  } catch {
    return undefined;
  }
}

/** `aihub fabric livy reap`: waits until the warm session has been idle for --keep-ms (or an hour old), then closes it. */
async function livyReap(s: Setup): Promise<void> {
  const ws = (s.v.workspace as string[] | undefined)?.[0];
  if (!ws) throw new AihubError("needs --workspace <workspace id>");
  const lakehouseId = need(s.v, "lakehouse", "lakehouse id");
  const sid = need(s.v, "session", "session id");
  const keepMs = Math.max(1000, Number(s.v["keep-ms"] ?? 120_000));
  const client = makeClient(s.ctx, s.v);
  const key = warmKey(ws, lakehouseId);
  const now = () => (s.ctx.now ?? Date.now)();
  const sleep = (ms: number) => (Number(s.ctx.env.AIHUB_POLL_MS ?? 3000) > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());
  for (let i = 0; i < 1000; i++) {
    const step = reaperStep(getWarm(s.ctx.env, key), sid, keepMs, now());
    if (step.close) {
      setWarm(s.ctx.env, key, undefined);
      await client.request("DELETE", `/workspaces/${ws}/lakehouses/${lakehouseId}/livyapi/versions/2023-12-01/sessions/${sid}`).catch(() => undefined);
      return;
    }
    if (step.done) return;
    await sleep(step.waitMs);
  }
}

/** One statement in a Livy session of a lakehouse (a warm one when there is one); shared by `sql`. */
export async function runLivyStatement(s: Setup, client: FabricClient, workspaceId: string, lakehouseId: string, code: string, kind: "sql" | "pyspark", max: number): Promise<LivyResult> {
  const session = await openLivySession(s, client, workspaceId, lakehouseId);
  let r: LivyResult | undefined;
  try {
    r = await session.run(code, kind, max);
    return r;
  } finally {
    await session.close(!r);
  }
}

// ---- failure follow: root cause chain pipeline -> notebook -> Spark -------------------------------------------------------

export interface Link {
  level: number;
  kind: string;
  name: string;
  status?: string;
  error?: string;
  detail?: string;
  /** the cause this link found in its own log (the Spark driver log); the chain's cause reads it instead of `detail` */
  cause?: Cause;
}

export async function activityRuns(client: FabricClient, wsId: string, runId: string, job?: { start?: string; end?: string }): Promise<any[]> {
  const day = 86_400_000;
  const after = new Date((parseUtc(job?.start) || Date.now()) - day).toISOString();
  const before = new Date((parseUtc(job?.end) || Date.now()) + day).toISOString();
  const r = await client.request("POST", `/workspaces/${wsId}/datapipelines/pipelineruns/${runId}/queryactivityruns`, { filters: [], orderBy: [{ orderBy: "ActivityRunStart", order: "ASC" }], lastUpdatedAfter: after, lastUpdatedBefore: before });
  return Array.isArray(r.data) ? r.data : (r.data.value ?? r.data.data ?? []);
}

/** The deepest failure of a run: pipeline activities (nested pipelines too), then the notebook's Spark session log. */
export async function rootCause(client: FabricClient, wsId: string, item: FabricItem, job: JobInstance, links: Link[] = [], level = 0): Promise<Link[]> {
  const head = `${item.type} ${item.displayName} run ${job.id}`;
  links.push({ level, kind: item.type, name: item.displayName, status: job.status, error: oneLine(job.failureReason?.message, 300), detail: head });
  if (level > 5) return links;
  if (item.type === "DataPipeline") await pipelineLinks(client, wsId, job.id, job, links, level + 1);
  else if (item.type === "Notebook" || item.type === "SparkJobDefinition") await sparkLinks(client, wsId, item, job.id, links, level + 1);
  return links;
}

async function pipelineLinks(client: FabricClient, wsId: string, runId: string, job: { start?: string; end?: string; startTimeUtc?: string; endTimeUtc?: string }, links: Link[], level: number): Promise<void> {
  if (level > 6) return;
  let runs: any[];
  try {
    runs = await activityRuns(client, wsId, runId, { start: job.startTimeUtc ?? job.start, end: job.endTimeUtc ?? job.end });
  } catch (e) {
    links.push({ level, kind: "activity runs", name: "-", error: `not available (${e instanceof FabricHttpError ? `HTTP ${e.status}` : (e as Error).message})` });
    return;
  }
  for (const a of runs.filter((x) => /fail/i.test(String(x.status)))) {
    const err = a.error ? `${a.error.errorCode ?? ""}: ${oneLine(a.error.message, 400)}`.replace(/^: /, "") : "";
    links.push({ level, kind: `activity ${a.activityType ?? ""}`.trim(), name: a.activityName ?? "?", status: a.status, error: err });
    const out = a.output ?? {};
    const child = /pipeline/i.test(String(a.activityType)) ? (out.pipelineRunId ?? out.runId) : undefined;
    if (typeof child === "string" && guid.test(child)) await pipelineLinks(client, wsId, child, {}, links, level + 1);
    const nbId = a.input?.notebookId;
    if (/notebook/i.test(String(a.activityType)) && typeof nbId === "string" && guid.test(nbId)) {
      const wid = typeof a.input?.workspaceId === "string" && guid.test(a.input.workspaceId) ? a.input.workspaceId : wsId;
      const nbRun = [out.runId, out.jobInstanceId, out.sessionId].find((x) => typeof x === "string" && guid.test(x));
      await sparkLinks(client, wid, { id: nbId, displayName: String(a.activityName), type: "Notebook" }, nbRun, links, level + 1, { start: a.activityRunStart, end: a.activityRunEnd });
    }
  }
}

async function sparkLinks(client: FabricClient, wsId: string, item: FabricItem, jobId: string | undefined, links: Link[], level: number, window?: { start?: string; end?: string }): Promise<void> {
  try {
    const sessions = await client.list<Session>(`/workspaces/${wsId}/${segOf(item)}/${item.id}/livySessions`);
    let sess = jobId ? sessions.find((x) => String(x.jobInstanceId ?? "").toLowerCase() === jobId.toLowerCase()) : undefined;
    if (!sess && window?.start) {
      const t0 = parseUtc(window.start) - 60_000;
      sess = sessions.filter((x) => parseUtc(String(x.startDateTime ?? x.submittedDateTime)) >= t0).sort((a, b) => String(a.startDateTime).localeCompare(String(b.startDateTime)))[0];
    }
    if (!sess) {
      links.push({ level, kind: "spark session", name: item.displayName, error: "no Spark session found for this run" });
      return;
    }
    const base = `/workspaces/${wsId}/${segOf(item)}/${item.id}/livySessions/${sess.livyId}/applications`;
    let text = "";
    const missing: string[] = [];
    if (sess.sparkApplicationId) {
      for (const f of ["stdout", "stderr"]) {
        try {
          text += `\n${await driverLog(client, `${base}/${sess.sparkApplicationId}/logs?type=driver&fileName=${f}`)}`;
          // the notebook traceback is in stdout: the large stderr (often close to a megabyte) is read only when stdout has no failed cell
          if (f === "stdout" && failedCell(text)) break;
        } catch (e) {
          if (e instanceof FabricHttpError && e.status === 401) throw e;
          missing.push(`${f} ${e instanceof FabricHttpError ? `HTTP ${e.status}` : "error"}`);
        }
      }
    }
    text = redact(text);
    const cell = failedCell(text);
    const stack = errorExcerpt(text.split("\n"), 8).map((l) => l.trim()).join(" | ");
    const cause = classifyError(`${cell?.exception ?? ""} ${stack}`);
    // nothing to show: say why in one line instead of an empty link (a 404 on both files: Fabric did not return the driver log)
    const none = !cell && !stack ? (missing.length === 2 ? `no exception found: Fabric did not return the driver log (${missing.join(", ")}); open the run in the Fabric Monitoring hub, or run it again with --wait` : "no exception found in the driver log") : "";
    links.push({
      level,
      kind: "spark session",
      name: `${item.displayName} (${sess.livyId}, ${sess.state ?? "?"})`,
      error: cell ? `cell ${cell.cell} line ${cell.line}: ${cell.code ?? ""} -> ${cell.exception ?? ""}` : stack ? oneLine(stack, 300) : none,
      detail: cause.kind === "unknown" ? undefined : `likely cause ${cause.kind}: ${cause.hint}`,
      ...(cause.kind === "unknown" ? {} : { cause }),
    });
  } catch (e) {
    links.push({ level, kind: "spark session", name: item.displayName, error: `not available (${e instanceof FabricHttpError ? `HTTP ${e.status}` : (e as Error).message})` });
  }
}

/** The chain as indented lines (`from` drops the first links, e.g. the job a caller printed already), then the likely cause. */
export function formatChain(chain: Link[], from = 0): string[] {
  const lines = chain.slice(from).map((l) => `${"  ".repeat(Math.max(0, l.level - from))}${l.kind} ${l.name}${l.status ? ` [${l.status}]` : ""}${l.error ? `: ${l.error}` : ""}${l.detail && l.level > 0 ? ` (${l.detail})` : ""}`);
  // "unknown" says nothing the chain does not say already
  const c = causeOfChain(chain);
  if (chain.some((l) => l.error) && c.kind !== "unknown") lines.push(`likely cause: ${c.kind}: ${c.hint}`);
  // Fabric kept no reason: say that the cause is not known, so nobody reads one into the lines above
  else if (chain.some((l) => l.error && NO_DETAIL.test(l.error))) lines.push("cause: unknown: Fabric gave no error detail for this run (say so; do not guess a cause)");
  return lines;
}

/** Without --workspace, the per-branch workspace of the current branch ("<prefix> <branch label>"): sets s.v.workspace. */
export async function resolveBranchWorkspace(s: Setup, client: FabricClient): Promise<void> {
  if (s.v.workspace || !s.branch) return;
  const prefixes = [...(s.prefixes ?? [])];
  const all = await client.workspaces();
  let w = branchWorkspace(all, s.branch, prefixes, (x) => x.displayName);
  // no workspace linked to this branch: the workspace of the team's integration test branch (never a reason to skip Fabric)
  const fallback = branchWhenNoWorkspaceLinked(s.team);
  if (!w && fallback && fallback !== s.branch) {
    w = branchWorkspace(all, fallback, prefixes, (x) => x.displayName);
    if (w) s.ctx.err(`note: no workspace linked to ${s.branch}: using ${w.displayName}, the workspace of ${fallback} (team.yaml fabric.branchWhenNoWorkspaceLinked)`);
  }
  if (!w) throw new AihubError(`no single workspace named '${prefixes[0] ?? "<prefix>"} ${s.branch.split("/").pop()}' for branch ${s.branch}; pass --workspace, or set fabric.branchWorkspacePrefixes in team.yaml${fallback ? "" : NO_WORKSPACE_HINT}`);
  s.v.workspace = [w.displayName];
}

/** Said once when team.yaml has no fallback branch: how to make "no workspace linked" use the integration test branch for good. */
export const NO_WORKSPACE_HINT = "; to use the integration test branch's workspace whenever none is linked: aihub team set fabric.branchWhenNoWorkspaceLinked feature/integration_test";

/**
 * `aihub fabric branch-workspace [--branch B] [--names-only] [--json]`: the workspace of a feature branch, the one rule other tools ask
 * (Fabric Workbench, PyCharm Git). status: found (id, name), none (no workspace has one of the names), ambiguous, skip (not a feature
 * branch: main, staging), unconfigured (team.yaml has no fabric.branchWorkspacePrefixes and no repositories). `--names-only` makes no
 * Fabric call: it only says which names the workspace may have. Exact names only, never a prefix match; nothing is cached here.
 */
export async function branchWorkspaceCmd(s: Setup): Promise<void> {
  const branch = s.branch ?? "";
  const prefixes = [...new Set((s.prefixes ?? []).map((p) => p.trim()).filter(Boolean))];
  const names = isFeatureBranch(branch) ? branchWorkspaceNames(branch, prefixes) : [];
  const base = { branch, prefixes, names };
  if (!isFeatureBranch(branch)) return emit(s, { ...base, status: "skip" }, `${branch || "no branch"}: not a feature branch, no Fabric workspace of its own`);
  if (!names.length) return emit(s, { ...base, status: "unconfigured" }, "no names for branch workspaces: set fabric.branchWorkspacePrefixes in team.yaml");
  if (s.v["names-only"]) return emit(s, { ...base, status: "names" }, names.join(String.fromCharCode(10)));
  const client = makeClient(s.ctx, s.v);
  const list = await client.workspaces();
  const named = (n: string) => list.filter((w) => normalized(w.displayName) === normalized(n)).length;
  const w = branchWorkspace(list, branch, prefixes, (x) => x.displayName);
  if (w) return emit(s, { ...base, status: "found", id: w.id, name: w.displayName }, `${w.displayName} (${w.id})`);
  if (names.some((n) => named(n) > 1)) return emit(s, { ...base, status: "ambiguous" }, `several workspaces are named ${names.map((n) => `'${n}'`).join(" or ")}; rename one in Fabric`);
  emit(s, { ...base, status: "none" }, `no workspace is named ${names.map((n) => `'${n}'`).join(" or ")}`);
}

const normalized = (x: string) => x.toLowerCase().replace(/[^a-z0-9]/g, "");

/** `aihub fabric failures`: newest failed (and active) runs of a branch's workspace, with the root cause chain. */
export async function failuresCmd(s: Setup): Promise<void> {
  const client = makeClient(s.ctx, s.v);
  let t: Target;
  // --since-green is about a CD-filled workspace: without --workspace the environment's, not the branch's
  const picked = s.v["since-green"] ? await (await import("./fabric-since-green.js")).environmentWorkspace(s, client) : undefined;
  await resolveBranchWorkspace(s, client);
  t = await target(s, client, false);
  // --item: only that item's runs ("why did the last run of notebook X fail")
  const items = s.v.item ? [await itemArg(s, client, t.id)] : (await client.items(t.id)).filter((i) => ["DataPipeline", "Notebook"].includes(i.type)).slice(0, 50);
  const rows: { item: FabricItem; job: JobInstance }[] = [];
  // every run per item, kept for --since-green (the last green run comes from the same list)
  const all = new Map<string, JobInstance[]>();
  // the runs of the items ADO_PARALLEL at a time (Fabric backs off on 429 itself); the rows keep the order of the items
  const perItem = await pool(items, ADO_PARALLEL, async (it) => {
    try {
      return await client.jobs(t.id, it.id);
    } catch (e) {
      if (e instanceof FabricHttpError && e.status === 401) throw e;
      return undefined;
    }
  });
  items.forEach((it, i) => {
    const jobs = perItem[i];
    if (!jobs) return;
    all.set(it.id, jobs);
    for (const j of jobs) if (["Failed", "InProgress", "NotStarted"].includes(j.status)) rows.push({ item: it, job: j });
  });
  rows.sort((a, b) => String(b.job.startTimeUtc).localeCompare(String(a.job.startTimeUtc)));
  for (const r of rows) rememberRun(s.ctx.env, r.job.id, { workspaceId: t.id, workspaceName: t.ws.name, itemId: r.item.id, itemName: r.item.displayName, itemType: r.item.type });
  const failed = rows.filter((r) => r.job.status === "Failed");
  const active = rows.filter((r) => r.job.status !== "Failed");
  const lines = [...(picked ? [picked] : []), `${failed.length} failed and ${active.length} active run(s) in ${where(t)}`];
  if (rows.length) lines.push(toTable([["started", "item", "status", "job", "first error"], ...rows.slice(0, 15).map((r) => [r.job.startTimeUtc ?? "-", r.item.displayName, r.job.status, r.job.id, oneLine(r.job.failureReason?.message, 80) || "-"])]));
  let chain: Link[] = [];
  if (failed[0]) {
    chain = await rootCause(client, t.id, failed[0].item, failed[0].job);
    lines.push(`root cause chain of the newest failure (${failed[0].item.displayName}):`, ...formatChain(chain));
    lines.push(`details: aihub fabric logs --workspace ${t.ws.name} --item ${failed[0].item.displayName} --job ${failed[0].job.id}`);
    // the work error log: seen before? then its known cause and fix come right under the chain
    const deepest = [...chain].reverse().find((l) => l.error)?.error ?? failed[0].job.failureReason?.message;
    if (deepest) lines.push(...(await (await import("../lib/workErrors.js")).noteWorkErrors(s.ctx, [{ source: failed[0].item.type === "Notebook" ? "notebook" : "fabric-job", message: deepest, branch: s.branch || undefined, ref: `job ${failed[0].job.id}` }])));
  }
  let sinceGreen: unknown;
  if (s.v["since-green"]) {
    if (failed[0]) {
      const sg = await (await import("./fabric-since-green.js")).sinceGreen(s, client, t, failed[0], all.get(failed[0].item.id) ?? [], chain);
      lines.push("", ...sg.lines);
      sinceGreen = sg.data;
    } else lines.push("", "since green: no failed run, nothing to compare");
  }
  emit(s, { workspace: t.ws.name, failed: failed.map((r) => ({ item: r.item.displayName, job: r.job.id })), active: active.length, chain, ...(s.v["since-green"] ? { sinceGreen: sinceGreen ?? null } : {}) }, lines.join("\n"));
}

// ---- SQL (read-only) ----------------------------------------------------------------------------------------------------------

async function tediousQuery(ep: { host: string; port: number; database: string }, query: string, maxRows: number, timeoutSeconds: number, token: string, readOnly = true) {
  const { Connection, Request } = await import("tedious");
  return new Promise<{ columns: string[]; rows: unknown[][]; rowsAffected?: number }>((resolve, reject) => {
    const conn = new Connection({
      server: ep.host,
      authentication: { type: "azure-active-directory-access-token", options: { token } },
      options: { port: ep.port, database: ep.database, encrypt: true, trustServerCertificate: false, readOnlyIntent: readOnly, requestTimeout: timeoutSeconds * 1000, connectTimeout: 30_000, rowCollectionOnRequestCompletion: false },
    });
    const rows: unknown[][] = [];
    let columns: string[] = [];
    // Without an "error" listener a dropped socket is an unhandled event and kills the process with a stack trace (found by the live Fabric check).
    conn.on("error", (err) => reject(new AihubError(`the SQL connection failed: ${redact(err.message)} (host ${ep.host}:${ep.port}; a firewall, VPN or private link can block port ${ep.port})`)));
    conn.on("connect", (err) => {
      if (err) return reject(new AihubError(`could not connect to the SQL endpoint: ${redact(err.message)}`));
      const req = new Request(query, (e, rowCount) => {
        conn.close();
        if (e) reject(new AihubError(`the query failed: ${redact(e.message).slice(0, 400)}`));
        else resolve({ columns, rows, ...(readOnly ? {} : { rowsAffected: rowCount }) });
      });
      req.on("columnMetadata", (cols) => {
        columns = (Array.isArray(cols) ? cols : Object.values(cols)).map((c: any) => c.colName);
      });
      req.on("row", (cols: any) => {
        if (rows.length <= maxRows) rows.push((Array.isArray(cols) ? cols : Object.values(cols)).map((c: any) => (c.value instanceof Date ? c.value.toISOString() : c.value)));
      });
      conn.execSql(req);
    });
    conn.connect();
  });
}

/**
 * `aihub fabric sql`: read-only SELECT/WITH queries against a Warehouse or Lakehouse (legacy FabricSqlClient). Several --query (or a
 * --query-file with statements separated by ";") run in one call: through the SQL endpoint at most 15 at a time, through Livy one
 * after the other in ONE session. The route is `fabric.sqlRoute` (team.yaml) or AIHUB_FABRIC_SQL_ROUTE (lib/fabric-sql-route.ts): the
 * SQL endpoint, Livy (Spark SQL in the lakehouse, over HTTPS) or auto: the endpoint first and Livy when the endpoint cannot be reached
 * from this PC (remembered 12 hours).
 */
export async function sqlCmd(s: Setup): Promise<void> {
  // statements may read, add and change data, never remove it (lib/fabric-diag.ts sqlNoDeleteGuard)
  const raw = s.v.queryList ? (s.v.queryList as string[]) : s.v.query ? [s.v.query as string] : s.v["query-file"] ? splitStatements(readFileSync(s.v["query-file"] as string, "utf8")) : [];
  const guarded = (raw.length ? raw : [""]).map((q) => sqlNoDeleteGuard(q, !!s.v.override));
  const queries = guarded.map((g) => g.sql);
  const writes = guarded.some((g) => g.writes);
  const client = makeClient(s.ctx, s.v);
  const t = await target(s, client, false);
  // a statement that changes data in ACC or PRD: the facts first, then the user's yes (also when reading there was confirmed before)
  const stage = inferEnv(t.ws.name);
  // the user's override never reaches ACC/PRD: there a statement that removes data stays refused
  if (s.v.override && (stage === "acc" || stage === "prd")) {
    try {
      raw.forEach((q) => sqlNoDeleteGuard(q));
    } catch {
      throw new AihubError(`Refused: '${t.ws.name}' is ${stage.toUpperCase()}; removing data there is never done, also not with --override. Nothing was run.`);
    }
  }
  if (writes && stage !== "dev" && !s.v.yes)
    throw new ConfirmNeeded(
      `Confirm first: ${guarded.filter((g) => g.writes).length} statement(s) change data in '${t.ws.name}' (${stage.toUpperCase()}): ${guarded.filter((g) => g.writes).map((g) => oneLine(g.sql, 80)).join(" | ")}. Nothing removes data (that is refused anyway). Ask the user; after a yes run the same command with --yes. Nothing was run.`,
    );
  // a Lakehouse always has a SQLEndpoint item with the same name: without --type look for the Lakehouse, then the Warehouse
  const it = s.v.type ? await itemArg(s, client, t.id) : await client.resolveItem(t.id, need(s.v, "item", "name|id"), "Lakehouse").catch(() => client.resolveItem(t.id, need(s.v, "item", "name|id"), "Warehouse")).catch(() => itemArg(s, client, t.id));
  const route = it.type === "Warehouse" ? "warehouses" : it.type === "Lakehouse" ? "lakehouses" : undefined;
  if (!route) throw new AihubError(`${it.type} '${it.displayName}' has no SQL endpoint (Warehouse or Lakehouse)`);
  const max = Math.min(num(s, "top", 100), 5000);
  const setting = sqlRouteSetting(s.team, s.ctx.env);
  const now = (s.ctx.now ?? Date.now)();
  const lakehouse = it.type === "Lakehouse";
  // the SQL endpoint of a lakehouse is read-only: a lakehouse is changed through Livy (Spark SQL)
  const planned = writes && lakehouse ? "livy" : plannedRoute(setting, s.ctx.env, now);
  const why = writes && lakehouse ? "a lakehouse is changed through Spark (its SQL endpoint is read-only)" : setting.route === "livy" ? `fabric.sqlRoute is livy (${setting.source})` : "the SQL endpoint was unreachable from this PC earlier (remembered 12 hours)";
  if (planned === "livy" && !lakehouse) throw warehouseNeedsEndpoint(it.displayName, why);
  if (planned === "livy") {
    if (s.v["dry-run"]) return dryRun(s, queries.map((q) => `read-only query on ${it.displayName} through Livy (${why}): ${oneLine(q, 100)}`));
    return sqlThroughLivy(s, client, t, it, queries, max, `used Livy: ${why}`, guarded.map((g) => g.writes));
  }
  // a Copy job wrote into this lakehouse after the last refresh of its SQL endpoint: refresh first, or the query misses the new rows
  const refreshedFirst = lakehouse && refreshAfterCopy(s.team) && !s.v["dry-run"] ? await refreshIfCopiedSince(client, t.id, t.ws.name, it, s.ctx.env).catch((e) => `SQL endpoint not refreshed: ${(e as Error).message.split(String.fromCharCode(10))[0].slice(0, 120)}`) : undefined;
  const props = ((await client.request("GET", `/workspaces/${t.id}/${route}/${it.id}`)).data as any).properties ?? {};
  const conn: string | undefined = it.type === "Warehouse" ? props.connectionString : props.sqlEndpointProperties?.connectionString;
  if (!conn) throw new AihubError(`${it.displayName} has no SQL connection string yet (the SQL endpoint may still be provisioning)`);
  const { host, port } = parseSqlHost(conn);
  const ep = { host, port, database: it.displayName };
  if (s.v["dry-run"]) return dryRun(s, queries.map((q) => `read-only query on ${it.displayName} (${host}): ${oneLine(q, 100)}`));
  const token = (await client.identity!.token("sql")).replace(/^Bearer /, "");
  // tedious first; when the endpoint drops its connection (seen on a lakehouse SQL endpoint) Windows retries the same read-only query through .NET SqlClient.
  const run =
    s.ctx.sql ??
    (async (...a: Parameters<typeof tediousQuery>): Promise<{ columns: string[]; rows: unknown[][]; rowsAffected?: number }> => {
      try {
        return await tediousQuery(...a);
      } catch (e) {
        if (process.platform !== "win32" || !isDroppedConnection((e as Error).message)) throw e;
        return await powershellSqlQuery(a[0], a[1], a[2], a[3], a[4]).catch((e2) => {
          throw new AihubError(`${(e as Error).message}; the .NET SqlClient fallback failed too: ${(e2 as Error).message}`);
        });
      }
    });
  // the first query alone: when the endpoint cannot be reached from this PC, all of them go through Livy
  const firstTry = await run(ep, queries[0], max, num(s, "timeout", 60), token, !guarded[0].writes).then(
    (r) => ({ r }),
    (e: Error) => ({ e }),
  );
  if ("e" in firstTry) {
    const msg = firstTry.e.message;
    if (planned === "endpoint-then-livy" && isEndpointUnreachable(msg)) {
      if (!lakehouse) throw warehouseNeedsEndpoint(it.displayName, `the SQL endpoint ${host} is unreachable from this PC (${oneLine(redact(msg), 120)})`);
      rememberEndpointUnreachable(s.ctx.env, now, msg);
      return sqlThroughLivy(s, client, t, it, queries, max, "SQL endpoint unreachable from this PC, used Livy (remembered 12 hours; fabric.sqlRoute: livy in team.yaml or AIHUB_FABRIC_SQL_ROUTE=livy makes it permanent)", guarded.map((g) => g.writes));
    }
    if (queries.length === 1) throw firstTry.e;
  }
  // statements that change data one after the other (their order matters); reads at most 15 at a time
  const rest = writes
    ? await inParallel(queries.slice(1).map((q, i) => () => run(ep, q, max, num(s, "timeout", 60), token, !guarded[i + 1].writes)), 1, async () => undefined)
    : await inParallel(queries.slice(1).map((q) => () => run(ep, q, max, num(s, "timeout", 60), token)), DEFAULT_MAX_PARALLEL_QUERIES, async () => undefined);
  const results: SqlOutcome[] = [
    "r" in firstTry ? { columns: firstTry.r.columns, rows: firstTry.r.rows, rowsAffected: firstTry.r.rowsAffected } : { error: firstTry.e.message },
    ...rest.map((x) => (x.status === "fulfilled" ? { columns: x.value.columns, rows: x.value.rows, rowsAffected: x.value.rowsAffected } : { error: (x.reason as Error).message })),
  ];
  emitSql(s, it, "endpoint", undefined, refreshedFirst, queries, results, max, guarded.map((g) => g.writes));
}

type SqlOutcome = { columns: string[]; rows: unknown[][]; rowsAffected?: number } | { error: string };

/** Rows a Spark SQL statement changed: Delta answers with num_affected_rows (or num_inserted_rows) in its one result row. */
function sparkRowsAffected(columns: string[], rows: unknown[][]): number | undefined {
  for (const name of ["num_affected_rows", "num_inserted_rows"]) {
    const i = columns.indexOf(name);
    if (i >= 0 && rows[0] && Number.isFinite(Number(rows[0][i]))) return Number(rows[0][i]);
  }
  return undefined;
}

/** The rows of one or more queries; one query prints exactly as before, several print one block each. Exit 1 when any failed. */
function emitSql(s: Setup, it: FabricItem, route: "endpoint" | "livy", note: string | undefined, refreshed: string | undefined, queries: string[], results: SqlOutcome[], max: number, writes: boolean[] = []): void {
  const nl = String.fromCharCode(10);
  const clean = (o: SqlOutcome) => ("error" in o ? o : { ...o, rows: o.rows.slice(0, max).map((row) => (Array.isArray(row) ? row : [row]).map((v) => (typeof v === "string" ? redact(v) : v))) });
  const tagFor = (i: number) => (writes[i] ? (route === "livy" ? "[changed, Spark SQL]" : "[changed]") : route === "livy" ? "[read-only, Spark SQL]" : "[read-only]");
  const block = (o: SqlOutcome, i = 0) => {
    if ("error" in o) return `failed: ${oneLine(redact(o.error), 300)}`;
    const tag = tagFor(i);
    if (writes[i]) {
      const n = o.rowsAffected;
      return `${n === undefined ? "done" : `${n} row(s) affected`} in ${it.displayName} ${tag}${o.columns.length && o.rows.length ? `${nl}${o.columns.join(" | ")}${nl}${(clean(o) as { rows: unknown[][] }).rows.map((x) => x.join(" | ")).join(nl)}` : ""}`;
    }
    const c = clean(o) as { columns: string[]; rows: unknown[][] };
    return `${c.rows.length} row(s)${o.rows.length > max ? ` (first ${max})` : ""} from ${it.displayName} ${tag}${nl}${o.columns.join(" | ")}${nl}${c.rows.map((x) => x.join(" | ")).join(nl)}`;
  };
  const head = [note, refreshed].filter(Boolean).join(nl);
  const extra = { ...(note ? { note } : {}), ...(refreshed ? { sqlEndpointRefresh: refreshed } : {}) };
  if (results.length === 1 && !("error" in results[0])) {
    const o = results[0];
    const c = clean(o) as { columns: string[]; rows: unknown[][] };
    emit(s, { readOnly: !writes[0], route, ...extra, columns: o.columns, rowCount: c.rows.length, truncated: o.rows.length > max, rows: c.rows, ...(writes[0] ? { rowsAffected: o.rowsAffected ?? null } : {}) }, `${head ? `${head}${nl}` : ""}${block(o, 0)}`);
    return;
  }
  const json = results.map((o, i) => ("error" in o ? { query: queries[i], error: redact(o.error) } : { query: queries[i], columns: o.columns, rowCount: Math.min(o.rows.length, max), truncated: o.rows.length > max, rows: (clean(o) as { rows: unknown[][] }).rows, ...(writes[i] ? { rowsAffected: o.rowsAffected ?? null } : {}) }));
  emit(s, { readOnly: !writes.some(Boolean), route, ...extra, results: json }, `${head ? `${head}${nl}` : ""}${results.map((o, i) => `-- query ${i + 1}: ${oneLine(queries[i], 100)}${nl}${block(o, i)}`).join(nl)}`);
  const bad = results.filter((o) => "error" in o).length;
  if (bad) throw new AihubError(`${bad} of ${results.length} queries failed (see above)`);
}

/** A warehouse has no Spark: without its SQL endpoint it cannot be read. One clear message with the choices, no stack trace. */
function warehouseNeedsEndpoint(name: string, why: string): AihubError {
  return new AihubError(
    `Warehouse '${name}' can only be read through its SQL endpoint, and ${why}. Choices: run the query on a PC or network where the SQL endpoint (TCP 1433) is open; query a lakehouse instead (Livy works there); or set fabric.sqlRoute: endpoint (or AIHUB_FABRIC_SQL_ROUTE=endpoint) if the endpoint is reachable after all. Nothing was run.`,
  );
}

/** A question for the user before anything runs (exit 3, like a missing setting): the facts, and how to go on after a yes. */
export class ConfirmNeeded extends AihubError {
  readonly exitCode = MISSING_SETTING_EXIT;
}

/**
 * The same read-only query as Spark SQL in a Livy session of the lakehouse. In an ACC or PRD workspace this starts a Spark session on
 * that workspace's capacity: the facts are shown and the query runs only after the user's yes (--yes). On a PC where Livy is the only
 * route this is how ACC and PRD lakehouses are read; the read-only guard (one SELECT/WITH) stays hard.
 */
async function sqlThroughLivy(s: Setup, client: FabricClient, t: Target, it: FabricItem, queries: string[], max: number, note: string, writes: boolean[] = []): Promise<void> {
  // Spark SQL has no INFORMATION_SCHEMA or sys views: the columns come from the lakehouse itself, without a Spark session
  if (queries.some((q) => /\b(INFORMATION_SCHEMA|sys\.(columns|tables|schemas|objects))\b/i.test(q)))
    throw new AihubError(`${note.replace(/^used Livy: /, "Livy (Spark SQL) is used here: ")}; Spark SQL has no INFORMATION_SCHEMA. For columns and types: aihub fabric lakehouse columns --lakehouse "${it.displayName}" [--table <t>]`);
  const env = inferEnv(t.ws.name);
  if (env !== "dev" && !s.v.yes)
    throw new ConfirmNeeded(
      `Confirm first: this starts a Spark session in '${t.ws.name}' (${env.toUpperCase()}) on its capacity to run ${queries.length === 1 ? "one statement" : `${queries.length} statements`} (checked: nothing removes data) on ${it.displayName}; the session is closed right after. ${note.replace(/^used Livy: /, "Livy because ")}. Ask the user; after a yes run the same command with --yes. Nothing was run.`,
    );
  // one session for all of them: one session start, the statements one after the other
  const session = await openLivySession(s, client, t.id, it.id, t.ws.name);
  const results: SqlOutcome[] = [];
  let threw = false;
  try {
    for (const q of queries) {
      const r = await session.run(toSparkSql(q), "sql", max);
      const columns = (r.columns ?? []).map((c) => c.name);
      results.push(r.ok ? { columns, rows: r.rows as unknown[][], rowsAffected: sparkRowsAffected(columns, r.rows as unknown[][]) } : { error: r.error ?? "Spark reported no details." });
    }
  } catch (e) {
    threw = true;
    throw e;
  } finally {
    await session.close(threw);
  }
  const fullNote = session.reused ? `${note} (warm session)` : note;
  if (results.length === 1 && "error" in results[0])
    throw new AihubError(`the query failed in Spark SQL (through Livy; ${note}): ${oneLine(results[0].error, 300)}. Spark SQL differs from T-SQL in places (LIMIT instead of TOP, backticks instead of [brackets]).`);
  emitSql(s, it, "livy", fullNote, undefined, queries, results, max, writes);
}

// ---- connections: create, update, delete ---------------------------------------------------------------------------------------

/** kv://vault/secret strings anywhere in a body are replaced by the secret read with az; nothing secret is printed. */
function resolveKv(body: unknown, s: Setup): unknown {
  const deps = { env: s.ctx.env, fetch: s.ctx.fetch, exec: s.ctx.exec };
  const walk = (v: unknown): unknown => (typeof v === "string" && v.startsWith("kv://") ? readKeyVaultSecret(deps, v) : Array.isArray(v) ? v.map(walk) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])) : v);
  return walk(body);
}
/** Path of the first secret-looking field whose value is a literal (not a kv:// reference). */
function findInlineSecret(v: unknown, path = ""): string | undefined {
  if (Array.isArray(v)) return v.map((x, i) => findInlineSecret(x, `${path}[${i}]`)).find(Boolean);
  if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      if (/secret|password|credentialvalue|accountkey|token/i.test(k) && typeof x === "string" && x && !x.startsWith("kv://")) return `${path}.${k}`.replace(/^./, "");
      const r = findInlineSecret(x, `${path}.${k}`);
      if (r) return r;
    }
  }
  return undefined;
}
const redactKeys = (v: unknown): unknown => (Array.isArray(v) ? v.map(redactKeys) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, /secret|password|key|token|credentialvalue/i.test(k) && typeof x === "string" ? "<redacted>" : redactKeys(x)])) : v);

export async function connectionWriteCmd(s: Setup, sub: string | undefined): Promise<void> {
  if (!["create", "update", "delete"].includes(sub ?? "")) throw new AihubError("usage: aihub fabric connection create|update|delete [--connection ID] --body-file F (secrets as kv://vault/secret)");
  const client = makeClient(s.ctx, s.v);
  const name = (s.v.name as string | undefined) ?? "";
  if (name) guardEnv({ name, environment: inferEnv(name) }, s.v["allow-env"] as string | undefined);
  if (sub === "delete") {
    const id = need(s.v, "connection", "connection id");
    const cur = (await client.request("GET", `/connections/${encodeURIComponent(id)}`)).data as { displayName?: string };
    if (s.v["confirm-name"] !== cur.displayName) throw new AihubError(`--confirm-name must be the exact connection name '${cur.displayName}'`);
    if (s.v["dry-run"]) return dryRun(s, [`delete connection ${cur.displayName} (${id})`]);
    await client.request("DELETE", `/connections/${encodeURIComponent(id)}`);
    return emit(s, { deleted: id }, `deleted connection ${cur.displayName}`);
  }
  const file = need(s.v, "body-file", "json file");
  let body: any;
  try {
    body = JSON.parse(readFileSync(file, "utf8").replace(/^﻿/, ""));
  } catch {
    throw new AihubError(`--body-file '${file}' must contain JSON`);
  }
  const inline = findInlineSecret(body);
  if (inline) throw new AihubError(`no secret may be inline in the body (${inline}): reference it as kv://<vault>/<secret>; nothing was sent`);
  const dn = body.displayName as string | undefined;
  if (dn) guardEnv({ name: dn, environment: inferEnv(dn) }, s.v["allow-env"] as string | undefined);
  const create = sub === "create";
  const path = create ? "/connections" : `/connections/${encodeURIComponent(need(s.v, "connection", "connection id"))}`;
  if (s.v["dry-run"]) return dryRun(s, [`${create ? "create" : "update"} connection ${dn ?? s.v.connection}`, `${create ? "POST" : "PATCH"} ${path}`, `body: ${redact(JSON.stringify(redactKeys(body))).slice(0, 400)}`]);
  const r = await client.request(create ? "POST" : "PATCH", path, resolveKv(body, s));
  emit(s, redactKeys(r.data), `${create ? "created" : "updated"} connection ${(r.data as any)?.displayName ?? dn ?? ""} ${(r.data as any)?.id ?? ""}`.trim());
}

// ---- user data functions, notebook smoke test ------------------------------------------------------------------------------------

export async function udfCmd(s: Setup, sub: string | undefined): Promise<void> {
  if (sub !== "invoke") throw new AihubError("usage: aihub fabric udf show|invoke --workspace W --item UDF [--function F --args-file params.json]");
  const client = makeClient(s.ctx, s.v);
  const t = await target(s, client, true);
  const it = await client.resolveItem(t.id, need(s.v, "item", "name|id"), "UserDataFunction");
  const fn = need(s.v, "function", "function name");
  const params = s.v["args-file"] ? JSON.parse(readFileSync(s.v["args-file"] as string, "utf8")) : undefined;
  const body = params ? { parameters: params } : {};
  const base = `/workspaces/${t.id}/userDataFunctions/${it.id}/functions/${encodeURIComponent(fn)}`;
  if (s.v["dry-run"]) return dryRun(s, [`invoke ${fn} of ${it.displayName} in ${where(t)}`, `POST ${base}/invoke`]);
  let data: unknown;
  try {
    data = (await client.request("POST", `${base}/invoke`, body)).data;
  } catch (e) {
    if (e instanceof FabricHttpError && e.status === 404) data = (await client.request("POST", base, body)).data;
    else if (e instanceof FabricHttpError && e.status === 401) data = (await client.request("POST", `${base}/invoke`, body, { powerbi: true })).data;
    else throw e;
  }
  emit(s, slim(data), `invoked ${fn}\n${JSON.stringify(slim(data), null, 1)}`);
}

const NOTEBOOK_LINE = /^(assert\s+-?\d+\s*(==|!=|<=|>=|<|>)\s*-?\d+|print\(\s*(?:'[^'\\\r\n]*'|"[^"\\\r\n]*")\s*\))$/;

/** `aihub fabric notebook-test prepare|run|verify`: an assertion-only smoke test in a notebook named "AIHub E2E ..." (legacy rules). */
export async function notebookTestCmd(s: Setup, sub: string | undefined): Promise<void> {
  if (!["prepare", "run", "verify"].includes(sub ?? "")) throw new AihubError("usage: aihub fabric notebook-test prepare|run|verify --workspace W --item 'AIHub E2E <name>' [--source-file F | --job ID]");
  const client = makeClient(s.ctx, s.v);
  const t = await target(s, client, sub !== "verify");
  const it = await itemArg(s, client, t.id);
  if (it.type !== "Notebook" || !it.displayName.startsWith("AIHub E2E")) throw new AihubError(`notebook tests run only in a Notebook whose name starts with "AIHub E2E" (got ${it.displayName}); create or name one in a dev workspace`);
  const stateFile = join(s.ctx.env.AIHUB_HOME || join(process.env.USERPROFILE || process.env.HOME || ".", ".aihub"), "fabric-notebook-tests.json");
  const read = (): Record<string, any> => (existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {});
  const save = (st: Record<string, any>) => {
    mkdirSync(join(stateFile, ".."), { recursive: true });
    writeFileSync(stateFile, JSON.stringify(st));
  };
  const st = read();
  if (sub === "prepare") {
    const src = s.v["source-file"] ? readFileSync(s.v["source-file"] as string, "utf8") : need(s.v, "source", "assert/print lines");
    const lines = src.replace(/\r\n/g, "\n").split("\n").map((l) => l.trim()).filter(Boolean);
    if (!lines.length) throw new AihubError("the source is empty: pass assert and print lines");
    for (const l of lines) if (!NOTEBOOK_LINE.test(l)) throw new AihubError(`only \`assert <int> <op> <int>\` and \`print('<literal>')\` lines are allowed; got: ${l.slice(0, 80)}; nothing was written`);
    const source = lines.join("\n");
    const sha = (await import("node:crypto")).createHash("sha256").update(source).digest("hex");
    const text = `# Fabric notebook source\n\n# METADATA ********************\n\n# META {\n# META   "kernel_info": {\n# META     "name": "synapse_pyspark"\n# META   }\n# META }\n\n# CELL ********************\n\n${source}\n\n# METADATA ********************\n\n# META {\n# META   "language": "python",\n# META   "language_group": "synapse_pyspark"\n# META }\n`;
    if (s.v["dry-run"]) return dryRun(s, [`write the assertion-only smoke test (sha256 ${sha.slice(0, 12)}, ${lines.length} line(s)) into ${it.displayName} in ${where(t)}`]);
    await client.lro("POST", `/workspaces/${t.id}/items/${it.id}/updateDefinition`, { definition: { format: "fabricGitSource", parts: [{ path: "notebook-content.py", payload: Buffer.from(text).toString("base64"), payloadType: "InlineBase64" }] } });
    st[it.id] = { sha256: sha, prepared: new Date().toISOString() };
    save(st);
    return emit(s, { prepared: it.displayName, sha256: sha }, `prepared the smoke test in ${it.displayName} (sha256 ${sha.slice(0, 12)}); run it with: aihub fabric notebook-test run --workspace ${t.ws.name} --item "${it.displayName}"`);
  }
  const prep = st[it.id];
  if (!prep) throw new AihubError(`no smoke test was prepared for ${it.displayName}; run notebook-test prepare first`);
  if (sub === "run") {
    if (s.v["dry-run"]) return dryRun(s, [`run the prepared smoke test (sha256 ${String(prep.sha256).slice(0, 12)}) in ${it.displayName} (${where(t)})`]);
    const jobId = await client.startJob(t.id, it);
    st[it.id] = { ...prep, runId: jobId };
    save(st);
    return emit(s, { runId: jobId }, `started the smoke test: job ${jobId}; verify with: aihub fabric notebook-test verify --workspace ${t.ws.name} --item "${it.displayName}" --job ${jobId}`);
  }
  const job = need(s.v, "job", "run id");
  if (prep.runId !== job) throw new AihubError(`run ${job} is not the run of the prepared smoke test; run notebook-test run first`);
  const j = await client.jobStatus(t.id, it.id, job);
  const passed = j.status === "Completed" && !j.failureReason;
  emit(s, { passed, status: j.status, sha256: prep.sha256 }, `smoke test ${passed ? "PASSED" : `NOT passed (${j.status}${j.failureReason ? `: ${oneLine(j.failureReason.message, 120)}` : ""})`}`);
  if (!passed) throw new AihubError("the smoke test did not pass");
}

// ---- dbt ----------------------------------------------------------------------------------------------------------------------------------

/** `aihub fabric dbt detect|results|scaffold|run|upload|save-job|get-job` (legacy fabric_dbt_* tools). */
export async function dbtCmd(s: Setup, sub: string | undefined): Promise<void> {
  const root = s.root ?? s.ctx.cwd;
  const projectArg = s.v.project as string | undefined;
  if (sub === "detect") {
    const projects = findProjects(root);
    const dir = safeProjectDir(root, projectArg ?? projects[0]?.path);
    const prof = findProfiles(dir, s.ctx.env);
    const results = readRunResults(dir);
    let cli = "not found";
    try {
      cli = (s.ctx.spawn ?? defaultSpawn)("dbt", ["--version"], dir, 20_000).stdout.split("\n").slice(0, 6).join(" ").trim() || "dbt did not answer";
    } catch {
      /* no dbt on PATH */
    }
    const lines = [`${projects.length} dbt project(s)`, ...projects.map((p) => `  ${p.path}: ${p.name} (profile ${p.profile ?? "-"}, ${p.models} model(s), ${p.dataTests} test file(s))`), `profiles: ${prof.file ?? "none found"}`, ...prof.targets.map((x) => `  ${x.profile}/${x.target}: ${x.adapter} -> route ${x.route}${x.isDefault ? " (default)" : ""}`), `dbt cli: ${cli}`, results ? `last run: ${results.command ?? "?"}, ${JSON.stringify(results.counts)}` : "no run_results.json yet", "routes: warehouse (dbt-fabric), lakehouse (dbt-fabricspark), job (Fabric dbt job item)"];
    return emit(s, { projects, profiles: prof, results, cli }, lines.join("\n"));
  }
  if (sub === "results") {
    const dir = safeProjectDir(root, projectArg ?? findProjects(root)[0]?.path);
    const r = readRunResults(dir);
    if (!r) throw new AihubError("no target/run_results.json in the project: run dbt first");
    return emit(s, { ...r, logTail: logTail(dir) }, [`dbt ${r.command ?? ""}: ${JSON.stringify(r.counts)}`, ...r.failures.map((f) => `  ${f.status} ${f.id}: ${oneLine(f.message, 200)}`), logTail(dir) ? `log tail:\n${logTail(dir)}` : ""].filter(Boolean).join("\n"));
  }
  const client = makeClient(s.ctx, s.v);
  if (sub === "scaffold") {
    const route = need(s.v, "route", "warehouse|lakehouse|job") as "warehouse" | "lakehouse" | "job";
    if (!["warehouse", "lakehouse", "job"].includes(route)) throw new AihubError("--route must be warehouse, lakehouse or job");
    const name = need(s.v, "project-name", "dbt project name");
    const t = await target(s, client, true);
    const input: Parameters<typeof scaffoldFiles>[0] = { route, projectName: name, target: (s.v.target as string | undefined) ?? "dev", schema: (s.v.schema as string | undefined) ?? "dbo", workspaceId: t.id };
    if (route === "warehouse") {
      const wh = await client.resolveItem(t.id, need(s.v, "warehouse", "name|id"), "Warehouse");
      const props = ((await client.request("GET", `/workspaces/${t.id}/warehouses/${wh.id}`)).data as any).properties ?? {};
      input.server = parseSqlHost(String(props.connectionString ?? "")).host;
      input.database = wh.displayName;
    } else if (route === "lakehouse") {
      const lh = await client.resolveItem(t.id, need(s.v, "lakehouse", "name|id"), "Lakehouse");
      input.lakehouseId = lh.id;
      input.lakehouse = lh.displayName;
    }
    const dir = safeProjectDir(root, (s.v.folder as string | undefined) ?? name);
    const files = scaffoldFiles(input);
    if (s.v["dry-run"]) return dryRun(s, [`write ${Object.keys(files).length} file(s) to ${dir}: ${Object.keys(files).join(", ")}`, "no secret is written: authentication is the az login"]);
    const written = writeScaffold(dir, files);
    return emit(s, { dir, written }, `scaffolded dbt project ${name} (${route}) in ${dir}: ${written.join(", ")}`);
  }
  if (sub === "run") {
    const command = need(s.v, "command", COMMANDS.join("|"));
    if (!COMMANDS.includes(command)) throw new AihubError(`--command must be one of ${COMMANDS.join(", ")}`);
    for (const k of ["select", "exclude", "target"]) if (typeof s.v[k] === "string" && (s.v[k] as string).trim().startsWith("-")) throw new AihubError(`--${k} must not look like a flag`);
    const dir = safeProjectDir(root, projectArg ?? findProjects(root)[0]?.path);
    const needsWs = !["deps", "parse", "ls"].includes(command);
    if (needsWs) {
      const t = await target(s, client, true);
      const prof = findProfiles(dir, s.ctx.env);
      const proj = findProjects(root).find((p) => join(root, p.path) === dir || p.path === ".");
      const tg = prof.targets.find((x) => x.profile === (proj?.profile ?? x.profile) && (s.v.target ? x.target === s.v.target : x.isDefault)) ?? prof.targets[0];
      if (!tg) throw new AihubError("no profile target found: run `aihub fabric dbt detect`");
      // the profile target must live in the chosen workspace before anything runs
      if (tg.route === "warehouse") {
        const whs = await client.items(t.id, "Warehouse");
        const host = String(tg.fields.server ?? "").toLowerCase();
        let ok = false;
        for (const w of whs) {
          const p = ((await client.request("GET", `/workspaces/${t.id}/warehouses/${w.id}`)).data as any).properties ?? {};
          try {
            if (parseSqlHost(String(p.connectionString ?? "")).host === host.replace(/^tcp:/, "").split(",")[0] && w.displayName === tg.fields.database) ok = true;
          } catch {
            /* skip a warehouse without a usable host */
          }
        }
        if (!ok) throw new AihubError(`the profile target ${tg.profile}/${tg.target} (server ${host}, database ${String(tg.fields.database)}) is not a Warehouse in ${t.ws.name}; nothing ran`);
      } else if (tg.route === "lakehouse") {
        if (String(tg.fields.workspaceid).toLowerCase() !== t.id.toLowerCase() || !(await client.items(t.id, "Lakehouse")).some((l) => l.id.toLowerCase() === String(tg.fields.lakehouseid).toLowerCase())) throw new AihubError(`the profile target ${tg.profile}/${tg.target} is not a Lakehouse of ${t.ws.name}; nothing ran`);
      } else throw new AihubError(`the profile target ${tg.profile}/${tg.target} uses adapter '${tg.adapter}', not a Fabric adapter; nothing ran`);
    }
    const args = [command, "--project-dir", dir, ...(prof(dir, s) ? ["--profiles-dir", prof(dir, s)!] : []), ...(s.v.target ? ["--target", s.v.target as string] : []), ...(s.v.select ? ["--select", s.v.select as string] : []), ...(s.v.exclude ? ["--exclude", s.v.exclude as string] : []), ...(s.v["full-refresh"] ? ["--full-refresh"] : [])];
    if (s.v["dry-run"]) return dryRun(s, [`dbt ${args.join(" ")}`]);
    const r = (s.ctx.spawn ?? defaultSpawn)("dbt", args, dir, num(s, "timeout", 600) * 1000);
    const res = readRunResults(dir);
    const out = redact(`${r.stdout}\n${r.stderr}`).split("\n").slice(-40).join("\n");
    emit(s, { status: r.status === 0 ? "ok" : "error", exit: r.status, results: res, tail: out }, `dbt ${command} ${r.status === 0 ? "succeeded" : `failed (exit ${r.status})`}${res ? ` ${JSON.stringify(res.counts)}` : ""}\n${(res?.failures ?? []).map((f) => `  ${f.id}: ${oneLine(f.message, 200)}`).join("\n")}\n${out}`);
    if (r.status !== 0) throw new AihubError(`dbt ${command} failed`);
    return;
  }
  if (sub === "upload") {
    const t = await target(s, client, true);
    const lh = await client.resolveItem(t.id, need(s.v, "lakehouse", "name|id"), "Lakehouse");
    const dir = safeProjectDir(root, projectArg ?? findProjects(root)[0]?.path);
    const files = projectFiles(dir);
    const folder = ((s.v["folder-path"] as string | undefined) ?? `dbt/${dir.split(/[\\/]/).pop()}`).replace(/^\/+|\/+$/g, "");
    const sha = setHash(files);
    if (s.v["dry-run"]) return dryRun(s, [`upload ${files.length} file(s) (${files.reduce((n, f) => n + f.bytes.length, 0)} bytes, sha256 ${sha.slice(0, 12)}) to ${lh.displayName}/Files/${folder} in ${where(t)}`]);
    for (const f of files) {
      const url = `https://onelake.dfs.fabric.microsoft.com/${t.id}/${lh.id}/Files/${[...folder.split("/"), ...f.rel.split("/")].map(encodeURIComponent).join("/")}`;
      await client.request("PUT", `${url}?resource=file`, undefined, { storage: true });
      if (f.bytes.length) await client.request("PATCH", `${url}?action=append&position=0`, undefined, { storage: true, raw: new Uint8Array(f.bytes), headers: { "Content-Type": "application/octet-stream" } });
      await client.request("PATCH", `${url}?action=flush&position=${f.bytes.length}`, undefined, { storage: true });
    }
    return emit(s, { files: files.length, sha256: sha, folder }, `uploaded ${files.length} file(s) to ${lh.displayName}/Files/${folder} (sha256 ${sha.slice(0, 12)})`);
  }
  if (sub === "save-job") {
    const t = await target(s, client, true);
    const wh = await client.resolveItem(t.id, need(s.v, "warehouse", "name|id"), "Warehouse");
    const props = ((await client.request("GET", `/workspaces/${t.id}/warehouses/${wh.id}`)).data as any).properties ?? {};
    const dir = safeProjectDir(root, projectArg ?? findProjects(root)[0]?.path);
    const files = projectFiles(dir);
    const folderPath = ((s.v["folder-path"] as string | undefined) ?? "dbt").replace(/^\/+|\/+$/g, "");
    const def = jobDefinition({ folderPath, schema: (s.v.schema as string | undefined) ?? "dbo", warehouseId: wh.id, workspaceId: t.id, endPoint: String(props.connectionString ?? ""), operation: (s.v.operation as string | undefined) ?? "build", select: s.v.select as string | undefined, exclude: s.v.exclude as string | undefined, fullRefresh: !!s.v["full-refresh"], failFast: !!s.v["fail-fast"], threads: s.v.threads ? Number(s.v.threads) : undefined }, files);
    const name = need(s.v, "name", "job name");
    const existing = (await client.items(t.id, "DataBuildToolJob")).find((i) => i.displayName.toLowerCase() === name.toLowerCase());
    if (s.v["dry-run"]) return dryRun(s, [`${existing ? "update" : "create"} dbt job ${name} in ${where(t)} with ${files.length} project file(s)`]);
    if (existing) await client.lro("POST", `/workspaces/${t.id}/items/${existing.id}/updateDefinition`, { definition: def });
    else await client.lro("POST", `/workspaces/${t.id}/dataBuildToolJobs`, { displayName: name, ...(s.v.description ? { description: s.v.description } : {}), definition: def });
    return emit(s, { job: name, files: files.length }, `${existing ? "updated" : "created"} dbt job ${name} (${files.length} project file(s)); run it: aihub fabric api run_job --workspace ${t.ws.name} --item ${name} --arg jobType=Execute`);
  }
  if (sub === "get-job") {
    const t = await target(s, client, false);
    const jobs = await client.items(t.id, "DataBuildToolJob");
    if (!s.v.item) return emit(s, jobs, jobs.length ? toTable([["name", "id"], ...jobs.map((j) => [j.displayName, j.id])]) : "no dbt jobs in this workspace");
    const it = await client.resolveItem(t.id, s.v.item as string, "DataBuildToolJob");
    const def = (await client.lro("POST", `/workspaces/${t.id}/items/${it.id}/getDefinition`)).data?.definition?.parts as { path: string; payload: string }[] | undefined;
    const content = def?.find((p) => p.path === "dbt-content.json");
    const runs = (await client.jobs(t.id, it.id)).sort((a, b) => String(b.startTimeUtc).localeCompare(String(a.startTimeUtc))).slice(0, 5);
    return emit(s, { definition: content ? JSON.parse(Buffer.from(content.payload, "base64").toString("utf8")) : null, runs }, [`dbt job ${it.displayName}`, content ? Buffer.from(content.payload, "base64").toString("utf8") : "no definition", ...runs.map((r) => `run ${r.id}: ${r.status} ${durationText(r.startTimeUtc, r.endTimeUtc)}${r.failureReason ? ` ${oneLine(r.failureReason.message, 120)}` : ""}`)].join("\n"));
  }
  throw new AihubError("usage: aihub fabric dbt detect|results|scaffold|run|upload|save-job|get-job");
}

const prof = (dir: string, s: Setup): string | undefined => {
  if (existsSync(join(dir, "profiles.yml"))) return dir;
  return s.ctx.env.DBT_PROFILES_DIR;
};

function defaultSpawn(cmd: string, args: string[], cwd: string, timeoutMs: number) {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", timeout: timeoutMs, shell: false });
  if (r.error) throw new AihubError(`could not run ${cmd}: ${r.error.message}`);
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

void routeOf;
void MAX_FILES;

/** The facts of a finished run that a test result can quote: its duration and, per Copy activity, the rows read and copied. */
export interface RunFacts {
  durationMs?: number;
  copies: { activity: string; rowsRead?: number; rowsCopied?: number; status?: string }[];
}

export async function runFacts(client: FabricClient, wsId: string, item: FabricItem, job: JobInstance): Promise<RunFacts> {
  const ms = job.startTimeUtc && job.endTimeUtc ? parseUtc(job.endTimeUtc) - parseUtc(job.startTimeUtc) : undefined;
  const facts: RunFacts = { ...(ms && ms > 0 ? { durationMs: ms } : {}), copies: [] };
  if (item.type !== "DataPipeline") return facts;
  const runs = await activityRuns(client, wsId, job.id, { start: job.startTimeUtc, end: job.endTimeUtc }).catch(() => []);
  for (const a of runs.filter((x: any) => /copy/i.test(String(x.activityType)))) {
    const out = a.output ?? {};
    const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
    facts.copies.push({ activity: String(a.activityName ?? "Copy"), rowsRead: n(out.rowsRead), rowsCopied: n(out.rowsCopied), status: a.status });
  }
  return facts;
}

/** "duration 43s; Copy orders: 12,345 rows read, 12,345 copied" */
export function factsLine(f: RunFacts): string {
  const parts = [f.durationMs !== undefined ? `duration ${Math.round(f.durationMs / 1000)}s` : ""];
  for (const c of f.copies) parts.push(`${c.activity}: ${c.rowsRead ?? "?"} rows read, ${c.rowsCopied ?? "?"} copied${c.status && !/succeed/i.test(c.status) ? ` (${c.status})` : ""}`);
  return parts.filter(Boolean).join("; ");
}
