import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { AihubError } from "../lib/errors.js";
import { LONG_OUTPUT, saveOutput } from "../lib/aihubDir.js";
import { describe, FabricIdentity, identityJson, loadSpFile, saveSpFile, storeSecret } from "../lib/fabric-auth.js";
import { FabricClient, FabricHttpError, guardEnv, inferEnv, jobTypeFor } from "../lib/fabric.js";
import { oneLine, toTable } from "../lib/fabric-ops.js";
import { dryRun, emit, itemArg, makeClient, need, target, where, type Setup } from "./fabric.js";

// ---- workspaces, capacities, connections ----------------------------------------------

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A capacity by id, exact name, or a name prefix that matches exactly one capacity ("Trial" for the long trial name). */
export async function resolveCapacity(client: FabricClient, cap: string): Promise<{ id: string; displayName: string }> {
  const caps = await client.list<{ id: string; displayName: string }>("/capacities");
  const low = cap.toLowerCase();
  const hit = caps.find((c) => c.id.toLowerCase() === low || c.displayName.toLowerCase() === low);
  if (hit) return hit;
  const byPrefix = caps.filter((c) => c.displayName.toLowerCase().startsWith(low));
  if (byPrefix.length === 1) return byPrefix[0];
  throw new AihubError(byPrefix.length > 1 ? `capacity '${cap}' matches ${byPrefix.length} capacities; use the id or the full name: aihub fabric capacities` : `capacity '${cap}' not found; list them with: aihub fabric capacities`);
}

export async function workspaceCmd(s: Setup, sub: string | undefined): Promise<void> {
  const client = makeClient(s.ctx, s.v);
  if (sub === "create") {
    const name = need(s.v, "name", "display name");
    const env = inferEnv(name);
    if (env !== "dev") guardEnv({ name, environment: env }, s.v["allow-env"] as string | undefined);
    const capacity = s.v.capacity ? (GUID.test(s.v.capacity as string) ? { id: s.v.capacity as string, displayName: s.v.capacity as string } : await resolveCapacity(client, s.v.capacity as string)) : undefined;
    const body = { displayName: name, ...(s.v.description ? { description: s.v.description } : {}), ...(capacity ? { capacityId: capacity.id } : {}) };
    if (s.v["dry-run"]) return dryRun(s, [`create workspace '${name}'${capacity ? ` on capacity ${capacity.displayName}` : ""}`]);
    const r = await client.request("POST", "/workspaces", body);
    return emit(s, r.data, `created workspace ${name} (id ${r.data.id ?? "?"})`);
  }
  const t = await target(s, client, sub === "assign-capacity" || sub === "delete");
  if (sub === "show") {
    const w = (await client.request("GET", `/workspaces/${t.id}`)).data as Record<string, unknown>;
    return emit(s, w, [`workspace ${w.displayName ?? t.ws.name} (${t.ws.environment})`, ...Object.entries(w).filter(([k]) => k !== "displayName").map(([k, x]) => `${k}: ${typeof x === "object" ? JSON.stringify(x) : String(x ?? "")}`)].join("\n"));
  }
  if (sub === "roles") {
    const roles = await client.list<{ id: string; role: string; principal?: { displayName?: string; type?: string } }>(`/workspaces/${t.id}/roleAssignments`);
    return emit(s, roles, [`${roles.length} role assignment(s) in ${where(t)}`, ...(roles.length ? [toTable([["role", "principal", "type"], ...roles.map((r) => [r.role, r.principal?.displayName ?? r.id, r.principal?.type ?? "-"])])] : [])].join("\n"));
  }
  if (sub === "assign-capacity") {
    const cap = need(s.v, "capacity", "capacity id|name");
    const hit = await resolveCapacity(client, cap);
    if (s.v["dry-run"]) return dryRun(s, [`assign ${where(t)} to capacity ${hit.displayName}`]);
    await client.request("POST", `/workspaces/${t.id}/assignToCapacity`, { capacityId: hit.id });
    return emit(s, { capacity: hit.id }, `assigned ${t.ws.name} to capacity ${hit.displayName}`);
  }
  if (sub === "delete") {
    // The whole workspace with everything in it: --yes is required, ACC and PRD are refused by target() before any call.
    if (s.v["dry-run"]) return dryRun(s, [`delete ${where(t)} with all its items (cannot be undone)`]);
    if (!s.v.yes) throw new AihubError(`deleting ${where(t)} and everything in it cannot be undone: add --yes (or --dry-run to look first)`);
    await client.request("DELETE", `/workspaces/${t.id}`);
    return emit(s, { deleted: t.id }, `deleted workspace ${t.ws.name} (id ${t.id})`);
  }
  throw new AihubError("usage: aihub fabric workspace show|roles|create|assign-capacity|delete");
}

