import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { configHome } from "./configHome.js";
import { inferEnv, type FabricClient } from "./fabric.js";

/**
 * The SQL analytics endpoint of a lakehouse shows new tables and rows only after its metadata sync. After a copy (a Copy job, or a
 * pipeline with a Copy activity) into a lakehouse aihub refreshes that metadata through the Fabric REST API
 * (POST /workspaces/{ws}/sqlEndpoints/{id}/refreshMetadata): HTTPS, so it also works where port 1433 is closed, and no Spark.
 * Teams switch it off with `fabric.refreshSqlEndpointAfterCopy: false`. Livy reads the Delta tables directly and needs no refresh.
 */

export interface LakehouseRef {
  workspaceId: string;
  lakehouseId: string;
}

/** On unless team.yaml says `fabric.refreshSqlEndpointAfterCopy: false`. */
export const refreshAfterCopy = (team: unknown): boolean => (team as { fabric?: { refreshSqlEndpointAfterCopy?: unknown } } | undefined)?.fabric?.refreshSqlEndpointAfterCopy !== false;

/**
 * The lakehouses a copy writes to, from the item's definition: the `destination` of a Copy job, the `sink` of a pipeline's Copy
 * activities. Only Lakehouse connections count; without a workspace id the copy writes into its own workspace.
 */
export function copyDestinations(definition: unknown, ownWorkspaceId: string): LakehouseRef[] {
  const out = new Map<string, LakehouseRef>();
  const add = (o: any) => {
    const tp = o?.typeProperties ?? o;
    const id = tp?.artifactId;
    if (typeof id !== "string" || !id) return;
    const ws = typeof tp?.workspaceId === "string" && tp.workspaceId ? tp.workspaceId : ownWorkspaceId;
    out.set(`${ws}/${id}`.toLowerCase(), { workspaceId: ws, lakehouseId: id });
  };
  // inside a destination or sink: every Lakehouse connection (connectionSettings, linkedService properties)
  const collect = (v: any) => {
    if (!v || typeof v !== "object") return;
    if (Array.isArray(v)) return v.forEach(collect);
    if (String(v.type ?? "").toLowerCase() === "lakehouse" && (v.typeProperties?.artifactId || v.artifactId)) add(v);
    for (const x of Object.values(v)) collect(x);
  };
  const walk = (v: any, inCopy: boolean) => {
    if (!v || typeof v !== "object") return;
    if (Array.isArray(v)) return v.forEach((x) => walk(x, inCopy));
    const copyActivity = String(v.type ?? "") === "Copy";
    for (const [k, x] of Object.entries(v)) {
      if ((k === "destination" || (k === "sink" && (inCopy || copyActivity))) && x && typeof x === "object") collect(x);
      else walk(x, inCopy || copyActivity);
    }
  };
  walk(definition, false);
  return [...out.values()];
}

/** A pipeline definition with at least one Copy activity (only those make a pipeline a copy). */
export const hasCopyActivity = (definition: unknown): boolean => JSON.stringify(definition ?? {}).includes('"type":"Copy"');

/** The JSON parts of an item definition (getDefinition), decoded. */
export async function definitionJson(client: FabricClient, workspaceId: string, itemId: string): Promise<unknown[]> {
  const r = await client.lro("POST", `/workspaces/${workspaceId}/items/${itemId}/getDefinition`);
  const parts = (r.data?.definition?.parts ?? []) as { path: string; payload: string }[];
  return parts
    .filter((p) => p.path.endsWith(".json") && !p.path.endsWith(".platform"))
    .map((p) => {
      try {
        return JSON.parse(Buffer.from(p.payload, "base64").toString("utf8"));
      } catch {
        return undefined;
      }
    })
    .filter((x) => x !== undefined);
}

export interface RefreshResult {
  lakehouse: string;
  workspace: string;
  tables: number;
  failed: string[];
  line: string;
}

/** Refreshes the SQL endpoint metadata of one lakehouse; one line for the output. ACC/PRD is allowed (metadata, no Spark) and said. */
export async function refreshSqlEndpoint(client: FabricClient, ref: LakehouseRef, env: NodeJS.ProcessEnv, now = Date.now(), names?: { workspace?: string; lakehouse?: string }): Promise<RefreshResult> {
  const lh = (await client.request("GET", `/workspaces/${ref.workspaceId}/lakehouses/${ref.lakehouseId}`)).data as { displayName?: string; properties?: { sqlEndpointProperties?: { id?: string } } };
  const lakehouse = names?.lakehouse ?? lh.displayName ?? ref.lakehouseId;
  const workspace = names?.workspace ?? ref.workspaceId;
  const ep = lh.properties?.sqlEndpointProperties?.id;
  if (!ep) return { lakehouse, workspace, tables: 0, failed: [], line: `SQL endpoint of ${lakehouse} not refreshed: it has no SQL endpoint yet (still provisioning)` };
  const r = await client.lro("POST", `/workspaces/${ref.workspaceId}/sqlEndpoints/${ep}/refreshMetadata`, {});
  const rows = ((r.data?.value ?? []) as { tableName?: string; status?: string; error?: { message?: string } }[]);
  const failed = rows.filter((x) => /fail/i.test(String(x.status ?? ""))).map((x) => `${x.tableName}: ${x.error?.message ?? x.status}`);
  rememberRefresh(env, ref, now);
  const stage = inferEnv(workspace);
  const where = stage !== "dev" ? ` in ${workspace} (${stage.toUpperCase()}: metadata only, no Spark)` : "";
  return { lakehouse, workspace, tables: rows.length, failed, line: `refreshed SQL endpoint of ${lakehouse}${where} (${rows.length} table${rows.length === 1 ? "" : "s"}${failed.length ? `; ${failed.length} failed: ${failed.slice(0, 3).join("; ")}` : ""})` };
}

