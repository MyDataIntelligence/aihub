import { describe, expect, it } from "vitest";
import { copyDestinations, hasCopyActivity } from "../src/lib/fabric-sql-refresh.js";
import { main } from "../src/router.js";
import { ctxFor, fakeFetch, makeRepo, sh, tmp, write, type Route } from "./helpers.js";

const WS = "22222222-2222-2222-2222-222222222222";
const ACC = "33333333-3333-3333-3333-333333333333";
const LH = "aaaaaaaa-0000-0000-0000-000000000001";
const SRC = "aaaaaaaa-0000-0000-0000-000000000002";
const EP = "eeeeeeee-0000-0000-0000-000000000001";
const team = (extra = "") => `version: 1
fabric:
${extra}  workspaces:
    - { name: DEV-test-project, id: ${WS}, environment: dev }
    - { name: ACC-test-project, id: ${ACC}, environment: acc }
`;
const lakeConn = (id: string, ws = WS) => ({ type: "Lakehouse", typeProperties: { workspaceId: ws, artifactId: id, rootFolder: "Tables" } });
const COPYJOB = { properties: { jobMode: "Batch", source: { type: "LakehouseTable", connectionSettings: lakeConn(SRC) }, destination: { type: "LakehouseTable", connectionSettings: lakeConn(LH) } }, activities: [] };
const PIPE_COPY = { properties: { activities: [{ name: "c", type: "Copy", typeProperties: { source: { datasetSettings: { linkedService: { properties: lakeConn(SRC) } } }, sink: { datasetSettings: { linkedService: { properties: lakeConn(LH) } } } } }] } };
const PIPE_WAIT = { properties: { activities: [{ name: "w", type: "Wait", typeProperties: { waitTimeInSeconds: 1 } }] } };
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64");

function world(defs: Record<string, unknown>, opts: { copyEnded?: string } = {}) {
  const st = { refreshes: 0 };
  const items = [
    { id: "cj-1", displayName: "cj_orders", type: "CopyJob" },
    { id: "pl-1", displayName: "pl_copy", type: "DataPipeline" },
    { id: "pl-2", displayName: "pl_wait", type: "DataPipeline" },
    { id: LH, displayName: "lh_dest", type: "Lakehouse" },
    { id: SRC, displayName: "lh_src", type: "Lakehouse" },
  ];
  const routes: Route[] = [
    { match: /\/workspaces\/[0-9a-f-]+\/items(\?type=CopyJob)?$/, respond: (c: any) => ({ body: { value: /type=CopyJob/.test(c.url) ? items.filter((i) => i.type === "CopyJob") : items } }) } as any,
    { method: "POST", match: /\/items\/([a-z0-9-]+)\/jobs\/instances\?jobType=\w+$/, respond: (c: any) => ({ status: 202, headers: { location: `https://api.fabric.microsoft.com/v1/workspaces/${WS}/items/${/items\/([a-z0-9-]+)\/jobs/.exec(c.url)![1]}/jobs/instances/job-1` } }) } as any,
    { match: /\/items\/[a-z0-9-]+\/jobs\/instances\/job-1$/, respond: () => ({ body: { id: "job-1", status: "Completed", startTimeUtc: "2026-11-28T10:00:00Z", endTimeUtc: "2026-11-28T10:01:00Z" } }) } as any,
    { match: /\/items\/cj-1\/jobs\/instances$/, respond: () => ({ body: { value: opts.copyEnded ? [{ id: "j0", status: "Completed", endTimeUtc: opts.copyEnded }] : [] } }) } as any,
    { method: "POST", match: /\/items\/([a-z0-9-]+)\/getDefinition$/, respond: (c: any) => {
      const id = /items\/([a-z0-9-]+)\/getDefinition/.exec(c.url)![1];
      const path = id.startsWith("cj") ? "copyjob-content.json" : "pipeline-content.json";
      return { body: { definition: { parts: [{ path, payload: b64(defs[id]), payloadType: "InlineBase64" }, { path: ".platform", payload: b64({}), payloadType: "InlineBase64" }] } } };
    } } as any,
    { match: new RegExp(`/lakehouses/${LH}$`), respond: () => ({ body: { id: LH, displayName: "lh_dest", properties: { sqlEndpointProperties: { id: EP, connectionString: "abc.datawarehouse.fabric.microsoft.com" } } } }) } as any,
    { method: "POST", match: new RegExp(`/sqlEndpoints/${EP}/refreshMetadata$`), respond: () => (st.refreshes++, { body: { value: [{ tableName: "orders", status: "Success" }, { tableName: "customers", status: "NotRun" }] } }) } as any,
  ];
  return { st, routes };
}