export async function capacitiesCmd(s: Setup): Promise<void> {
  const caps = await makeClient(s.ctx, s.v).list<{ id: string; displayName: string; sku?: string; region?: string; state?: string }>("/capacities");
  emit(s, caps, caps.length ? toTable([["id", "name", "sku", "region", "state"], ...caps.map((c) => [c.id, c.displayName, c.sku ?? "-", c.region ?? "-", c.state ?? "-"])]) : "no capacities visible for this account");
}

export async function connectionsCmd(s: Setup, what: "connections" | "gateways"): Promise<void> {
  const rows = await makeClient(s.ctx, s.v).list<{ id: string; displayName?: string; connectivityType?: string; type?: string }>(`/${what}`);
  const f = (s.v.filter as string | undefined)?.toLowerCase();
  const out = rows.filter((r) => !f || `${r.displayName ?? ""} ${r.id}`.toLowerCase().includes(f));
  // a filter without a match is not "none visible": that reads as missing access
  const none = f && rows.length ? `no ${what} match '${f}' (${rows.length} visible; without --filter all are listed)` : `no ${what} visible for this account`;
  const table = out.length ? toTable([["id", "name", "kind"], ...out.map((r) => [r.id, r.displayName ?? "-", r.connectivityType ?? r.type ?? "-"])]) : none;
  // every connection of the tenant can be tens of thousands of characters: a long list goes to a file, --filter narrows, --full prints all
  if (!s.v.json && !s.v.full && table.length > LONG_OUTPUT) {
    const file = saveOutput(s.ctx.cwd, `fabric-${what}.txt`, table);
    return emit(s, out, `${out.length} ${what}${f ? ` matching '${f}'` : ""}: the list is in ${file}; narrow it with --filter <part of the name>, or --full prints it`);
  }
  emit(s, out, table);
}

// ---- schedules, shortcuts ---------------------------------------------------------------

const SCHEDULE_JOB_TYPES = ["Pipeline", "DefaultJob", "Execute", "RunNotebook"];

/** The job type Fabric keeps an item's schedules under: a pipeline `Pipeline`, a user data function `Execute`, else `DefaultJob`. */
export const scheduleJobType = (itemType: string): string => (jobTypeFor(itemType) === "Pipeline" ? "Pipeline" : itemType === "UserDataFunction" ? "Execute" : "DefaultJob");

export async function schedulesCmd(s: Setup): Promise<void> {
  const client = makeClient(s.ctx, s.v);
  const t = await target(s, client, false);
  const it = await itemArg(s, client, t.id);
  const jobType = (s.v["job-type"] as string | undefined) ?? scheduleJobType(it.type);
  type Schedule = { id: string; enabled?: boolean; configuration?: { type?: string; times?: string[]; interval?: number; weekdays?: string[]; startDateTime?: string; endDateTime?: string } };
  let sch: Schedule[];
  try {
    sch = await client.list<Schedule>(`/workspaces/${t.id}/items/${it.id}/jobs/${jobType}/schedules`);
  } catch (e) {
    // Fabric names the job type per item type; a wrong one is a 400, not an empty list
    if (e instanceof FabricHttpError && e.status === 400 && /InvalidJobType/i.test(e.message)) throw new AihubError(`${it.type} ${it.displayName} has no job type '${jobType}' (Fabric: InvalidJobType): pass --job-type <type> (${SCHEDULE_JOB_TYPES.join(", ")})`);
    throw e;
  }
  const rows = sch.map((x) => [x.id, x.enabled ? "enabled" : "disabled", x.configuration?.type ?? "-", [x.configuration?.times?.join(","), x.configuration?.interval ? `every ${x.configuration.interval} min` : "", x.configuration?.weekdays?.join(",")].filter(Boolean).join(" ") || "-"]);
  emit(s, sch, sch.length ? [`${sch.length} schedule(s) of ${it.type} ${it.displayName} (${jobType})`, toTable([["id", "state", "type", "when"], ...rows])].join("\n") : `no schedules for ${it.displayName} (${jobType})`);
}

export async function shortcutsCmd(s: Setup): Promise<void> {
  const client = makeClient(s.ctx, s.v);
  const t = await target(s, client, false);
  const lh = await client.resolveItem(t.id, need(s.v, "lakehouse", "name|id"), "Lakehouse");
  const sc = await client.list<{ name: string; path: string; target?: { type?: string } }>(`/workspaces/${t.id}/items/${lh.id}/shortcuts`);
  emit(s, sc, sc.length ? [`${sc.length} shortcut(s) in ${lh.displayName}`, toTable([["path", "name", "target"], ...sc.map((x) => [x.path, x.name, x.target?.type ?? "-"])])].join("\n") : `no shortcuts in ${lh.displayName}`);
}