// ---- when this PC last refreshed a lakehouse's endpoint (to refresh before a query only after a newer copy) ----

const memoryFile = (env: NodeJS.ProcessEnv) => join(configHome(env), "fabric-sql-refresh.json");
function readMemory(env: NodeJS.ProcessEnv): Record<string, string> {
  try {
    return existsSync(memoryFile(env)) ? (JSON.parse(readFileSync(memoryFile(env), "utf8")) as Record<string, string>) : {};
  } catch {
    return {};
  }
}
const key = (r: LakehouseRef) => `${r.workspaceId}/${r.lakehouseId}`.toLowerCase();

export function lastRefresh(env: NodeJS.ProcessEnv, ref: LakehouseRef): number {
  const t = Date.parse(readMemory(env)[key(ref)] ?? "");
  return Number.isFinite(t) ? t : 0;
}

function rememberRefresh(env: NodeJS.ProcessEnv, ref: LakehouseRef, now: number): void {
  try {
    const m = readMemory(env);
    m[key(ref)] = new Date(now).toISOString();
    mkdirSync(configHome(env), { recursive: true });
    writeFileSync(memoryFile(env), JSON.stringify(m));
  } catch {
    /* without the memory the next query refreshes again, which is only slower */
  }
}

/**
 * After a completed Copy job or pipeline: the SQL endpoints of the lakehouses it copied into, refreshed (each once). Returns one
 * line per lakehouse; a failure is a line too, never an error of the run. Nothing for other items, or when the team switched it off.
 */
export async function refreshAfterCopyRun(
  client: FabricClient,
  workspaceId: string,
  workspaceName: string,
  item: { id: string; type: string; displayName: string },
  team: unknown,
  env: NodeJS.ProcessEnv,
  done: Set<string> = new Set(),
): Promise<string[]> {
  if (!refreshAfterCopy(team) || !["CopyJob", "DataPipeline"].includes(item.type)) return [];
  let defs: unknown[];
  try {
    defs = await definitionJson(client, workspaceId, item.id);
  } catch (e) {
    return item.type === "CopyJob" ? [`SQL endpoint not refreshed after ${item.displayName}: its definition could not be read (${(e as Error).message.split("\n")[0].slice(0, 120)})`] : [];
  }
  if (item.type === "DataPipeline" && !defs.some(hasCopyActivity)) return [];
  const lines: string[] = [];
  for (const ref of defs.flatMap((d) => copyDestinations(d, workspaceId))) {
    const k = `${ref.workspaceId}/${ref.lakehouseId}`.toLowerCase();
    if (done.has(k)) continue;
    done.add(k);
    try {
      lines.push((await refreshSqlEndpoint(client, ref, env, Date.now(), ref.workspaceId === workspaceId ? { workspace: workspaceName } : undefined)).line);
    } catch (e) {
      lines.push(`SQL endpoint of lakehouse ${ref.lakehouseId} not refreshed: ${(e as Error).message.split("\n")[0].slice(0, 160)}`);
    }
  }
  return lines;
}

/**
 * Before a query through the SQL endpoint of a lakehouse: when a Copy job of this workspace that writes into it finished after this
 * PC last refreshed that endpoint, refresh first. Cheap when nothing copied: one job list per Copy job of the workspace; the
 * definition is read only for a Copy job that ran since. Pipelines with a Copy activity are refreshed after `fabric run`, not here.
 */
export async function refreshIfCopiedSince(client: FabricClient, workspaceId: string, workspaceName: string, lakehouse: { id: string; displayName: string }, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const ref = { workspaceId, lakehouseId: lakehouse.id };
  const since = lastRefresh(env, ref);
  const copies = await client.items(workspaceId, "CopyJob").catch(() => []);
  for (const cj of copies) {
    const jobs = await client.jobs(workspaceId, cj.id).catch(() => []);
    const newest = Math.max(0, ...jobs.filter((j) => j.status === "Completed" && j.endTimeUtc).map((j) => Date.parse(`${j.endTimeUtc}${/Z|[+-]\d\d:?\d\d$/.test(j.endTimeUtc!) ? "" : "Z"}`)));
    if (!(newest > since)) continue;
    const defs = await definitionJson(client, workspaceId, cj.id).catch(() => []);
    const writesHere = defs.flatMap((d) => copyDestinations(d, workspaceId)).some((d) => d.workspaceId.toLowerCase() === workspaceId.toLowerCase() && d.lakehouseId.toLowerCase() === lakehouse.id.toLowerCase());
    if (!writesHere) continue;
    const r = await refreshSqlEndpoint(client, ref, env, Date.now(), { workspace: workspaceName, lakehouse: lakehouse.displayName });
    return `${r.line} first: ${cj.displayName} copied into it after the last refresh`;
  }
  return undefined;
}