async function run(teamText: string, args: string[], w: ReturnType<typeof world>, env: Record<string, string> = {}, sql?: any) {
  const { dir } = makeRepo();
  write(dir, ".agents/skills/_shared/references/team.yaml", teamText);
  sh(dir, ["add", "."]);
  sh(dir, ["commit", "-m", "team"]);
  const { fn, calls } = fakeFetch(w.routes);
  const { ctx, lines, errs } = ctxFor(dir, fn);
  ctx.env = { AIHUB_FABRIC_TOKEN: "t", AIHUB_SQL_TOKEN: "s", AIHUB_POLL_MS: "0", AIHUB_CONFIG_HOME: tmp(), ...env };
  if (sql) (ctx as any).sql = sql;
  const code = await main(["fabric", ...args], ctx);
  return { code, out: lines.join("\n"), errs, calls };
}

describe("where a copy writes to", () => {
  it("the destination lakehouse of a Copy job and the sink of a pipeline's Copy activity, never the source", () => {
    expect(copyDestinations(COPYJOB, WS)).toEqual([{ workspaceId: WS, lakehouseId: LH }]);
    expect(copyDestinations(PIPE_COPY, WS)).toEqual([{ workspaceId: WS, lakehouseId: LH }]);
    expect(copyDestinations({ properties: { destination: { connectionSettings: { type: "Lakehouse", typeProperties: { artifactId: LH } } } } }, WS)).toEqual([{ workspaceId: WS, lakehouseId: LH }]);
    expect(copyDestinations({ properties: { destination: { connectionSettings: { type: "Warehouse", typeProperties: { artifactId: LH } } } } }, WS)).toEqual([]);
    expect(hasCopyActivity(PIPE_COPY)).toBe(true);
    expect(hasCopyActivity(PIPE_WAIT)).toBe(false);
  });
});

describe("the SQL endpoint after a copy", () => {
  it("fabric run of a Copy job: after it completed, the SQL endpoint of the lakehouse it wrote to is refreshed, one line", async () => {
    const w = world({ "cj-1": COPYJOB });
    const r = await run(team(), ["run", "--workspace", "DEV-test-project", "--item", "cj_orders", "--wait"], w);
    expect(r.code).toBe(0);
    expect(r.calls.some((c) => c.method === "POST" && /jobType=CopyJob$/.test(c.url))).toBe(true);
    expect(r.out).toContain("refreshed SQL endpoint of lh_dest (2 tables)");
    expect(w.st.refreshes).toBe(1);
  });

  it("several items in one call: a pipeline with a Copy activity refreshes, a pipeline without one does not; each lakehouse once", async () => {
    const w = world({ "cj-1": COPYJOB, "pl-1": PIPE_COPY, "pl-2": PIPE_WAIT });
    const r = await run(team(), ["run", "--workspace", "DEV-test-project", "--item", "cj_orders", "--item", "pl_copy", "--item", "pl_wait", "--wait"], w);
    expect(r.code).toBe(0);
    expect(w.st.refreshes).toBe(1);
    expect(r.out.match(/refreshed SQL endpoint of lh_dest/g)).toHaveLength(1);
  });

  it("fabric.refreshSqlEndpointAfterCopy: false switches it off", async () => {
    const w = world({ "cj-1": COPYJOB });
    const r = await run(team("  refreshSqlEndpointAfterCopy: false\n"), ["run", "--workspace", "DEV-test-project", "--item", "cj_orders", "--wait"], w);
    expect(r.code).toBe(0);
    expect(w.st.refreshes).toBe(0);
    expect(r.out).not.toContain("refreshed SQL endpoint");
  });

  it("sql-endpoint refresh by hand; in ACC it runs (metadata, no Spark) and says so", async () => {
    const w = world({});
    const dev = await run(team(), ["sql-endpoint", "refresh", "--workspace", "DEV-test-project", "--lakehouse", "lh_dest"], w);
    expect(dev.out).toBe("refreshed SQL endpoint of lh_dest (2 tables)");
    const acc = await run(team(), ["sql-endpoint", "refresh", "--workspace", "ACC-test-project", "--lakehouse", "lh_dest"], world({}));
    expect(acc.out).toContain("in ACC-test-project (ACC: metadata only, no Spark)");
  });

  it("fabric sql through the endpoint: refreshes first when a Copy job wrote into the lakehouse since this PC last refreshed; then not again", async () => {
    const w = world({ "cj-1": COPYJOB }, { copyEnded: "2026-11-28T09:00:00Z" });
    const env = { AIHUB_FABRIC_SQL_ROUTE: "endpoint", AIHUB_CONFIG_HOME: tmp() };
    const sql = async () => ({ columns: ["n"], rows: [[3]] });
    const first = await run(team(), ["sql", "--workspace", "DEV-test-project", "--item", "lh_dest", "--query", "select count(*) as n from orders"], w, env, sql);
    expect(first.out).toContain("refreshed SQL endpoint of lh_dest");
    expect(first.out).toContain("first: cj_orders copied into it after the last refresh");
    expect(w.st.refreshes).toBe(1);
    const second = await run(team(), ["sql", "--workspace", "DEV-test-project", "--item", "lh_dest", "--query", "select count(*) as n from orders"], w, env, sql);
    expect(second.out).not.toContain("refreshed SQL endpoint");
    expect(w.st.refreshes).toBe(1);
  });
});