// ---- lakehouse load / maintenance ----------------------------------------------------------

export async function lakehouseLoad(s: Setup): Promise<void> {
  const client = makeClient(s.ctx, s.v);
  const table = need(s.v, "table", "table name");
  const rel = need(s.v, "path", "file path under Files, e.g. landing/orders.csv");
  const t = await target(s, client, true);
  const lh = await client.resolveItem(t.id, need(s.v, "lakehouse", "name|id"), "Lakehouse");
  const mode = s.v.append ? "Append" : "Overwrite";
  const body = { relativePath: `Files/${rel.replace(/^\/+/, "").replace(/^Files\//i, "")}`, pathType: "File", mode, formatOptions: { format: "Csv", header: true, delimiter: "," } };
  if (s.v["dry-run"]) return dryRun(s, [`load ${body.relativePath} into table '${table}' of ${lh.displayName} in ${where(t)} (${mode})`]);
  await client.lro("POST", `/workspaces/${t.id}/lakehouses/${lh.id}/tables/${encodeURIComponent(table)}/load`, body);
  emit(s, { loaded: table }, `loaded ${body.relativePath} into ${lh.displayName}.${table} (${mode})`);
}

export async function lakehouseMaintenance(s: Setup): Promise<void> {
  const client = makeClient(s.ctx, s.v);
  const table = need(s.v, "table", "table name");
  const t = await target(s, client, true);
  const lh = await client.resolveItem(t.id, need(s.v, "lakehouse", "name|id"), "Lakehouse");
  const executionData = { tableName: table, optimizeSettings: { vOrder: true }, vacuumSettings: { retentionPeriod: (s.v.retention as string | undefined) ?? "7.01:00:00" } };
  if (s.v["dry-run"]) return dryRun(s, [`run TableMaintenance (optimize + vacuum) on ${lh.displayName}.${table} in ${where(t)}`]);
  const r = await client.request("POST", `/workspaces/${t.id}/items/${lh.id}/jobs/instances?jobType=TableMaintenance`, { executionData });
  const jobId = /instances\/([^/?]+)/.exec(r.headers.get("location") ?? "")?.[1] ?? "?";
  emit(s, { job: jobId }, `started table maintenance on ${lh.displayName}.${table}: job ${jobId}; follow: aihub fabric status --workspace ${t.ws.name} --item ${lh.displayName} --job ${jobId}`);
}

// ---- environments --------------------------------------------------------------------------

export async function environmentCmd(s: Setup, sub: string | undefined): Promise<void> {
  const client = makeClient(s.ctx, s.v);
  const publish = sub === "publish";
  const upload = sub === "upload-library";
  if (!publish && !upload && sub !== "libraries") throw new AihubError("usage: aihub fabric environment publish|libraries|upload-library --workspace W --item E [--file lib.whl]");
  const t = await target(s, client, publish || upload);
  const env = await client.resolveItem(t.id, need(s.v, "item", "environment"), "Environment");
  if (upload) {
    const file = need(s.v, "file", "library file (.whl .py .jar .tar.gz)");
    const name = basename(file);
    if (!/^[A-Za-z0-9][A-Za-z0-9._+-]{0,199}.(jar|py|whl|tar.gz)$/.test(name)) throw new AihubError(`the library file name '${name}' must end in .whl, .py, .jar or .tar.gz`);
    const blob = readFileSync(file);
    const sha = createHash("sha256").update(blob).digest("hex");
    if (s.v["dry-run"]) return dryRun(s, [`upload library ${name} (${blob.length} bytes, sha256 ${sha.slice(0, 12)}) to the staging of Environment '${env.displayName}' in ${where(t)}`]);
    const boundary = `aihub${randomUUID().replace(/-/g, "")}`;
    const head = Buffer.from(`--${boundary}
Content-Disposition: form-data; name="file"; filename="${name}"
Content-Type: application/octet-stream

`);
    const tail = Buffer.from(`
--${boundary}--
`);
    await client.request("POST", `/workspaces/${t.id}/environments/${env.id}/staging/libraries`, undefined, { raw: new Uint8Array(Buffer.concat([head, blob, tail])), headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` } });
    return emit(s, { uploaded: name, sha256: sha }, `uploaded ${name} to the staging of ${env.displayName}; publish it with: aihub fabric environment publish --workspace ${t.ws.name} --item ${env.displayName}`);
  }
  if (publish) {
    if (s.v["dry-run"]) return dryRun(s, [`publish the staged libraries and Spark settings of Environment '${env.displayName}' in ${where(t)}`]);
    await client.lro("POST", `/workspaces/${t.id}/environments/${env.id}/staging/publish`);
    return emit(s, { published: env.id }, `published Environment ${env.displayName} in ${where(t)}`);
  }
  const staging = s.v.staging ? "/staging" : "";
  const lib = (await client.request("GET", `/workspaces/${t.id}/environments/${env.id}${staging}/libraries`)).data as { customLibraries?: Record<string, string[]>; environmentYml?: string };
  const lines = [`libraries of Environment ${env.displayName}${staging ? " (staging)" : " (published)"}`];
  for (const [k, v] of Object.entries(lib.customLibraries ?? {})) if (v?.length) lines.push(`  ${k}: ${v.join(", ")}`);
  if (lib.environmentYml) lines.push(`  environment.yml: ${oneLine(lib.environmentYml, 300)}`);
  emit(s, lib, lines.length > 1 ? lines.join("\n") : `${lines[0]}: none`);
}

// ---- deployment pipelines ---------------------------------------------------------------------

interface Stage {
  id: string;
  order: number;
  displayName: string;
  workspaceId?: string;
  workspaceName?: string;
}

async function pipeline(client: FabricClient, name: string): Promise<{ id: string; displayName: string }> {
  const all = await client.list<{ id: string; displayName: string }>("/deploymentPipelines");
  const hit = all.find((p) => p.id.toLowerCase() === name.toLowerCase() || p.displayName.toLowerCase() === name.toLowerCase());
  if (!hit) throw new AihubError(`deployment pipeline '${name}' not found${all.length ? `; available: ${all.map((p) => p.displayName).join(", ")}` : ""}`);
  return hit;
}

function stageOf(stages: Stage[], key: string, what: string): Stage {
  const hit = stages.find((x) => x.id.toLowerCase() === key.toLowerCase() || x.displayName.toLowerCase() === key.toLowerCase() || String(x.order) === key);
  if (!hit) throw new AihubError(`${what} stage '${key}' not found; stages: ${stages.map((x) => `${x.order}=${x.displayName}`).join(", ")}`);
  return hit;
}

/** A stage counts as ACC/PRD by its name or its workspace name; the last stage of a pipeline of three or more is production too. */
export function stageEnv(st: Stage, all: Stage[]) {
  const byName = [inferEnv(st.displayName), inferEnv(st.workspaceName ?? "")].find((e) => e !== "dev");
  if (byName) return byName;
  const max = Math.max(...all.map((x) => x.order));
  return all.length >= 3 && st.order === max ? "prd" : "dev";
}

export async function deploymentCmd(s: Setup, sub: string | undefined): Promise<void> {
  const client = makeClient(s.ctx, s.v);
  if (sub === "list" || !sub) {
    const all = await client.list<{ id: string; displayName: string; description?: string }>("/deploymentPipelines");
    return emit(s, all, all.length ? toTable([["id", "name"], ...all.map((p) => [p.id, p.displayName])]) : "no deployment pipelines visible for this account");
  }
  const p = await pipeline(client, need(s.v, "pipeline", "name|id"));
  const stages = (await client.list<Stage>(`/deploymentPipelines/${p.id}/stages`)).sort((a, b) => a.order - b.order);
  if (sub === "stages") {
    return emit(s, stages, [`${stages.length} stage(s) of ${p.displayName}`, toTable([["order", "stage", "workspace", "stage env"], ...stages.map((x) => [String(x.order), x.displayName, x.workspaceName ?? "-", stageEnv(x, stages)])])].join("\n"));
  }
  if (sub === "deploy") {
    const from = stageOf(stages, need(s.v, "from-stage", "stage name|order"), "source");
    const to = stageOf(stages, need(s.v, "to-stage", "stage name|order"), "target");
    const env = stageEnv(to, stages);
    guardEnv({ name: `${to.displayName}${to.workspaceName ? ` / ${to.workspaceName}` : ""}`, environment: env }, s.v["allow-env"] as string | undefined);
    const body = { sourceStageId: from.id, targetStageId: to.id, ...(s.v.note ? { note: s.v.note } : {}) };
    if (s.v["dry-run"]) return dryRun(s, [`deploy ${p.displayName}: ${from.displayName} -> ${to.displayName} (${env})`]);
    await client.lro("POST", `/deploymentPipelines/${p.id}/deploy`, body);
    return emit(s, { deployed: [from.id, to.id] }, `deployed ${p.displayName}: ${from.displayName} -> ${to.displayName}`);
  }
  throw new AihubError("usage: aihub fabric deployment list|stages|deploy --pipeline P [--from-stage S --to-stage T]");
}

// ---- read-only look-ups an agent needs while testing: columns, variable values ----------------------

const DFS = "https://onelake.dfs.fabric.microsoft.com";
const dfsUrl = (wsId: string, itemId: string, path: string) => `${DFS}/${wsId}/${itemId}/${path.split("/").map(encodeURIComponent).join("/")}`;

export interface TableColumns {
  table: string;
  columns: { name: string; type: string; nullable: boolean }[];
  /** the Delta commit the schema came from */
  version?: number;
  /** why there are no columns */
  missing?: string;
}

/** The columns of a Delta table from the newest commit of its _delta_log that holds metaData (no Spark, no SQL endpoint). */
export async function deltaColumns(client: FabricClient, wsId: string, lhId: string, table: string): Promise<TableColumns> {
  const dir = table.replace(/\./g, "/");
  let logs: { name: string }[];
  try {
    logs = await oneLakeListDir(client, wsId, lhId, `Tables/${dir}/_delta_log`);
  } catch (e) {
    if (e instanceof FabricHttpError && e.status === 404) return { table, columns: [], missing: `no table '${table}' (Tables/${dir} not found); list them with: aihub fabric lakehouse tables` };
    throw e;
  }
  const commits = logs
    .map((l) => l.name.split("/").pop() ?? "")
    .filter((n) => /^\d{20}\.json$/.test(n))
    .sort()
    .reverse();
  for (const n of commits.slice(0, 25)) {
    const r = await client.request("GET", dfsUrl(wsId, lhId, `Tables/${dir}/_delta_log/${n}`), undefined, { storage: true, accept: "*/*" });
    for (const line of String(r.text ?? "").split("\n")) {
      if (!line.includes('"metaData"')) continue;
      const schema = JSON.parse(JSON.parse(line).metaData.schemaString) as { fields: { name: string; type: unknown; nullable?: boolean }[] };
      return { table, version: Number(n.slice(0, 20)), columns: schema.fields.map((f) => ({ name: f.name, type: typeof f.type === "string" ? f.type : JSON.stringify(f.type), nullable: f.nullable !== false })) };
    }
  }
  return { table, columns: [], missing: `the newest ${Math.min(commits.length, 25)} commit(s) of ${table} hold no schema (it is in a checkpoint); read it with: aihub fabric sql --item <lakehouse> --query "select top 1 * from ${table}"` };
}

async function oneLakeListDir(client: FabricClient, wsId: string, lhId: string, dir: string): Promise<{ name: string }[]> {
  const out: { name: string }[] = [];
  let cont: string | undefined;
  for (let i = 0; i < 50; i++) {
    const url = `${DFS}/${wsId}?resource=filesystem&recursive=false&directory=${encodeURIComponent(`${lhId}/${dir}`)}${cont ? `&continuation=${encodeURIComponent(cont)}` : ""}`;
    const r = await client.request("GET", url, undefined, { storage: true });
    for (const p of (r.data?.paths ?? []) as { name: string }[]) out.push({ name: p.name });
    cont = r.headers.get("x-ms-continuation") ?? undefined;
    if (!cont) break;
  }
  return out;
}

/** aihub fabric lakehouse columns --lakehouse L [--table T[,U]]: name, type and nullable per column; without --table every table (at most 30). */
export async function lakehouseColumns(s: Setup): Promise<void> {
  const client = makeClient(s.ctx, s.v);
  const t = await target(s, client, false);
  const lh = await client.resolveItem(t.id, need(s.v, "lakehouse", "name|id"), "Lakehouse");
  let tables = String(s.v.table ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
  if (!tables.length) {
    const listed = await client.list<{ name: string }>(`/workspaces/${t.id}/lakehouses/${lh.id}/tables`).catch(async () => (await oneLakeListDir(client, t.id, lh.id, "Tables")).map((p) => ({ name: p.name.split("/").pop() ?? "" })));
    tables = listed.map((x) => x.name).filter(Boolean).slice(0, 30);
  }
  const out = await Promise.all(tables.map((x) => deltaColumns(client, t.id, lh.id, x)));
  const text = out.map((c) => (c.missing ? `${c.table}: ${c.missing}` : [`${c.table} (${c.columns.length} column(s), Delta version ${c.version})`, ...c.columns.map((x) => `  ${x.name} ${x.type}${x.nullable ? "" : " not null"}`)].join("\n")));
  emit(s, { lakehouse: lh.displayName, tables: out }, [`columns in ${lh.displayName} (${where(t)}) [source: Delta log in OneLake]`, ...text].join("\n"));
}

/** aihub fabric lakehouse history --lakehouse L --table T [--top N]: the newest Delta commits (when, operation, rows written). */
export async function lakehouseHistory(s: Setup): Promise<void> {
  const client = makeClient(s.ctx, s.v);
  const t = await target(s, client, false);
  const lh = await client.resolveItem(t.id, need(s.v, "lakehouse", "name|id"), "Lakehouse");
  const table = need(s.v, "table", "table name");
  const dir = table.replace(/\./g, "/");
  const top = Math.max(1, Math.min(Number(s.v.top ?? 10) || 10, 50));
  let logs: { name: string }[];
  try {
    logs = await oneLakeListDir(client, t.id, lh.id, `Tables/${dir}/_delta_log`);
  } catch (e) {
    if (e instanceof FabricHttpError && e.status === 404) throw new AihubError(`no table '${table}' in ${lh.displayName}; list them with: aihub fabric lakehouse tables --workspace ${t.ws.name} --lakehouse ${lh.displayName}`);
    throw e;
  }
  const commits = logs.map((l) => l.name.split("/").pop() ?? "").filter((n) => /^\d{20}\.json$/.test(n)).sort().reverse().slice(0, top);
  const rows = await Promise.all(
    commits.map(async (n) => {
      const r = await client.request("GET", dfsUrl(t.id, lh.id, `Tables/${dir}/_delta_log/${n}`), undefined, { storage: true, accept: "*/*" });
      const info = String(r.text ?? "").split("\n").find((l) => l.includes('"commitInfo"'));
      const c = info ? (JSON.parse(info).commitInfo as { timestamp?: number; operation?: string; operationMetrics?: Record<string, string> }) : {};
      const m = c.operationMetrics ?? {};
      return { version: Number(n.slice(0, 20)), when: c.timestamp ? new Date(c.timestamp).toISOString() : "-", operation: c.operation ?? "-", rowsWritten: m.numOutputRows ?? m.numTargetRowsInserted ?? "-", files: m.numFiles ?? m.numAddedFiles ?? "-" };
    }),
  );
  emit(s, { lakehouse: lh.displayName, table, commits: rows }, rows.length ? [`newest ${rows.length} commit(s) of ${table} in ${lh.displayName} (${where(t)}) [source: Delta log]`, toTable([["version", "when (UTC)", "operation", "rows written", "files"], ...rows.map((x) => [String(x.version), x.when, x.operation, String(x.rowsWritten), String(x.files)])])].join("\n") : `${table} has no commits in its Delta log`);
}

export interface UdfFunction {
  name: string;
  parameters: { name: string; type: string }[];
  returns?: string;
}

/** The functions of a User Data Functions item from its Python parts: every def under @udf.function(), with parameters and types. */
export function udfFunctions(code: string): UdfFunction[] {
  const out: UdfFunction[] = [];
  const re = /@\w+\.function\([^)]*\)\s*(?:@[^\n]*\n\s*)*def\s+(\w+)\s*\(([\s\S]*?)\)\s*(?:->\s*([^:]+))?:/g;
  for (const m of code.matchAll(re)) {
    const parameters = m[2]
      .split(",")
      .map((p) => p.trim())
      .filter((p) => p && !p.startsWith("*"))
      .map((p) => {
        const [name, rest] = p.split(":");
        return { name: name.trim(), type: (rest ?? "-").split("=")[0].trim() || "-" };
      })
      .filter((p) => p.name !== "self");
    out.push({ name: m[1], parameters, ...(m[3] ? { returns: m[3].trim() } : {}) });
  }
  return out;
}

/** aihub fabric udf show --item U: functions with parameters, the connections (alias -> item), the libraries and the item's state; read-only. */
export async function udfShow(s: Setup): Promise<void> {
  const client = makeClient(s.ctx, s.v);
  const t = await target(s, client, false);
  const it = await client.resolveItem(t.id, need(s.v, "item", "user data functions item name|id"), "UserDataFunction");
  const r = await client.lro("POST", `/workspaces/${t.id}/items/${it.id}/getDefinition`);
  const parts = (r.data?.definition?.parts ?? []) as { path: string; payload?: string }[];
  const fns = parts.filter((p) => p.path.endsWith(".py")).flatMap((p) => udfFunctions(decode(p)));
  const json = parts.filter((p) => p.path.endsWith(".json")).map((p) => {
    try {
      return JSON.parse(decode(p)) as Record<string, unknown>;
    } catch {
      return {};
    }
  });
  const conns = json.flatMap((j) => ((j.connectedDataSources ?? j.connections ?? []) as { alias?: string; artifactId?: string; workspaceId?: string; sourceType?: string }[]));
  const libs = json.flatMap((j) => (((j.libraries as { public?: { name: string; version?: string }[] } | undefined)?.public ?? []) as { name: string; version?: string }[]));
  const props = await client
    .request("GET", `/workspaces/${t.id}/userDataFunctions/${it.id}`)
    .then((x) => ((x.data as { properties?: Record<string, unknown> })?.properties ?? {}) as Record<string, unknown>)
    .catch(() => ({}) as Record<string, unknown>);
  const lines = [
    `${it.displayName} (${where(t)}): ${fns.length} function(s); code: aihub fabric item definition --workspace ${t.ws.name} --item ${it.displayName} --part function_app.py`,
    ...fns.map((f) => `  ${f.name}(${f.parameters.map((p) => `${p.name}: ${p.type}`).join(", ")})${f.returns ? ` -> ${f.returns}` : ""}`),
    conns.length ? `connections: ${conns.map((c) => `${c.alias ?? "-"} -> ${c.sourceType ?? "item"} ${c.artifactId ?? "-"}`).join("; ")}` : "connections: none",
    ...(libs.length ? [`libraries: ${libs.map((l) => `${l.name}${l.version ? `==${l.version}` : ""}`).join(", ")}`] : []),
    ...(Object.keys(props).length ? [`state: ${Object.entries(props).map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v) : String(v)}`).join(", ")}`] : []),
    `test one (dev/test workspace only): aihub fabric udf invoke --workspace ${t.ws.name} --item ${it.displayName} --function <name> --args-file params.json`,
  ];
  emit(s, { item: it.displayName, functions: fns, connections: conns, libraries: libs, properties: props }, lines.join("\n"));
}

interface VariableRow {
  name: string;
  type: string;
  value: unknown;
  note?: string;
  /** the value per value set that overrides it */
  overrides: Record<string, unknown>;
}

const decode = (p: { payload?: string }) => Buffer.from(p.payload ?? "", "base64").toString("utf8").replace(/^﻿/, "");

/** The variables of a variable library definition: default value and the value per value set. */
export function variableRows(parts: { path: string; payload?: string }[]): { rows: VariableRow[]; valueSets: string[] } {
  const vars = parts.find((p) => /(^|\/)variables\.json$/i.test(p.path));
  const list = (vars ? (JSON.parse(decode(vars)).variables ?? []) : []) as { name: string; type?: string; value?: unknown; note?: string }[];
  const rows: VariableRow[] = list.map((v) => ({ name: v.name, type: v.type ?? "-", value: v.value, ...(v.note ? { note: v.note } : {}), overrides: {} }));
  const valueSets: string[] = [];
  for (const p of parts.filter((x) => /(^|\/)valueSets\/[^/]+\.json$/i.test(x.path))) {
    const vs = JSON.parse(decode(p)) as { name?: string; variableOverrides?: { name: string; value: unknown }[] };
    const name = vs.name ?? p.path.split("/").pop()!.replace(/\.json$/i, "");
    valueSets.push(name);
    for (const o of vs.variableOverrides ?? []) {
      const r = rows.find((x) => x.name === o.name);
      if (r) r.overrides[name] = o.value;
    }
  }
  return { rows, valueSets };
}

/** aihub fabric variables --workspace W --item L: the values of a variable library (read-only), the active value set marked. */
export async function variablesCmd(s: Setup): Promise<void> {
  const client = makeClient(s.ctx, s.v);
  const t = await target(s, client, false);
  const lib = await client.resolveItem(t.id, need(s.v, "item", "variable library name|id"), "VariableLibrary");
  const r = await client.lro("POST", `/workspaces/${t.id}/items/${lib.id}/getDefinition`);
  const { rows, valueSets } = variableRows((r.data?.definition?.parts ?? []) as { path: string; payload?: string }[]);
  const active = await client
    .request("GET", `/workspaces/${t.id}/variableLibraries/${lib.id}`)
    .then((x) => String((x.data as { properties?: { activeValueSetName?: string } })?.properties?.activeValueSetName ?? ""))
    .catch(() => "");
  const show = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));
  const head = ["name", "type", "default", ...valueSets.map((v) => (v === active ? `${v} (active)` : v))];
  emit(
    s,
    { library: lib.displayName, activeValueSet: active || undefined, valueSets, variables: rows },
    rows.length
      ? [`${rows.length} variable(s) in ${lib.displayName} (${where(t)})${active ? `; active value set: ${active}` : ""}`, toTable([head, ...rows.map((x) => [x.name, x.type, show(x.value), ...valueSets.map((v) => (v in x.overrides ? show(x.overrides[v]) : "-"))])])].join("\n")
      : `${lib.displayName} has no variables`,
  );
}

// ---- auth: who am I, service principals ----------------------------------------------------------

export async function authCmd(s: Setup, pos: string[]): Promise<void> {
  const deps = { env: s.ctx.env, fetch: s.ctx.fetch, exec: s.ctx.exec, now: s.ctx.now, tokenCache: s.ctx.tokenCache };
  const file = loadSpFile(deps);
  if (pos[1] === "status" || pos[0] === "status" || !pos[0]) {
    const id = new FabricIdentity(deps, s.v.sp as string | undefined);
    const ident = id.resolve();
    const lines = [`identity: ${describeIdentity(ident)}`];
    let expires: number | undefined;
    try {
      expires = await id.expiry("fabric");
      if (expires) lines.push(`token expires: ${new Date(expires).toISOString()}`);
      else lines.push("token expiry: managed by az / the token you supplied");
    } catch (e) {
      lines.push(`sign-in failed: ${(e as Error).message}`);
    }
    lines.push(`registered service principals: ${Object.keys(file.principals).join(", ") || "none"}${file.default ? ` (default ${file.default})` : ""}`);
    return emit(s, { identity: identityJson(ident), expires, registered: Object.keys(file.principals), default: file.default }, lines.join("\n"));
  }
  if (pos[0] !== "sp") throw new AihubError("usage: aihub fabric auth status | sp add|list|remove|default|test");
  const act = pos[1];
  const name = pos[2];
  const nameOf = () => {
    if (!name) throw new AihubError(`usage: aihub fabric auth sp ${act} <name>`);
    return name;
  };
  if (act === "list") {
    const rows = Object.entries(file.principals).map(([n, p]) => [n, p.tenant, p.clientId, p.secretRef.startsWith("kv://") ? p.secretRef : p.secretRef.startsWith("cert:") ? "certificate" : "credential store", n === file.default ? "default" : ""]);
    return emit(s, file, rows.length ? toTable([["name", "tenant", "client id", "secret", ""], ...rows]) : "no service principals registered; add one with: aihub fabric auth sp add <name> --tenant T --client-id C --secret-from-stdin");
  }
  if (act === "add") {
    const n = nameOf();
    const tenant = need(s.v, "tenant", "tenant id");
    const clientId = need(s.v, "client-id", "application (client) id");
    const kinds = ["secret-from-stdin", "cert", "keyvault"].filter((k) => s.v[k]);
    if (kinds.length !== 1) throw new AihubError("give exactly one of --secret-from-stdin, --cert <pem file> or --keyvault kv://<vault>/<secret>");
    let secretRef: string;
    if (s.v.cert) secretRef = `cert:${s.v.cert as string}`;
    else if (s.v.keyvault) {
      secretRef = s.v.keyvault as string;
      if (!/^kv:\/\/[^/]+\/[^/]+$/.test(secretRef)) throw new AihubError(`--keyvault must look like kv://<vault>/<secret>, not '${secretRef}'`);
    } else {
      const secret = (s.ctx.stdin ? s.ctx.stdin() : readFileSync(0, "utf8")).trim();
      if (!secret) throw new AihubError("no secret on stdin: pipe it in, for example: echo $SECRET | aihub fabric auth sp add ...");
      if (s.v["dry-run"]) return dryRun(s, [`register service principal ${n} (client ${clientId}) with a secret in the credential store`]);
      storeSecret(deps, n, secret);
      secretRef = `store:${n}`;
    }
    if (s.v["dry-run"]) return dryRun(s, [`register service principal ${n} (client ${clientId}) with ${secretRef}`]);
    file.principals[n] = { tenant, clientId, secretRef };
    saveSpFile(deps, file);
    return emit(s, { added: n }, `registered service principal ${n} (client ${clientId}); test it with: aihub fabric auth sp test ${n}`);
  }
  if (act === "remove") {
    const n = nameOf();
    if (!file.principals[n]) throw new AihubError(`service principal '${n}' is not registered`);
    delete file.principals[n];
    if (file.default === n) file.default = undefined;
    saveSpFile(deps, file);
    return emit(s, { removed: n }, `removed service principal ${n} (a secret in the credential store is not deleted: remove the '${n}' entry there too)`);
  }
  if (act === "default") {
    if (s.v.clear) {
      file.default = undefined;
      saveSpFile(deps, file);
      return emit(s, { default: null }, "no default service principal: the az user is used again");
    }
    const n = nameOf();
    if (!file.principals[n]) throw new AihubError(`service principal '${n}' is not registered`);
    file.default = n;
    saveSpFile(deps, file);
    return emit(s, { default: n }, `default service principal: ${n}`);
  }
  if (act === "test") {
    const n = nameOf();
    const id = new FabricIdentity(deps, n);
    id.resolve();
    const client = new FabricClient(() => id.token("fabric"), s.ctx.fetch, { sleep: s.ctx.sleep, waitScale: s.ctx.env.AIHUB_POLL_MS === "0" ? 0 : 1, identity: id });
    const ws = await client.workspaces();
    return emit(s, { ok: true, workspaces: ws.length }, `service principal ${n} signed in and sees ${ws.length} workspace(s)`);
  }
  throw new AihubError("usage: aihub fabric auth sp add|list|remove|default|test");
}

const describeIdentity = describe;
void FabricHttpError;
