import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { branchLabel, branchWorkspace, branchWorkspaceNames, isFeatureBranch, pysparkDeleteRefusals, sqlNoDeleteGuard, classifyError, codeRefusals, errorsOnly, failedCell, normalizedName, parseSqlHost, searchLines, sparkStage, sqlGuard, stagesSummary, tailLines } from "../src/lib/fabric-diag.js";
import { isDroppedConnection, parseSqlJson } from "../src/lib/fabric-sql-fallback.js";
import { endpointUnreachableUntil, isEndpointUnreachable, rememberEndpointUnreachable, routeLine, splitStatements, sqlRouteSetting, toSparkSql } from "../src/lib/fabric-sql-route.js";
import { keepWarmMs, reaperStep, reusable } from "../src/lib/fabric-livy-warm.js";
import { makeFabricAuth } from "../src/lib/fabric.js";
import { buildTestPlan, testStrategy } from "../src/lib/fabric-testplan.js";
import { main } from "../src/router.js";
import { ctxFor, fakeFetch, makeRepo, sh, tmp, write, type Route } from "./helpers.js";

const WS = "11111111-1111-1111-1111-111111111111";
const ACC = "33333333-3333-3333-3333-333333333333";
const TEAM = `version: 1
repositories:
  - name: test-repo
    defaultTarget: main
fabric:
  branchWorkspacePrefixes: [team data]
  workspaces:
    - { name: DEV-test-project, id: ${WS}, environment: dev }
    - { name: ACC-test-project, id: ${ACC}, environment: acc }
  workspaceGroups:
    devs: { workspaces: [DEV-test-project], servicePrincipal: ci }
`;
const ENV = { AIHUB_LIVY_KEEP_WARM_SECONDS: "0", AIHUB_FABRIC_TOKEN: "ft", AIHUB_ONELAKE_TOKEN: "ot", AIHUB_POWERBI_TOKEN: "pt", AIHUB_SQL_TOKEN: "sqltok", AIHUB_KUSTO_TOKEN: "kt", AIHUB_POLL_MS: "0" };

function repo(files: Record<string, string> = {}): string {
  const { dir } = makeRepo();
  write(dir, ".agents/skills/_shared/references/team.yaml", TEAM);
  for (const [f, c] of Object.entries(files)) write(dir, f, c);
  sh(dir, ["add", "."]);
  sh(dir, ["commit", "-m", "team"]);
  return dir;
}
function go(routes: Route[], args: string[], o: { dir?: string; setup?: (c: any) => void; env?: Record<string, string> } = {}) {
  const f = fakeFetch(routes);
  const { ctx, lines, errs } = ctxFor(o.dir ?? repo(), f.fn);
  ctx.env = { ...ctx.env, ...ENV, ...(o.env ?? {}) };
  o.setup?.(ctx);
  return main(["fabric", ...args], ctx).then((code) => {
    if (process.env.DBG && !lines.length && errs.length) console.log("ERR", args.join(" "), errs);
    return { code, out: lines.join(String.fromCharCode(10)), errs, calls: f.calls };
  });
}
const get = (re: RegExp, body: unknown, extra: Record<string, unknown> = {}): Route => ({ match: re, respond: () => ({ body, ...extra }) as any });
const send = (method: string, re: RegExp, body: unknown = {}, extra: Record<string, unknown> = {}): Route => ({ method, match: re, respond: () => ({ body, ...extra }) as any });
const text = (re: RegExp, t: string): Route => ({ match: re, respond: () => ({ text: t }) });

const ITEMS = [
  { id: "nb-1", displayName: "nb_load", type: "Notebook" },
  { id: "pl-1", displayName: "pl_main", type: "DataPipeline" },
  { id: "lh-1", displayName: "lh_test", type: "Lakehouse" },
  { id: "wh-1", displayName: "wh_test", type: "Warehouse" },
  { id: "udf-1", displayName: "udf_calc", type: "UserDataFunction" },
  { id: "nbt-1", displayName: "AIHub E2E smoke", type: "Notebook" },
];
const items = get(new RegExp(`/workspaces/${WS}/items$`), { value: ITEMS });
const itemsOfType = (type: string): Route => get(new RegExp(`/workspaces/${WS}/items\\?type=${type}$`), { value: ITEMS.filter((i) => i.type === type) });

describe("diagnostics helpers", () => {
  const log = "INFO start\n2026-03-01 10:00:00 ERROR boom\n  at x\nINFO ok\nTraceback (most recent call last):\n  File a\nValueError: bad";
  it("log window: tail, search with context, errors only, failed cell", () => {
    expect(tailLines("a\nb\nc\n", 2)).toBe("b\nc");
    expect(() => tailLines("a", 0)).toThrow(/between 1/);
    const r = searchLines("a\nb\nmatch\nc\nd\nmatch2", "match", 1);
    expect(r.matches.map((m) => m.line)).toEqual([3, 6]);
    expect(r.matches[0].text).toBe("b\nmatch\nc");
    expect(() => searchLines("a", "(", 0)).toThrow(/valid regex/);
    expect(errorsOnly(log)).toContain("ERROR boom");
    expect(errorsOnly(log)).not.toContain("INFO ok");
    expect(errorsOnly(log)).toContain("ValueError: bad");
    const cell = failedCell("---\nCell In[8], line 3\n----> 3 df.select('x')\nAnalysisException: cannot resolve x\nmore");
    expect(cell).toMatchObject({ cell: 8, line: 3, code: "df.select('x')", exception: "AnalysisException: cannot resolve x" });
    expect(failedCell("nothing")).toBeUndefined();
  });
  it("classifies errors with a hint", () => {
    expect(classifyError("java.lang.OutOfMemoryError: Java heap space").kind).toBe("out-of-memory");
    expect(classifyError("ModuleNotFoundError: No module named 'x'").kind).toBe("missing-library");
    expect(classifyError("[UNRESOLVED_COLUMN] cannot resolve").kind).toBe("missing-column");
    expect(classifyError("HTTP 430 TooManyRequestsForCapacity").kind).toBe("capacity");
    expect(classifyError("qqq").kind).toBe("unknown");
  });
  it("finds the workspace of a branch by normalised name, ambiguity gives nothing", () => {
    expect(branchLabel("refs/heads/feature/12-export")).toBe("12-export");
    expect(normalizedName("Team_Data 12-Export")).toBe("teamdata12export");
    const ws = [{ displayName: "Team Data 12 Export" }, { displayName: "Other" }];
    expect(branchWorkspace(ws, "feature/12-export", ["team data"], (w) => w.displayName)?.displayName).toBe("Team Data 12 Export");
    expect(branchWorkspace([...ws, { displayName: "team-data-12-export" }], "feature/12-export", ["team data"], (w) => w.displayName)).toBeUndefined();
  });
  it("never gives a branch the workspace of a branch whose name it starts with, or the other way round (prefix pitfall)", () => {
    const ws = [{ displayName: "aihub-test-dev bench-407ba1" }, { displayName: "aihub-test-dev bench-407ba1-other" }];
    const name = (w: { displayName: string }) => w.displayName;
    expect(branchWorkspace(ws, "feature/bench-407ba1", ["aihub-test-dev"], name)?.displayName).toBe("aihub-test-dev bench-407ba1");
    expect(branchWorkspace(ws, "feature/bench-407ba1-nows", ["aihub-test-dev"], name)).toBeUndefined();
    expect(branchWorkspace([ws[1]], "feature/bench-407ba1", ["aihub-test-dev"], name)).toBeUndefined();
    expect(branchWorkspace(ws, "feature/bench", ["aihub-test-dev"], name)).toBeUndefined();
  });
  it("fabric branch-workspace: found, none for the longer branch, skip on main, names without a Fabric call", async () => {
    const list = get(/\/workspaces$/, { value: [{ id: "w-1", displayName: "team data bench-407ba1" }, { id: "w-2", displayName: "Other" }] });
    const found = await go([list], ["branch-workspace", "--branch", "feature/bench-407ba1", "--json"]);
    expect(JSON.parse(found.out).result).toMatchObject({ status: "found", id: "w-1", name: "team data bench-407ba1" });
    const none = await go([list], ["branch-workspace", "--branch", "feature/bench-407ba1-nows", "--json"]);
    expect(JSON.parse(none.out).result).toMatchObject({ status: "none", names: ["team data bench-407ba1-nows", "test-repo bench-407ba1-nows"] });
    const main = await go([list], ["branch-workspace", "--branch", "main", "--json"]);
    expect(JSON.parse(main.out).result.status).toBe("skip");
    expect(main.calls.length).toBe(0);
    const names = await go([list], ["branch-workspace", "--branch", "feature/x", "--names-only", "--json"]);
    expect(JSON.parse(names.out).result).toMatchObject({ status: "names", prefixes: ["team data", "test-repo"], names: ["team data x", "test-repo x"] });
    expect(names.calls.length).toBe(0);
  });
  it("knows feature branches and the names their workspace may have", () => {
    expect(isFeatureBranch("feature/12-export")).toBe(true);
    expect(isFeatureBranch("refs/heads/users/a/feature/12-export")).toBe(true);
    expect(isFeatureBranch("main")).toBe(false);
    expect(isFeatureBranch("staging")).toBe(false);
    expect(isFeatureBranch("feature/")).toBe(false);
    expect(isFeatureBranch("featured/x")).toBe(false);
    expect(branchWorkspaceNames("feature/12-export", ["team data", "Team_Data", "repo-a"])).toEqual(["team data 12-export", "repo-a 12-export"]);
  });
  it("refuses code that points at ACC/PRD or unseen workspaces", () => {
    const visible = [{ id: WS, displayName: "DEV-test-project" }, { id: ACC, displayName: "ACC-test-project" }];
    const own = { id: WS, name: "DEV-test-project" };
    expect(codeRefusals("select * from t", own, visible)).toEqual([]);
    expect(codeRefusals(`spark.read.load("abfss://${ACC}@onelake.dfs.fabric.microsoft.com/x")`, own, visible)[0]).toMatch(/ACC/);
    expect(codeRefusals(`abfss://PRD-sales@onelake.dfs.fabric.microsoft.com/x`, own, visible)[0]).toMatch(/ACC or PRD/);
    expect(codeRefusals(`abfss://Ghost@onelake.dfs.fabric.microsoft.com/x`, own, visible)[0]).toMatch(/not visible/);
    expect(codeRefusals(`id = "${ACC}"`, own, visible)[0]).toMatch(/ACC and PRD are never a destination/);
    expect(codeRefusals(`abfss://DEV-test-project@onelake.dfs.fabric.microsoft.com/x`, own, visible)).toEqual([]);
  });
  it("SQL guard accepts one SELECT/WITH and refuses everything else", () => {
    expect(sqlGuard("select 1;")).toBe("select 1");
    expect(sqlGuard("with a as (select [delete] from t where x = 'drop') select * from a -- insert")).toContain("with a");
    for (const bad of ["delete from t", "select 1; select 2", "select * into x from t", "exec sp_x", "select 1 /* open", "with a as (select 1) update t set a=1", "select 'open"]) expect(() => sqlGuard(bad)).toThrow(/Refused|longer|needs/);
    expect(() => sqlGuard("")).toThrow(/needs --query/);
    expect(parseSqlHost("tcp:abc.datawarehouse.fabric.microsoft.com,1433")).toEqual({ host: "abc.datawarehouse.fabric.microsoft.com", port: 1433 });
    expect(parseSqlHost("Data Source=x.pbidedicated.windows.net;Initial Catalog=d").host).toBe("x.pbidedicated.windows.net");
    expect(() => parseSqlHost("evil.example.com")).toThrow(/only \*\.fabric/);
  });
  it("shapes Spark stages and ranks failed ones first", () => {
    const stages = [{ stageId: 1, status: "COMPLETE", executorRunTime: 9000 }, { stageId: 2, status: "FAILED", numFailedTasks: 3, executorRunTime: 100, failureReason: "Job aborted\nstack" }];
    expect(stagesSummary(stages)[0]).toMatch(/^stage 2: FAILED, 3 failed task/);
    expect(sparkStage({ stageId: 1, details: "long", status: "x" }, false).details).toBeUndefined();
  });
});

describe("test plan and strategy", () => {
  const PL = (logical: string) => JSON.stringify({ properties: { activities: [{ name: "RunLoad", type: "TridentNotebook", typeProperties: { notebookId: logical } }] } });
  const files: Record<string, string> = {
    "fabric/lh_core.Lakehouse/.platform": JSON.stringify({ metadata: { type: "Lakehouse", displayName: "lh_core" }, config: { logicalId: "aaaa1111-0000-0000-0000-000000000001" } }),
    "fabric/nb_load.Notebook/.platform": JSON.stringify({ metadata: { type: "Notebook", displayName: "nb_load" }, config: { logicalId: "bbbb2222-0000-0000-0000-000000000002" } }),
    "fabric/nb_load.Notebook/notebook-content.py": "# uses lakehouse aaaa1111-0000-0000-0000-000000000001\n",
    "fabric/pl_main.DataPipeline/.platform": JSON.stringify({ metadata: { type: "DataPipeline", displayName: "pl_main" }, config: { logicalId: "cccc3333-0000-0000-0000-000000000003" } }),
    "fabric/pl_main.DataPipeline/pipeline-content.json": PL("bbbb2222-0000-0000-0000-000000000002"),
    "fabric/udf_calc.UserDataFunction/.platform": JSON.stringify({ metadata: { type: "UserDataFunction", displayName: "udf_calc" }, config: { logicalId: "dddd4444-0000-0000-0000-000000000004" } }),
    "fabric/udf_calc.UserDataFunction/function_app.py": "@udf.function()\ndef add(a: int, b: int) -> int:\n    return a + b\n",
    "dbt/dbt_project.yml": "name: shop\nmodel-paths: [models]\n",
    "dbt/models/m.sql": "select 1",
    "fabric/dbt_job.DataBuildToolJob/.platform": JSON.stringify({ metadata: { type: "DataBuildToolJob", displayName: "dbt_job" } }),
  };
  it("adds the callers of a changed item and orders referenced before caller", () => {
    const dir = tmp();
    for (const [f, c] of Object.entries(files)) write(dir, f, c);
    const plan = buildTestPlan(dir, Object.keys(files), ["fabric/lh_core.Lakehouse/.platform"]);
    expect(plan.steps.map((s) => `${s.item.type}:${s.item.name}${s.via ? `<-${s.via.name}` : ""}`)).toEqual(["Lakehouse:lh_core", "Notebook:nb_load<-lh_core", "DataPipeline:pl_main<-nb_load"]);
    expect(plan.steps[2].activity).toBe("RunLoad");
    const udf = buildTestPlan(dir, Object.keys(files), ["fabric/udf_calc.UserDataFunction/function_app.py"]);
    expect(udf.steps[0].functions).toEqual([{ name: "add", params: "a: int, b: int" }]);
    const dbt = buildTestPlan(dir, Object.keys(files), ["dbt/models/m.sql"]);
    expect(dbt.dbtModels).toEqual(["dbt/models/m.sql"]);
    expect(dbt.steps.map((s) => s.item.name)).toContain("dbt_job");
  });
  it("routes repositories by team.yaml and gates TEST on an exact deployed commit", () => {
    const cfg = { integrationRepositories: ["Team Data"], robotGatedRepositories: ["orchestration"] };
    expect(testStrategy("team_data", "dev", cfg).strategy).toBe("azure-devops-integration");
    expect(testStrategy("shop", "dev", cfg).strategy).toBe("fabric-api");
    expect(testStrategy("orchestration", "test", cfg).executable).toBe(false);
    expect(testStrategy("orchestration", "test", cfg, "abc", "ABC").strategy).toBe("robot-integration");
    expect(testStrategy("shop", "test", cfg).strategy).toBe("fabric-api");
  });
  it("fabric plan shows callers, UDF functions and dbt models", async () => {
    const dir = repo();
    sh(dir, ["push", "origin", "main"]);
    sh(dir, ["checkout", "-b", "feature/1-x"]);
    for (const [f, c] of Object.entries(files)) write(dir, f, c);
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-m", "items"]);
    sh(dir, ["checkout", "-q", "main"]);
    write(dir, "x.txt", "x");
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-m", "base"]);
    sh(dir, ["checkout", "-q", "feature/1-x"]);
    const r = await go([], ["plan", "--workspace", "DEV-test-project"], { dir });
    expect(r.out).toContain("Notebook nb_load");
    expect(r.out).toContain("functions: add(a: int, b: int)");
  });
});

describe("spark monitoring", () => {
  const sessions = get(/notebooks\/nb-1\/livySessions$/, { value: [{ livyId: "L1", sparkApplicationId: "application_1_0001", state: "Failed", jobInstanceId: "job-1", itemName: "nb_load" }] });
  const appBase = /notebooks\/nb-1\/livySessions\/L1\/applications\/application_1_0001\//;
  it("lists sessions of a workspace and of an item", async () => {
    const a = await go([get(new RegExp(`/workspaces/${WS}/spark/livySessions$`), { value: [{ livyId: "L9", state: "Idle", itemName: "nb_x" }] })], ["spark", "sessions", "--workspace", "DEV-test-project"]);
    expect(a.out).toContain("L9 | Idle | nb_x");
    const b = await go([items, sessions], ["spark", "sessions", "--workspace", "DEV-test-project", "--item", "nb_load", "--state", "failed"]);
    expect(b.out).toContain("L1 | Failed | nb_load | application_1_0001 | job-1");
  });
  it("app views: failed stages first, tasks with the executor error, executors with container ids, SQL", async () => {
    const r = [
      items,
      sessions,
      get(new RegExp(appBase.source + "1/stages\\?status=failed$"), [{ stageId: 7, status: "FAILED", numFailedTasks: 2, executorRunTime: 5000, failureReason: "Job aborted" }]),
      get(new RegExp(appBase.source + "1/stages/7/0/taskList"), [{ taskId: 1, status: "FAILED", executorId: "3", errorMessage: "java.lang.OutOfMemoryError" }]),
      get(new RegExp(appBase.source + "1/allexecutors$"), [{ id: "1", isActive: false, failedTasks: 2, attributes: { CONTAINER_ID: "container_1" } }]),
      get(new RegExp(appBase.source + "1/sql\\?"), [{ id: 0, status: "COMPLETED", description: "q", nodes: [1, 2] }]),
    ];
    const stages = await go(r, ["spark", "app", "--workspace", "DEV-test-project", "--item", "nb_load", "--job", "job-1", "--view", "stages", "--status", "failed"]);
    expect(stages.out).toContain("stage 7: FAILED, 2 failed task(s)");
    const tasks = await go(r, ["spark", "app", "--workspace", "DEV-test-project", "--item", "nb_load", "--livy", "L1", "--view", "tasks", "--stage", "7"]);
    expect(tasks.out).toContain("OutOfMemoryError");
    const ex = await go(r, ["spark", "app", "--workspace", "DEV-test-project", "--item", "nb_load", "--livy", "L1", "--view", "executors"]);
    expect(ex.out).toContain("container_1");
    const sql = await go(r, ["spark", "app", "--workspace", "DEV-test-project", "--item", "nb_load", "--livy", "L1", "--view", "sql"]);
    expect(sql.out).toContain('"nodes": 2');
    const bad = await go(r, ["spark", "app", "--workspace", "DEV-test-project", "--item", "nb_load", "--livy", "L1", "--view", "nope"]);
    expect(bad.errs[0]).toContain("--view must be one of");
    const none = await go(r, ["spark", "app", "--workspace", "DEV-test-project", "--item", "nb_load", "--livy", "ZZ"]);
    expect(none.errs[0]).toContain("no Spark session with id ZZ");
  });
  it("logs: driver stderr with the documented URL, tail, search, errors, failed cell and the likely cause", async () => {
    const stderr = "INFO a\n2026-03-01 10:00:00 ERROR boom\nTraceback (most recent call last):\nOutOfMemoryError: Java heap space";
    const stdout = "x\nCell In[4], line 2\n----> 2 collect()\nMemoryError: no";
    const routes = [items, sessions, text(/logs\?type=driver&fileName=stderr$/, stderr), text(/logs\?type=driver&fileName=stdout$/, stdout), text(/applications\/none\/logs\?type=livy$/, "livy line")];
    const base = ["spark", "logs", "--workspace", "DEV-test-project", "--item", "nb_load", "--job", "job-1"];
    const a = await go(routes, base);
    expect(a.out).toContain("likely cause: out-of-memory");
    expect(a.calls.some((c) => c.url.endsWith("/livySessions/L1/applications/application_1_0001/logs?type=driver&fileName=stderr"))).toBe(true);
    expect((await go(routes, [...base, "--tail", "1"])).out).toContain("OutOfMemoryError");
    expect((await go(routes, [...base, "--search", "boom", "--context", "0"])).out).toContain("1 match(es)");
    expect((await go(routes, [...base, "--errors"])).out).not.toContain("INFO a");
    const cell = await go(routes, [...base, "--file", "stdout", "--cell"]);
    expect(cell.out).toContain("failed cell 4, line 2: collect()");
    expect((await go(routes, [...base, "--log-type", "livy"])).out).toContain("livy line");
    expect(a.calls.find((c) => c.url.includes("type=driver"))!.headers.Authorization).toBe("Bearer ft");
  });
});

describe("livy run", () => {
  const sessionBase = new RegExp(`/workspaces/${WS}/lakehouses/lh-1/livyapi/versions/2023-12-01/sessions`);
  function routes(opts: { stmt?: any; state?: string } = {}): Route[] {
    return [
      items,
      get(new RegExp(`/v1/workspaces$`), { value: [{ id: WS, displayName: "DEV-test-project" }, { id: ACC, displayName: "ACC-test-project" }] }),
      send("POST", new RegExp(sessionBase.source + "$"), { id: "S1" }),
      get(new RegExp(sessionBase.source + "/S1$"), { state: opts.state ?? "idle" }),
      send("POST", new RegExp(sessionBase.source + "/S1/statements$"), { id: 0 }),
      get(new RegExp(sessionBase.source + "/S1/statements/0$"), opts.stmt ?? { state: "available", output: { status: "ok", data: { "application/json": { schema: { fields: [{ name: "n", type: "long" }] }, data: [[1], [2], [3]] } } } }),
      send("DELETE", new RegExp(sessionBase.source + "/S1$")),
    ];
  }
  const args = ["livy", "run", "--workspace", "DEV-test-project", "--lakehouse", "lh_test", "--code", "select n from t"];
  it("runs a statement, returns the table and always closes the session", async () => {
    const r = await go(routes(), [...args, "--top", "2", "--json"]);
    const j = JSON.parse(r.out).result;
    expect(j).toMatchObject({ status: "ok", rowCount: 2, truncated: true, sessionClosed: true });
    expect(r.calls.at(-1)!.method).toBe("DELETE");
  });
  it("a failing statement exits 1 with the redacted error, still closes the session", async () => {
    const r = await go(routes({ stmt: { state: "available", output: { status: "error", ename: "AnalysisException", evalue: "bad token=abcdefgh", traceback: [] } } }), args);
    expect(r.code).toBe(1);
    expect(r.out).toContain("AnalysisException");
    expect(r.out).not.toContain("abcdefgh");
    expect(r.calls.at(-1)!.method).toBe("DELETE");
  });
  it("a dead session is reported and closed; ACC code and ACC workspaces are refused; dry-run runs nothing", async () => {
    const dead = await go(routes({ state: "dead" }), args);
    expect(dead.errs[0]).toContain("ended as 'dead'");
    expect(dead.calls.at(-1)!.method).toBe("DELETE");
    const acc = await go(routes(), ["livy", "run", "--workspace", "DEV-test-project", "--lakehouse", "lh_test", "--code", `spark.read.load("abfss://${ACC}@onelake.dfs.fabric.microsoft.com/Tables/t")`]);
    expect(acc.errs[0]).toContain("Blocked before the run");
    expect(acc.calls.some((c) => c.method === "POST")).toBe(false);
    const ws = await go(routes(), ["livy", "run", "--workspace", "ACC-test-project", "--lakehouse", "x", "--code", "select 1"]);
    expect(ws.errs[0]).toContain("is ACC");
    const dry = await go(routes(), [...args, "--dry-run"]);
    expect(dry.calls.some((c) => c.method === "POST")).toBe(false);
    expect((await go(routes(), ["livy", "run", "--workspace", "DEV-test-project", "--lakehouse", "lh_test", "--code", "x", "--kind", "scala"])).errs[0]).toContain("sql or pyspark");
  });
});

describe("failures: root cause chain", () => {
  const PL_RUN = "pjob-1";
  const CHILD = "22222222-aaaa-bbbb-cccc-000000000001";
  const NB = "99999999-aaaa-bbbb-cccc-000000000009";
  const NB_RUN = "88888888-aaaa-bbbb-cccc-000000000008";
  const routes = [
    get(/\/v1\/workspaces$/, { value: [{ id: WS, displayName: "Team Data 12 Export" }] }),
    get(new RegExp(`/workspaces/${WS}/items$`), { value: ITEMS }),
    get(/items\/nb-1\/jobs\/instances$/, { value: [{ id: "ok1", status: "Completed", startTimeUtc: "2026-03-01T08:00:00Z" }] }),
    get(/items\/pl-1\/jobs\/instances$/, { value: [{ id: PL_RUN, status: "Failed", startTimeUtc: "2026-03-01T09:00:00Z", endTimeUtc: "2026-03-01T09:05:00Z", failureReason: { errorCode: "ActivityFailed", message: "Activity ExecuteChild failed" } }, { id: "act", status: "InProgress", startTimeUtc: "2026-03-01T09:10:00Z" }] }),
    send("POST", new RegExp(`pipelineruns/${PL_RUN}/queryactivityruns$`), [{ activityName: "ExecuteChild", activityType: "ExecutePipeline", status: "Failed", error: { errorCode: "ChildFailed", message: "child failed" }, output: { pipelineRunId: CHILD } }]),
    send("POST", new RegExp(`pipelineruns/${CHILD}/queryactivityruns$`), [{ activityName: "RunNb", activityType: "TridentNotebook", status: "Failed", activityRunStart: "2026-03-01T09:01:00Z", error: { errorCode: "NotebookFailed", message: "notebook failed" }, input: { notebookId: NB, workspaceId: WS }, output: { runId: NB_RUN } }]),
    get(new RegExp(`notebooks/${NB}/livySessions$`), { value: [{ livyId: "LS", jobInstanceId: NB_RUN, sparkApplicationId: "application_9_0001", state: "Failed" }] }),
    text(/logs\?type=driver&fileName=stderr$/, "INFO x"),
    text(/logs\?type=driver&fileName=stdout$/, "Cell In[3], line 1\n----> 1 spark.table('gone')\nAnalysisException: Table or view not found: gone"),
  ];
  it("follows pipeline -> child pipeline -> notebook -> Spark driver log and names the cause", async () => {
    const r = await go(routes, ["failures", "--branch", "feature/12-export"], { setup: (c) => (c.env.AIHUB_HOME = tmp()) });
    expect(r.code).toBe(0);
    expect(r.out).toContain("1 failed and 1 active run(s)");
    const chain = r.out.split("root cause chain")[1];
    expect(chain).toContain("DataPipeline pl_main [Failed]");
    expect(chain).toContain("activity ExecutePipeline ExecuteChild [Failed]: ChildFailed: child failed");
    expect(chain).toContain("activity TridentNotebook RunNb");
    expect(chain).toContain("spark session AIHub".slice(0, 0) + "spark session");
    expect(chain).toContain("cell 3 line 1: spark.table('gone') -> AnalysisException: Table or view not found: gone");
    expect(r.out).toContain("likely cause: missing-table-or-path");
    expect(r.out).toContain("aihub fabric logs --workspace Team Data 12 Export --item pl_main --job pjob-1");
  });
  it("logs resolves the branch workspace itself, like failures", async () => {
    const r = await go(routes, ["logs", "--branch", "feature/12-export"], { setup: (c) => (c.env.AIHUB_HOME = tmp()) });
    expect(r.out).toContain("Team Data 12 Export");
    const none = await go([get(/\/v1\/workspaces$/, { value: [{ id: "1", displayName: "x" }] })], ["logs", "--branch", "feature/12-export"]);
    expect(none.errs[0]).toContain("no single workspace named 'team data");
  });
  it("needs a single workspace for the branch", async () => {
    const r = await go([get(/\/v1\/workspaces$/, { value: [{ id: "1", displayName: "x" }] })], ["failures", "--branch", "feature/12-export"]);
    expect(r.errs[0]).toContain("no single workspace named 'team data");
    expect(r.errs[0]).toContain("aihub team set fabric.branchWhenNoWorkspaceLinked feature/integration_test");
  });
  it("none linked to the branch: the workspace of team.yaml's integration test branch, said in one note", async () => {
    const dir = repo({ ".agents/skills/_shared/references/team.yaml": TEAM.replace("fabric:\n", "fabric:\n  branchWhenNoWorkspaceLinked: feature/integration_test\n") });
    const r = await go([get(/\/v1\/workspaces$/, { value: [{ id: "1", displayName: "x" }, { id: "2", displayName: "Team Data integration_test" }] })], ["failures", "--branch", "feature/12-export"], { dir });
    expect(r.errs.join("\n")).toContain("no workspace linked to feature/12-export: using Team Data integration_test, the workspace of feature/integration_test");
    expect(r.errs.join("\n")).not.toContain("no single workspace named");
  });
});

describe("sql", () => {
  const routes = [items, get(new RegExp(`/workspaces/${WS}/warehouses/wh-1$`), { properties: { connectionString: "abc.datawarehouse.fabric.microsoft.com" } })];
  it("runs a guarded read-only query with the SQL token and masks secrets in the rows", async () => {
    const seen: any[] = [];
    const sql = async (ep: any, q: string, max: number, to: number, tok: string) => {
      seen.push({ ep, q, max, tok });
      return { columns: ["id", "note"], rows: [[1, "token=abcdefgh1234"], [2, "ok"], [3, "z"]] };
    };
    const r = await go(routes, ["sql", "--workspace", "DEV-test-project", "--item", "wh_test", "--query", "select id, note from t;", "--top", "2"], { setup: (c) => (c.sql = sql) });
    expect(seen[0]).toMatchObject({ ep: { host: "abc.datawarehouse.fabric.microsoft.com", port: 1433, database: "wh_test" }, q: "select id, note from t", max: 2, tok: "sqltok" });
    expect(r.out).toContain("2 row(s) (first 2)");
    expect(r.out).not.toContain("abcdefgh1234");
    expect(r.out).toContain("[read-only]");
  });
  it("refuses writes before any call, foreign hosts, and items without a SQL endpoint", async () => {
    const w = await go(routes, ["sql", "--workspace", "DEV-test-project", "--item", "wh_test", "--query", "drop table t"]);
    expect(w.errs[0]).toContain("Blocked");
    expect(w.calls).toHaveLength(0);
    const h = await go([items, get(/warehouses\/wh-1$/, { properties: { connectionString: "evil.example.com" } })], ["sql", "--workspace", "DEV-test-project", "--item", "wh_test", "--query", "select 1"], { setup: (c) => (c.sql = async () => ({ columns: [], rows: [] })) });
    expect(h.errs[0]).toContain("only *.fabric");
    const nb = await go([items], ["sql", "--workspace", "DEV-test-project", "--item", "nb_load", "--query", "select 1"]);
    expect(nb.errs[0]).toContain("no SQL endpoint");
  });
});

describe("sql route: the SQL endpoint, or Livy where the endpoint cannot be reached (fabric.sqlRoute)", () => {
  const sessionBase = new RegExp(`/workspaces/${WS}/lakehouses/lh-1/livyapi/versions/2023-12-01/sessions`);
  const livy: Route[] = [
    send("POST", new RegExp(sessionBase.source + "$"), { id: "S1" }),
    get(new RegExp(sessionBase.source + "/S1$"), { state: "idle" }),
    send("POST", new RegExp(sessionBase.source + "/S1/statements$"), { id: 0 }),
    get(new RegExp(sessionBase.source + "/S1/statements/0$"), { state: "available", output: { status: "ok", data: { "application/json": { schema: { fields: [{ name: "n", type: "long" }] }, data: [[7]] } } } }),
    send("DELETE", new RegExp(sessionBase.source + "/S1$")),
  ];
  const lakehouse = get(new RegExp(`/workspaces/${WS}/lakehouses/lh-1$`), { properties: { sqlEndpointProperties: { connectionString: "abc.datawarehouse.fabric.microsoft.com" } } });
  const warehouse = get(new RegExp(`/workspaces/${WS}/warehouses/wh-1$`), { properties: { connectionString: "abc.datawarehouse.fabric.microsoft.com" } });
  const routes = [items, itemsOfType("Lakehouse"), itemsOfType("Warehouse"), lakehouse, warehouse, ...livy];
  const home = () => ({ AIHUB_CONFIG_HOME: tmp() });
  const unreachable = async () => {
    throw new Error("Failed to connect to abc.datawarehouse.fabric.microsoft.com:1433 in 30000ms");
  };
  const lhQuery = ["sql", "--workspace", "DEV-test-project", "--item", "lh_test", "--query", "select top 5 n from [dbo].[t]", "--json"];

  it("auto: the endpoint cannot be reached, the same query runs through Livy, says so, and the next query goes straight to Livy", async () => {
    const env = home();
    let tried = 0;
    const first = await go(routes, lhQuery, { env, setup: (c) => (c.sql = async () => (tried++, unreachable())) });
    const j = JSON.parse(first.out).result;
    expect(j).toMatchObject({ readOnly: true, route: "livy", columns: ["n"], rows: [[7]] });
    expect(j.note).toContain("SQL endpoint unreachable from this PC, used Livy");
    expect(tried).toBe(1);
    const stmt = first.calls.find((c) => c.method === "POST" && /statements$/.test(c.url))!;
    expect(stmt.body).toEqual({ code: "select n from `dbo`.`t` LIMIT 5", kind: "sql" });
    expect(first.calls.at(-1)!.method).toBe("DELETE");
    const second = await go(routes, lhQuery, { env, setup: (c) => (c.sql = async () => (tried++, { columns: [], rows: [] })) });
    expect(JSON.parse(second.out).result.route).toBe("livy");
    expect(tried).toBe(1);
    expect(second.calls.some((c) => /lakehouses\/lh-1$/.test(c.url))).toBe(false);
  });

  it("livy (team.yaml or AIHUB_FABRIC_SQL_ROUTE): the endpoint is never tried; a warehouse gets one clear message with the choices", async () => {
    const env = { ...home(), AIHUB_FABRIC_SQL_ROUTE: "livy" };
    let tried = 0;
    const lh = await go(routes, lhQuery, { env, setup: (c) => (c.sql = async () => (tried++, { columns: [], rows: [] })) });
    expect(JSON.parse(lh.out).result).toMatchObject({ route: "livy", rows: [[7]] });
    expect(JSON.parse(lh.out).result.note).toContain("fabric.sqlRoute is livy");
    expect(tried).toBe(0);
    const wh = await go(routes, ["sql", "--workspace", "DEV-test-project", "--item", "wh_test", "--type", "Warehouse", "--query", "select 1"], { env, setup: (c) => (c.sql = async () => (tried++, { columns: [], rows: [] })) });
    expect(wh.code).not.toBe(0);
    expect(wh.errs.join(" ")).toContain("can only be read through its SQL endpoint");
    expect(wh.errs.join(" ")).toContain("Nothing was run");
    expect(wh.errs.join(" ")).not.toMatch(/\n\s+at /);
    expect(tried).toBe(0);
  });

  it("auto: a warehouse whose endpoint cannot be reached says so with the choices, nothing is remembered as a Livy route for it", async () => {
    const wh = await go(routes, ["sql", "--workspace", "DEV-test-project", "--item", "wh_test", "--type", "Warehouse", "--query", "select 1"], { env: home(), setup: (c) => (c.sql = unreachable) });
    expect(wh.errs.join(" ")).toContain("unreachable from this PC");
    expect(wh.calls.some((c) => /livyapi/.test(c.url))).toBe(false);
  });

  it("auto: a query error or a refused login is not a network problem: no Livy, the error as it is", async () => {
    for (const m of ["Invalid object name 'dbo.nope'.", "Login failed for user '<token-identified principal>'."]) {
      const r = await go(routes, lhQuery, { env: home(), setup: (c) => (c.sql = async () => Promise.reject(new Error(m))) });
      expect(r.errs.join(" ")).toContain(m.slice(0, 12));
      expect(r.calls.some((c) => /livyapi/.test(c.url))).toBe(false);
    }
  });

  it("endpoint: never Livy, also when the endpoint cannot be reached", async () => {
    const r = await go(routes, lhQuery, { env: { ...home(), AIHUB_FABRIC_SQL_ROUTE: "endpoint" }, setup: (c) => (c.sql = unreachable) });
    expect(r.errs.join(" ")).toContain("Failed to connect");
    expect(r.calls.some((c) => /livyapi/.test(c.url))).toBe(false);
  });

  it("a full capacity (430 right after the last session) is asked again; still full after three tries: one clear message", async () => {
    let posts = 0;
    const flaky: Route[] = [
      { method: "POST", match: new RegExp(sessionBase.source + "$"), respond: () => ({ body: { id: posts++ === 0 ? "D1" : "S1" } }) } as any,
      get(new RegExp(sessionBase.source + "/D1$"), { state: "dead", fabricSessionStateInfo: { state: "error", errorMessage: "430: [TooManyRequestsForCapacity] HTTP Response code 430" } }),
      send("DELETE", new RegExp(sessionBase.source + "/D1$")),
      ...livy,
    ];
    const ok = await go([items, itemsOfType("Lakehouse"), ...flaky], lhQuery, { env: { ...home(), AIHUB_FABRIC_SQL_ROUTE: "livy" } });
    expect(JSON.parse(ok.out).result.rows).toEqual([[7]]);
    expect(posts).toBe(2);
    const full: Route[] = [
      send("POST", new RegExp(sessionBase.source + "$"), { id: "D1" }),
      get(new RegExp(sessionBase.source + "/D1$"), { state: "dead", fabricSessionStateInfo: { state: "error", errorMessage: "430: [TooManyRequestsForCapacity]" } }),
      send("DELETE", new RegExp(sessionBase.source + "/D1$")),
    ];
    const r = await go([items, itemsOfType("Lakehouse"), ...full], lhQuery, { env: { ...home(), AIHUB_FABRIC_SQL_ROUTE: "livy" } });
    expect(r.errs.join(" ")).toContain("the capacity is full");
    expect(r.calls.filter((c) => c.method === "POST").length).toBe(3);
  });

  it("an ACC or PRD lakehouse through Livy: the facts and a question first (exit 3, nothing runs); after the user's yes (--yes) it runs", async () => {
    const accItems = get(new RegExp(`/workspaces/${ACC}/items(\\?type=Lakehouse)?$`), { value: [{ id: "lh-1", displayName: "lh_acc", type: "Lakehouse" }] });
    const accBase = new RegExp(`/workspaces/${ACC}/lakehouses/lh-1/livyapi/versions/2023-12-01/sessions`);
    const accLivy: Route[] = [
      send("POST", new RegExp(accBase.source + "$"), { id: "S1" }),
      get(new RegExp(accBase.source + "/S1$"), { state: "idle" }),
      send("POST", new RegExp(accBase.source + "/S1/statements$"), { id: 0 }),
      get(new RegExp(accBase.source + "/S1/statements/0$"), { state: "available", output: { status: "ok", data: { "application/json": { schema: { fields: [{ name: "n", type: "long" }] }, data: [[1]] } } } }),
      send("DELETE", new RegExp(accBase.source + "/S1$")),
    ];
    const args = ["sql", "--workspace", "ACC-test-project", "--item", "lh_acc", "--type", "Lakehouse", "--query", "select 1 as n"];
    const env = { ...home(), AIHUB_FABRIC_SQL_ROUTE: "livy" };
    const ask = await go([accItems, ...accLivy], args, { env });
    expect(ask.code).toBe(3);
    expect(ask.errs.join(" ")).toContain("starts a Spark session in 'ACC-test-project' (ACC)");
    expect(ask.errs.join(" ")).toContain("--yes");
    expect(ask.calls.some((c) => /livyapi/.test(c.url))).toBe(false);
    const yes = await go([accItems, ...accLivy], [...args, "--yes", "--json"], { env });
    expect(JSON.parse(yes.out).result).toMatchObject({ route: "livy", rows: [[1]] });
    expect(yes.calls.at(-1)!.method).toBe("DELETE");
    const write = await go([accItems, ...accLivy], ["sql", "--workspace", "ACC-test-project", "--item", "lh_acc", "--type", "Lakehouse", "--query", "drop table t", "--yes"], { env });
    expect(write.errs.join(" ")).toContain("Blocked");
    expect(write.calls.some((c) => /livyapi/.test(c.url))).toBe(false);
    // ACC/PRD stays hard: the user's override does not reach it
    const over = await go([accItems, ...accLivy], ["sql", "--workspace", "ACC-test-project", "--item", "lh_acc", "--type", "Lakehouse", "--query", "drop table t", "--yes", "--override"], { env });
    expect(over.errs.join(" ")).toContain("is ACC; removing data there is never done, also not with --override");
    expect(over.calls.some((c) => /livyapi/.test(c.url))).toBe(false);
  });
});

describe("several queries in one call, one Livy session, warm sessions", () => {
  const base = new RegExp(`/workspaces/${WS}/lakehouses/lh-1/livyapi/versions/2023-12-01/sessions`);
  function livyWorld() {
    const st = { sessions: 0, statements: [] as string[], deletes: 0 };
    const routes: Route[] = [
      items,
      itemsOfType("Lakehouse"),
      { method: "POST", match: new RegExp(base.source + "$"), respond: () => (st.sessions++, { body: { id: "S1" } }) } as any,
      get(new RegExp(base.source + "/S1$"), { state: "idle" }),
      { method: "POST", match: new RegExp(base.source + "/S1/statements$"), respond: (c: any) => (st.statements.push(c.body.code), { body: { id: st.statements.length - 1 } }) } as any,
      {
        match: new RegExp(base.source + "/S1/statements/(\\d+)$"),
        respond: (c: any) => {
          const code = st.statements[Number(/statements\/(\d+)$/.exec(c.url)![1])];
          if (/nope/.test(code)) return { body: { state: "available", output: { status: "error", ename: "AnalysisException", evalue: "Table or view not found: nope" } } };
          return { body: { state: "available", output: { status: "ok", data: { "application/json": { schema: { fields: [{ name: "n", type: "long" }] }, data: [[st.statements.length]] } } } } };
        },
      } as any,
      { method: "DELETE", match: new RegExp(base.source + "/S1$"), respond: () => (st.deletes++, { body: {} }) } as any,
    ];
    return { st, routes };
  }
  const args = (...qs: string[]) => ["sql", "--workspace", "DEV-test-project", "--item", "lh_test", ...qs.flatMap((q) => ["--query", q]), "--json"];

  it("three queries through Livy: one session start, three statements, one block per query, then closed", async () => {
    const w = livyWorld();
    const r = await go(w.routes, args("select 1 as n", "select top 2 n from [t]", "select 3 as n"), { env: { AIHUB_FABRIC_SQL_ROUTE: "livy", AIHUB_CONFIG_HOME: tmp() } });
    const j = JSON.parse(r.out).result;
    expect(w.st.sessions).toBe(1);
    expect(w.st.statements).toEqual(["select 1 as n", "select n from `t` LIMIT 2", "select 3 as n"]);
    expect(j.results).toHaveLength(3);
    expect(j.results[1]).toMatchObject({ query: "select top 2 n from [t]", columns: ["n"] });
    expect(w.st.deletes).toBe(1);
  });

  it("one failing query among several: its own error in its block, the others answered, exit 1", async () => {
    const w = livyWorld();
    const r = await go(w.routes, args("select 1 as n", "select * from nope"), { env: { AIHUB_FABRIC_SQL_ROUTE: "livy", AIHUB_CONFIG_HOME: tmp() } });
    expect(r.code).toBe(1);
    const j = JSON.parse(r.out).result;
    expect(j.results[0].columns).toEqual(["n"]);
    expect(j.results[1].error).toContain("Table or view not found: nope");
    expect(r.errs.join(" ")).toContain("1 of 2 queries failed");
  });

  it("several queries through the SQL endpoint: all answered in one call", async () => {
    const seen: string[] = [];
    const sql = async (_ep: any, q: string) => (seen.push(q), { columns: ["n"], rows: [[seen.length]] });
    const lh = get(new RegExp(`/workspaces/${WS}/lakehouses/lh-1$`), { properties: { sqlEndpointProperties: { connectionString: "abc.datawarehouse.fabric.microsoft.com" } } });
    const r = await go([items, itemsOfType("Lakehouse"), itemsOfType("CopyJob"), lh], args("select 1 as n", "select 2 as n", "select 3 as n"), { env: { AIHUB_FABRIC_SQL_ROUTE: "endpoint", AIHUB_CONFIG_HOME: tmp() }, setup: (c) => (c.sql = sql) });
    expect(seen.sort()).toEqual(["select 1 as n", "select 2 as n", "select 3 as n"]);
    expect(JSON.parse(r.out).result.results).toHaveLength(3);
  });

  it("warm: the session stays open for the next call (a reaper closes it later); the next call reuses it without a session start", async () => {
    const w = livyWorld();
    const env = { AIHUB_FABRIC_SQL_ROUTE: "livy", AIHUB_CONFIG_HOME: tmp(), AIHUB_LIVY_KEEP_WARM_SECONDS: "120" };
    const reapers: string[][] = [];
    const first = await go(w.routes, args("select 1 as n"), { env, setup: (c) => (c.spawnReaper = (a: string[]) => reapers.push(a)) });
    expect(first.code).toBe(0);
    expect(w.st.sessions).toBe(1);
    expect(w.st.deletes).toBe(0);
    expect(reapers[0]).toEqual(["fabric", "livy", "reap", "--workspace", WS, "--lakehouse", "lh-1", "--session", "S1", "--keep-ms", "120000"]);
    const second = await go(w.routes, args("select 2 as n"), { env, setup: (c) => (c.spawnReaper = (a: string[]) => reapers.push(a)) });
    expect(w.st.sessions).toBe(1);
    expect(JSON.parse(second.out).result.note).toContain("(warm session)");
    // the reaper: idle long enough, the session is closed and forgotten
    const reap = await go(w.routes, ["livy", "reap", "--workspace", WS, "--lakehouse", "lh-1", "--session", "S1", "--keep-ms", "1000"], { env: { ...env }, setup: (c) => (c.now = () => Date.now() + 5000) });
    expect(reap.code).toBe(0);
    expect(w.st.deletes).toBe(1);
    const third = await go(w.routes, args("select 3 as n"), { env: { ...env, AIHUB_LIVY_KEEP_WARM_SECONDS: "0" } });
    expect(w.st.sessions).toBe(2);
  });

  it("warm-session rules and query files", () => {
    const now = 1_000_000;
    expect(reusable({ sessionId: "S", lastUsed: now - 60_000, started: now - 60_000 }, 120_000, now)).toBe(true);
    expect(reusable({ sessionId: "S", lastUsed: now - 130_000, started: now - 130_000 }, 120_000, now)).toBe(false);
    expect(reusable({ sessionId: "S", lastUsed: now - 1000, started: now - 3_700_000 }, 120_000, now)).toBe(false);
    expect(reaperStep(undefined, "S", 120_000, now)).toMatchObject({ close: false, done: true });
    expect(reaperStep({ sessionId: "T", lastUsed: now, started: now }, "S", 120_000, now)).toMatchObject({ close: false, done: true });
    expect(reaperStep({ sessionId: "S", lastUsed: now - 120_000, started: now - 120_000 }, "S", 120_000, now)).toMatchObject({ close: true });
    expect(reaperStep({ sessionId: "S", lastUsed: now - 20_000, started: now - 20_000 }, "S", 120_000, now).waitMs).toBe(100_500);
    expect(keepWarmMs({ fabric: { livyKeepWarmSeconds: 30 } }, {})).toBe(30_000);
    expect(keepWarmMs({}, {})).toBe(120_000);
    expect(keepWarmMs({ fabric: { livyKeepWarmSeconds: 30 } }, { AIHUB_LIVY_KEEP_WARM_SECONDS: "0" })).toBe(0);
    expect(splitStatements("select 1;\n-- c; not a split\nselect ';' as x;\n\nselect [a;b] from t;")).toEqual(["select 1", "-- c; not a split\nselect ';' as x", "select [a;b] from t"]);
  });
});

describe("no-delete guard: add and change, never remove", () => {
  it("allows reads, CREATE, INSERT, UPDATE, MERGE and ALTER ... ADD, in T-SQL and Spark SQL, any case, and says which ones write", () => {
    const ok: [string, boolean][] = [
      ["select * from t", false],
      ["WITH x AS (select 1 n) select n from x", false],
      ["show tables", false],
      ["describe t", false],
      ["create table t2 (id int)", true],
      ["CREATE TABLE t3 AS SELECT * FROM t", true],
      ["insert into t values (1)", true],
      ["InSeRt InTo t SELECT * FROM s", true],
      ["update t set a = 1 where id = 2", true],
      ["MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN UPDATE SET a = s.a WHEN NOT MATCHED THEN INSERT *", true],
      ["alter table t add columns (c string)", true],
      ["ALTER TABLE t ADD c INT", true],
      ["select replace(name, 'a', 'b') from t", false],
      ["select * from t where note = 'please DROP this' -- DELETE later", false],
      ["select [delete] from t", false],
      ["select `drop` from t", false],
      ["select * from t;", false],
    ];
    for (const [q, w] of ok) expect(sqlNoDeleteGuard(q), q).toMatchObject({ writes: w });
  });
  it("refuses everything that removes data or tables, also hidden behind case, comments and line breaks", () => {
    const bad = [
      "delete from t",
      "DELETE FROM t WHERE 1=1",
      "drop table t",
      "Drop Table If Exists t",
      "truncate table t",
      "insert overwrite table t select * from s",
      "INSERT OVERWRITE t SELECT 1",
      "create or replace table t as select 1",
      "CREATE OR REPLACE VIEW v AS SELECT 1",
      "replace table t as select 1",
      "alter table t drop column c",
      "ALTER TABLE t REPLACE COLUMNS (a int)",
      "insert into t replace where id = 1 select * from s",
      "MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN DELETE",
      "vacuum t",
      "restore table t to version as of 1",
      "update t set a = 1; drop table t",
      "select 1 /* hide */ ; delete from t",
      "exec sp_who",
      "grant select on t to x",
      "-- just a comment\nDELETE\nFROM t",
      "/* c */ dRoP tAbLe t",
    ];
    for (const q of bad) expect(() => sqlNoDeleteGuard(q), q).toThrow(/Blocked|one statement/);
  });
  it("PySpark: no delete, drop, overwrite or file removal", () => {
    expect(pysparkDeleteRefusals('spark.read.table("t").show()')).toEqual([]);
    expect(pysparkDeleteRefusals('df.write.mode("append").saveAsTable("t")')).toEqual([]);
    for (const c of ['spark.sql("DROP TABLE t")', 'df.write.mode("overwrite").saveAsTable("t")', 'DeltaTable.forName(spark, "t").delete("id = 1")', 'mssparkutils.fs.rm("Files/x", True)', "import shutil; shutil.rmtree('/tmp/x')"]) expect(pysparkDeleteRefusals(c).length, c).toBeGreaterThan(0);
  });
});

describe("fabric sql that changes data", () => {
  const base = new RegExp(`/workspaces/${WS}/lakehouses/lh-1/livyapi/versions/2023-12-01/sessions`);
  function world() {
    const st = { statements: [] as string[] };
    const routes: Route[] = [
      items,
      itemsOfType("Lakehouse"),
      itemsOfType("Warehouse"),
      { method: "POST", match: new RegExp(base.source + "$"), respond: () => ({ body: { id: "S1" } }) } as any,
      get(new RegExp(base.source + "/S1$"), { state: "idle" }),
      { method: "POST", match: new RegExp(base.source + "/S1/statements$"), respond: (c: any) => (st.statements.push(c.body.code), { body: { id: st.statements.length - 1 } }) } as any,
      {
        match: new RegExp(base.source + "/S1/statements/(\\d+)$"),
        respond: (c: any) => {
          const code = st.statements[Number(/statements\/(\d+)$/.exec(c.url)![1])];
          const data = /^insert|^update/i.test(code) ? { schema: { fields: [{ name: "num_affected_rows", type: "long" }, { name: "num_inserted_rows", type: "long" }] }, data: [[3, 3]] } : { schema: { fields: [{ name: "n", type: "long" }] }, data: [[1]] };
          return { body: { state: "available", output: { status: "ok", data: { "application/json": data } } } };
        },
      } as any,
      send("DELETE", new RegExp(base.source + "/S1$")),
      get(new RegExp(`/workspaces/${WS}/warehouses/wh-1$`), { properties: { connectionString: "abc.datawarehouse.fabric.microsoft.com" } }),
    ];
    return { st, routes };
  }
  it("a lakehouse is changed through Livy (its SQL endpoint is read-only), with the rows affected per statement", async () => {
    const w = world();
    const r = await go(w.routes, ["sql", "--workspace", "DEV-test-project", "--item", "lh_test", "--query", "create table t2 (id int)", "--query", "insert into t2 values (1),(2),(3)", "--query", "update t2 set id = id + 1", "--json"], { env: { AIHUB_FABRIC_SQL_ROUTE: "auto", AIHUB_CONFIG_HOME: tmp() }, setup: (c) => (c.sql = async () => { throw new Error("the SQL endpoint must not be used for a lakehouse write"); }) });
    expect(r.code).toBe(0);
    const j = JSON.parse(r.out).result;
    expect(j).toMatchObject({ route: "livy", readOnly: false });
    expect(j.results.map((x: any) => x.rowsAffected)).toEqual([null, 3, 3]);
    expect(w.st.statements).toEqual(["create table t2 (id int)", "insert into t2 values (1),(2),(3)", "update t2 set id = id + 1"]);
  });
  it("a refused statement among several: nothing runs at all", async () => {
    const w = world();
    const r = await go(w.routes, ["sql", "--workspace", "DEV-test-project", "--item", "lh_test", "--query", "insert into t values (1)", "--query", "delete from t"], { env: { AIHUB_CONFIG_HOME: tmp() } });
    expect(r.errs.join(" ")).toContain("Blocked: fabric sql removes no data or tables without the user's go; it contains DELETE");
    expect(r.errs.join(" ")).toContain("run it again with --override");
    expect(w.st.statements).toEqual([]);
    expect(r.calls.some((c) => /livyapi/.test(c.url))).toBe(false);
    // after the user's override for this statement: it runs
    const o = await go(w.routes, ["sql", "--workspace", "DEV-test-project", "--item", "lh_test", "--query", "delete from t", "--override"], { env: { AIHUB_CONFIG_HOME: tmp() } });
    expect(o.errs.join(" ")).not.toContain("Blocked");
    expect(w.st.statements).toEqual(["delete from t"]);
  });
  it("a warehouse is changed through its SQL endpoint, not read-only, with the rows affected", async () => {
    const seen: any[] = [];
    const sql = async (_ep: any, q: string, _m: number, _t: number, _tok: string, readOnly?: boolean) => (seen.push({ q, readOnly }), { columns: [], rows: [], rowsAffected: 4 });
    const r = await go(world().routes, ["sql", "--workspace", "DEV-test-project", "--item", "wh_test", "--type", "Warehouse", "--query", "update t set a = 1"], { env: { AIHUB_FABRIC_SQL_ROUTE: "endpoint", AIHUB_CONFIG_HOME: tmp() }, setup: (c) => (c.sql = sql) });
    expect(r.code).toBe(0);
    expect(seen).toEqual([{ q: "update t set a = 1", readOnly: false }]);
    expect(r.out).toContain("4 row(s) affected in wh_test [changed]");
  });
  it("changing data in ACC or PRD: the facts and a question first (exit 3), also through the endpoint; with --yes it runs", async () => {
    const accWh = get(new RegExp(`/workspaces/${ACC}/items(\\?type=Warehouse)?$`), { value: [{ id: "wh-9", displayName: "wh_acc", type: "Warehouse" }] });
    const accProps = get(new RegExp(`/workspaces/${ACC}/warehouses/wh-9$`), { properties: { connectionString: "abc.datawarehouse.fabric.microsoft.com" } });
    let ran = 0;
    const sql = async () => (ran++, { columns: [], rows: [], rowsAffected: 1 });
    const args = ["sql", "--workspace", "ACC-test-project", "--item", "wh_acc", "--type", "Warehouse", "--query", "insert into t values (1)"];
    const ask = await go([accWh, accProps], args, { env: { AIHUB_FABRIC_SQL_ROUTE: "endpoint", AIHUB_CONFIG_HOME: tmp() }, setup: (c) => (c.sql = sql) });
    expect(ask.code).toBe(3);
    expect(ask.errs.join(" ")).toContain("statement(s) change data in 'ACC-test-project' (ACC)");
    expect(ran).toBe(0);
    const yes = await go([accWh, accProps], [...args, "--yes"], { env: { AIHUB_FABRIC_SQL_ROUTE: "endpoint", AIHUB_CONFIG_HOME: tmp() }, setup: (c) => (c.sql = sql) });
    expect(yes.code).toBe(0);
    expect(ran).toBe(1);
    const read = await go([accWh, accProps], ["sql", "--workspace", "ACC-test-project", "--item", "wh_acc", "--type", "Warehouse", "--query", "select 1 as n"], { env: { AIHUB_FABRIC_SQL_ROUTE: "endpoint", AIHUB_CONFIG_HOME: tmp() }, setup: (c) => (c.sql = async () => ({ columns: ["n"], rows: [[1]] })) });
    expect(read.code).toBe(0);
  });
});

describe("sql route helpers", () => {
  it("tells a network failure from a query or login error", () => {
    for (const m of ["connect ETIMEDOUT 1.2.3.4:1433", "connect ECONNREFUSED", "Failed to connect to x:1433 in 15000ms", "Connection lost - socket hang up", "getaddrinfo ENOTFOUND x"]) expect(isEndpointUnreachable(m), m).toBe(true);
    for (const m of ["Login failed for user", "Invalid object name 't'", "Incorrect syntax near 'x'", "permission denied"]) expect(isEndpointUnreachable(m), m).toBe(false);
  });
  it("turns T-SQL TOP and [brackets] into Spark SQL", () => {
    expect(toSparkSql("SELECT TOP 10 a FROM [dbo].[t];")).toBe("SELECT a FROM `dbo`.`t` LIMIT 10");
    expect(toSparkSql("select distinct top (3) a from t")).toBe("select distinct a from t LIMIT 3");
    expect(toSparkSql("select a from t limit 2")).toBe("select a from t limit 2");
  });
  it("reads the route from the environment, then team.yaml, else auto; the doctor line says which", () => {
    expect(sqlRouteSetting({ fabric: { sqlRoute: "livy" } }, {})).toEqual({ route: "livy", source: "team.yaml" });
    expect(sqlRouteSetting({ fabric: { sqlRoute: "livy" } }, { AIHUB_FABRIC_SQL_ROUTE: "endpoint" })).toEqual({ route: "endpoint", source: "AIHUB_FABRIC_SQL_ROUTE" });
    expect(sqlRouteSetting({ fabric: { sqlRoute: "nonsense" } }, {})).toEqual({ route: "auto", source: "default" });
    const env = { AIHUB_CONFIG_HOME: tmp() };
    const now = Date.parse("2026-11-28T10:00:00Z");
    expect(routeLine({ route: "auto", source: "default" }, env, now)).toContain("the SQL endpoint first, Livy when it cannot be reached");
    rememberEndpointUnreachable(env, now, "ETIMEDOUT");
    expect(routeLine({ route: "auto", source: "default" }, env, now + 60_000)).toContain("use Livy until 2026-11-28 22:00 UTC");
    expect(endpointUnreachableUntil(env, now + 13 * 3600_000)).toBeUndefined();
    expect(routeLine({ route: "livy", source: "team.yaml" }, env, now)).toContain("never tried");
  });
});

describe("connections, udf, notebook tests", () => {
  const SECRET = "kv-secret-value-123";
  it("connection create resolves kv:// references with az and never prints the secret; dry-run masks it", async () => {
    const f = join(tmp(), "c.json");
    writeFileSync(f, JSON.stringify({ displayName: "sql-test", connectivityType: "ShareableCloud", credentialDetails: { credentials: { credentialType: "Basic", username: "u", password: "kv://vault1/pw" } } }));
    const exec = (cmd: string, a: string[]) => (cmd === "az" && a.includes("vault1") ? `${SECRET}\n` : "");
    const ok = await go([send("POST", /\/connections$/, { id: "c1", displayName: "sql-test", credentialDetails: { credentials: { password: SECRET } } })], ["connection", "create", "--body-file", f], { setup: (c) => (c.exec = exec) });
    expect(ok.calls.at(-1)!.body.credentialDetails.credentials.password).toBe(SECRET);
    expect(ok.out).not.toContain(SECRET);
    const dry = await go([], ["connection", "create", "--body-file", f, "--dry-run"], { setup: (c) => (c.exec = exec) });
    expect(dry.out).toContain("<redacted>");
    expect(dry.out).not.toContain("kv://vault1/pw");
    const prd = join(tmp(), "p.json");
    writeFileSync(prd, JSON.stringify({ displayName: "PRD sales" }));
    expect((await go([], ["connection", "create", "--body-file", prd])).errs[0]).toContain("is PRD");
  });
  it("connection delete needs the exact name", async () => {
    const r = [get(/connections\/c1$/, { displayName: "sql-test" }), send("DELETE", /connections\/c1$/)];
    expect((await go(r, ["connection", "delete", "--connection", "c1", "--confirm-name", "wrong"])).errs[0]).toContain("exact connection name 'sql-test'");
    expect((await go(r, ["connection", "delete", "--connection", "c1", "--confirm-name", "sql-test"])).out).toContain("deleted connection sql-test");
  });
  it("udf invoke tries /invoke, then falls back on 404", async () => {
    const ok = await go([items, send("POST", /functions\/add\/invoke$/, { output: 3 })], ["udf", "invoke", "--workspace", "DEV-test-project", "--item", "udf_calc", "--function", "add"]);
    expect(ok.out).toContain("invoked add");
    const fb = await go([items, { method: "POST", match: /functions\/add\/invoke$/, respond: () => ({ status: 404, body: {} }) }, send("POST", /functions\/add$/, { output: 4 })], ["udf", "invoke", "--workspace", "DEV-test-project", "--item", "udf_calc", "--function", "add"]);
    expect(fb.out).toContain('"output": 4');
  });
  it("notebook test: only assert/print lines, only in an 'AIHub E2E' notebook, verified against the prepared run", async () => {
    const env = { AIHUB_HOME: tmp() };
    const base = ["--workspace", "DEV-test-project", "--item", "AIHub E2E smoke"];
    const bad = await go([items], ["notebook-test", "prepare", ...base, "--source", "import os"], { env });
    expect(bad.errs[0]).toContain("only `assert");
    const wrong = await go([items], ["notebook-test", "prepare", "--workspace", "DEV-test-project", "--item", "nb_load", "--source", "assert 1 == 1"], { env });
    expect(wrong.errs[0]).toContain("AIHub E2E");
    const prep = await go([items, send("POST", /updateDefinition$/)], ["notebook-test", "prepare", ...base, "--source", "assert 1 == 1\nprint('ok')"], { env });
    expect(prep.out).toContain("prepared the smoke test");
    const part = prep.calls.at(-1)!.body.definition.parts[0];
    expect(Buffer.from(part.payload, "base64").toString()).toContain("assert 1 == 1");
    const run = await go([items, send("POST", /jobs\/instances\?jobType=RunNotebook$/, {}, { status: 202, headers: { location: "https://x/v1/workspaces/w/items/nbt-1/jobs/instances/run-7" } })], ["notebook-test", "run", ...base], { env });
    expect(run.out).toContain("job run-7");
    const ver = await go([items, get(/items\/nbt-1\/jobs\/instances\/run-7$/, { id: "run-7", status: "Completed" })], ["notebook-test", "verify", ...base, "--job", "run-7"], { env });
    expect(ver.out).toContain("PASSED");
    expect((await go([items], ["notebook-test", "verify", ...base, "--job", "other"], { env })).errs[0]).toContain("not the run of the prepared");
    expect((await go([items], ["notebook-test", "run", ...base], { env: { AIHUB_HOME: tmp() } })).errs[0]).toContain("no smoke test was prepared");
  });
});

describe("dbt", () => {
  const PROJECT = {
    "dbt_project.yml": "name: shop\nprofile: shop\nmodel-paths: [models]\n",
    "models/a.sql": "select 1",
    "profiles.yml": "shop:\n  target: dev\n  outputs:\n    dev:\n      type: fabric\n      server: abc.datawarehouse.fabric.microsoft.com\n      database: wh_test\n      schema: dbo\n      password: hunter2\n      authentication: CLI\n",
    "target/run_results.json": JSON.stringify({ args: { which: "build" }, results: [{ status: "success", unique_id: "model.shop.a" }, { status: "error", unique_id: "model.shop.b", message: "Database Error token=abcdefgh1234" }] }),
    "logs/dbt.log": "line1\nline2",
  };
  const whRoutes = [get(new RegExp(`/workspaces/${WS}/items\\?type=Warehouse$`), { value: [ITEMS[3]] }), get(new RegExp(`/workspaces/${WS}/warehouses/wh-1$`), { properties: { connectionString: "abc.datawarehouse.fabric.microsoft.com" } })];

  it("detect masks credentials, results lists failures with redacted messages", async () => {
    const dir = repo(PROJECT);
    const a = await go([], ["dbt", "detect"], { dir, setup: (c) => (c.spawn = () => ({ status: 0, stdout: "Core: 1.9.0\n", stderr: "" })) });
    expect(a.out).toContain("1 dbt project(s)");
    expect(a.out).toContain("shop/dev: fabric -> route warehouse (default)");
    expect(a.out).not.toContain("hunter2");
    expect(a.out).toContain("Core: 1.9.0");
    const b = await go([], ["dbt", "results"], { dir });
    expect(b.out).toContain("error model.shop.b: Database Error");
    expect(b.out).not.toContain("abcdefgh1234");
    expect(b.out).toContain("line2");
  });

  it("run proves the profile target is a warehouse of the workspace, then spawns dbt without a shell", async () => {
    const dir = repo(PROJECT);
    const seen: any[] = [];
    const spawn = (cmd: string, args: string[], cwd: string) => (seen.push({ cmd, args, cwd }), { status: 0, stdout: "ok", stderr: "" });
    const r = await go(whRoutes, ["dbt", "run", "--workspace", "DEV-test-project", "--command", "build", "--select", "a+", "--full-refresh"], { dir, setup: (c) => (c.spawn = spawn) });
    expect(r.code).toBe(0);
    expect(seen[0].cmd).toBe("dbt");
    expect(seen[0].args).toEqual(expect.arrayContaining(["build", "--select", "a+", "--full-refresh", "--project-dir"]));
    expect(r.out).toContain("dbt build succeeded");
    const other = repo({ ...PROJECT, "profiles.yml": PROJECT["profiles.yml"].replace("wh_test", "other_db") });
    const bad = await go(whRoutes, ["dbt", "run", "--workspace", "DEV-test-project", "--command", "build"], { dir: other, setup: (c) => (c.spawn = spawn) });
    expect(bad.errs[0]).toContain("is not a Warehouse in DEV-test-project");
    expect(seen).toHaveLength(1);
    expect((await go(whRoutes, ["dbt", "run", "--workspace", "DEV-test-project", "--command", "build", "--select=--vars"], { dir, setup: (c) => (c.spawn = spawn) })).errs[0]).toContain("must not look like a flag");
    expect((await go(whRoutes, ["dbt", "run", "--workspace", "DEV-test-project", "--command", "clean"], { dir })).errs[0]).toContain("--command must be one of");
    expect((await go(whRoutes, ["dbt", "run", "--workspace", "ACC-test-project", "--command", "build"], { dir })).errs[0]).toContain("is ACC");
    const fail = await go(whRoutes, ["dbt", "run", "--workspace", "DEV-test-project", "--command", "build"], { dir, setup: (c) => (c.spawn = () => ({ status: 2, stdout: "", stderr: "boom" })) });
    expect(fail.code).toBe(1);
  });

  it("scaffold writes a project without secrets and refuses to overwrite", async () => {
    const dir = repo();
    const a = await go([items, ...whRoutes], ["dbt", "scaffold", "--route", "warehouse", "--workspace", "DEV-test-project", "--warehouse", "wh_test", "--project-name", "demo"], { dir });
    expect(a.out).toContain("scaffolded dbt project demo");
    const profiles = readFileSync(join(dir, "demo", "profiles.yml"), "utf8");
    expect(profiles).toContain("authentication: CLI");
    expect(profiles).toContain("database: wh_test");
    expect(profiles).not.toMatch(/password|secret/i);
    expect(existsSync(join(dir, "demo", "models", "marts", "mart_example.sql"))).toBe(true);
    const again = await go([items, ...whRoutes], ["dbt", "scaffold", "--route", "warehouse", "--workspace", "DEV-test-project", "--warehouse", "wh_test", "--project-name", "demo"], { dir });
    expect(again.errs[0]).toContain("refusing to overwrite");
  });

  it("upload sends the project (without profiles.yml) to OneLake; save-job builds the definition; get-job decodes it", async () => {
    const dir = repo(PROJECT);
    const dfs: Route[] = [{ method: "PUT", match: /onelake/, respond: () => ({ body: {} }) }, { method: "PATCH", match: /onelake/, respond: () => ({ body: {} }) }];
    const up = await go([items, ...dfs], ["dbt", "upload", "--workspace", "DEV-test-project", "--lakehouse", "lh_test", "--folder-path", "dbt/shop"], { dir });
    const urls = up.calls.filter((c) => c.method === "PUT").map((c) => decodeURIComponent(c.url));
    expect(urls.some((u) => u.includes("Files/dbt/shop/models/a.sql"))).toBe(true);
    expect(urls.some((u) => u.includes("profiles.yml"))).toBe(false);
    expect(up.out).toContain("uploaded");
    const save = await go([items, itemsOfType("DataBuildToolJob"), ...whRoutes.slice(1), send("POST", /dataBuildToolJobs$/, { id: "j1" }, { status: 201 })], ["dbt", "save-job", "--workspace", "DEV-test-project", "--warehouse", "wh_test", "--name", "dbt_job", "--schema", "analytics"], { dir });
    expect(save.out).toContain("created dbt job dbt_job");
    const def = save.calls.at(-1)!.body.definition.parts;
    const content = JSON.parse(Buffer.from(def.find((p: any) => p.path === "dbt-content.json").payload, "base64").toString());
    expect(content).toMatchObject({ project: { projectType: "OneLake", folderPath: "dbt" }, profile: { profileType: "DataWarehouse", schema: "analytics", connectionSettings: { properties: { typeProperties: { workspaceId: WS, artifactId: "wh-1" } } } } });
    expect(def.some((p: any) => p.path === "Code/dbt/models/a.sql")).toBe(true);
    expect(def.some((p: any) => p.path.endsWith("profiles.yml"))).toBe(false);
  });
});

describe("servicePrincipal per group", () => {
  it("a group object carries its service principal name", async () => {
    const { saveSpFile } = await import("../src/lib/fabric-auth.js");
    const home = tmp();
    saveSpFile({ env: { AIHUB_HOME: home } }, { principals: { ci: { tenant: "t1", clientId: "c1", secretRef: "kv://v/s" } } });
    const r = await go([items, send("POST", /oauth2/, { access_token: "sp-tok", expires_in: 3600 })], ["run", "--workspaces", "devs", "--item", "nb_load", "--dry-run"], { env: { AIHUB_HOME: home, AIHUB_FABRIC_TOKEN: "" }, setup: (c) => (c.exec = () => "secret-value") });
    expect(r.code).toBe(0);
    const login = r.calls.find((c) => c.url.includes("oauth2"))!;
    expect(String(login.body)).toContain("client_id=c1");
    expect(r.calls.find((c) => c.url.includes("/items"))!.headers.Authorization).toBe("Bearer sp-tok");
  });
});

describe("remaining legacy rows", () => {
  it("domain, deployment, ML endpoint, Databricks discovery and eventstream state run through api", async () => {
    const d = await go([get(/admin\/domains\/d1$/, { id: "d1", displayName: "Sales" })], ["api", "get_domain", "--arg", "domainId=d1"]);
    expect(d.out).toContain("Sales");
    const ops = await go([get(/deploymentPipelines\/dp1\/operations$/, { value: [{ id: "o1" }] })], ["api", "list_deployment_operations", "--arg", "deploymentPipelineId=dp1"]);
    expect(ops.out).toContain("1 operations");
    const db = await go([items, get(/azureDatabricks\/catalogs\?databricksWorkspaceConnectionId=c1&maxResults=50$/, { value: [{ name: "main" }] })], ["api", "discover_databricks_catalog", "--workspace", "DEV-test-project", "--arg", "connectionId=c1", "--arg", "maxResults=50"]);
    expect(db.out).toContain("1 catalogs");
    const es = await go([items, send("POST", /eventstreams\/.*\/topology\/resume$/)], ["api", "set_eventstream_state", "--workspace", "DEV-test-project", "--item", "nb_load", "--arg", "action=resume", "--arg", "startType=Now"]);
    expect(es.calls.at(-1)!.body).toEqual({ startType: "Now" });
    const acc = await go([items], ["api", "save_custom_pool", "--workspace", "ACC-test-project", "--dry-run"]);
    expect(acc.errs[0]).toContain("is ACC");
  });
  it("uploads an environment library as multipart to the staging, refusing odd file names", async () => {
    const dir = tmp();
    writeFileSync(join(dir, "mylib-1.0-py3-none-any.whl"), "PK-binary");
    writeFileSync(join(dir, "bad.exe"), "x");
    const envItems = get(new RegExp(`/workspaces/${WS}/items$`), { value: [{ id: "env-1", displayName: "env_main", type: "Environment" }] });
    const up = await go([envItems, { method: "POST", match: /environments\/env-1\/staging\/libraries$/, respond: () => ({ body: {} }) }], ["environment", "upload-library", "--workspace", "DEV-test-project", "--item", "env_main", "--file", join(dir, "mylib-1.0-py3-none-any.whl")]);
    expect(up.out).toContain("uploaded mylib-1.0-py3-none-any.whl");
    expect(up.calls.at(-1)!.headers["Content-Type"]).toMatch(/^multipart\/form-data; boundary=/);
    const bad = await go([envItems], ["environment", "upload-library", "--workspace", "DEV-test-project", "--item", "env_main", "--file", join(dir, "bad.exe")]);
    expect(bad.errs[0]).toContain("must end in");
  });
  it("a connection body with an inline secret is refused", async () => {
    const f = join(tmp(), "c.json");
    writeFileSync(f, JSON.stringify({ displayName: "sql-test", credentialDetails: { credentials: { password: "plain-secret" } } }));
    const r = await go([], ["connection", "create", "--body-file", f]);
    expect(r.errs[0]).toContain("no secret may be inline");
    expect(r.errs[0]).not.toContain("plain-secret");
  });
});

describe("sql fallback (.NET SqlClient on Windows)", () => {
  it("normalises what ConvertTo-Json makes of one column or one row", () => {
    expect(parseSqlJson('{"columns":"name","rows":[["dbo"],["sys"]]}')).toEqual({ columns: ["name"], rows: [["dbo"], ["sys"]] });
    expect(parseSqlJson('{"columns":["a","b"],"rows":[1,"x"]}')).toEqual({ columns: ["a", "b"], rows: [[1], ["x"]] });
    expect(parseSqlJson('{"columns":["a"],"rows":[]}')).toEqual({ columns: ["a"], rows: [] });
  });
  it("sees a dropped connection, not a query error", () => {
    expect(isDroppedConnection("Connection lost - socket hang up (host x)")).toBe(true);
    expect(isDroppedConnection("Invalid object name 'x'")).toBe(false);
  });
  it("gives the SQL audience its own token cache file (it used to share the OneLake one, so the SQL endpoint got a storage token)", async () => {
    const sqlFile = join(tmpdir(), "aihub-token-https-database-windows-net.json");
    rmSync(sqlFile, { force: true });
    const exec = () => JSON.stringify({ accessToken: "sql-token", expires_on: 4_000_000_000 });
    expect(await makeFabricAuth({ env: {}, exec, resource: "https://database.windows.net", now: () => 1 })()).toBe("Bearer sql-token");
    expect(JSON.parse(readFileSync(sqlFile, "utf8")).token).toBe("sql-token");
    rmSync(sqlFile, { force: true });
  });
});

const jwtOf = (oid: string) => `h.${Buffer.from(JSON.stringify({ oid })).toString("base64url")}.s`;

describe("sql on a lakehouse with a same-named SQL endpoint", () => {
  it("picks the Lakehouse instead of reporting the name as ambiguous", async () => {
    const both = get(new RegExp(`/workspaces/${WS}/items$`), { value: [{ id: "lh-1", displayName: "lh_test", type: "Lakehouse" }, { id: "ep-1", displayName: "lh_test", type: "SQLEndpoint" }] });
    const lh = get(new RegExp(`/workspaces/${WS}/lakehouses/lh-1$`), { properties: { sqlEndpointProperties: { connectionString: "abc.datawarehouse.fabric.microsoft.com" } } });
    const seen: any[] = [];
    const r = await go([both, lh], ["sql", "--workspace", "DEV-test-project", "--item", "lh_test", "--query", "select 1 as x"], { setup: (c) => (c.sql = async (ep: any) => (seen.push(ep), { columns: ["x"], rows: [[1]] })) });
    expect(r.code).toBe(0);
    expect(seen[0]).toMatchObject({ host: "abc.datawarehouse.fabric.microsoft.com", database: "lh_test" });
  });
});

describe("spark stop", () => {
  const sessions = get(new RegExp(`/workspaces/${WS}/spark/livySessions$`), {
    value: [
      // shape of the real monitoring API: item.itemId, lower-case itemType, a lakehouse Livy session reports its own id as job id
      { livyId: "L1", state: "Idle", item: { itemId: "nb-1" }, itemType: "notebook", itemName: "nb_load", jobInstanceId: "job-1", submitter: { id: "me-oid" } },
      { livyId: "L2", state: "InProgress", item: { itemId: "lh-1" }, itemType: "lakehouse", itemName: "lh_test", jobInstanceId: "L2", submitter: { id: "me-oid" } },
      { livyId: "L3", state: "Succeeded", item: { itemId: "nb-1" }, itemType: "notebook", itemName: "nb_load", jobInstanceId: "job-0", submitter: { id: "me-oid" } },
      { livyId: "L4", state: "Idle", item: { itemId: "nb-1" }, itemType: "notebook", itemName: "nb_load", jobInstanceId: "job-4", submitter: { id: "colleague-oid" } },
    ],
  });
  it("dry-run lists only the active sessions and changes nothing", async () => {
    const r = await go([sessions], ["spark", "stop", "--workspace", "DEV-test-project", "--all-mine", "--dry-run"]);
    expect(r.out).toContain("cancel the job L1");
    expect(r.out).toContain("close the Livy session L2");
    expect(r.out).not.toContain("L3");
    expect(r.calls.every((c: any) => c.method === "GET")).toBe(true);
  });
  it("--all-mine needs --yes; with it the Livy session is deleted and the notebook job cancelled", async () => {
    const no = await go([sessions], ["spark", "stop", "--workspace", "DEV-test-project", "--all-mine"]);
    expect(no.errs[0]).toContain("add --yes");
    const r = await go([sessions, send("DELETE", /lakehouses\/lh-1\/livyapi\/versions\/2023-12-01\/sessions\/L2$/), send("POST", /items\/nb-1\/jobs\/instances\/job-1\/cancel$/)], ["spark", "stop", "--workspace", "DEV-test-project", "--all-mine", "--yes"]);
    expect(r.out).toContain("stopped 2 Spark session(s)");
  });
  it("--all-mine with a user token stops only sessions submitted by that identity (live: item id came out as 'undefined' before)", async () => {
    const env = { AIHUB_FABRIC_TOKEN: jwtOf("me-oid") };
    const r = await go([sessions, send("DELETE", /lakehouses\/lh-1\/livyapi\/versions\/2023-12-01\/sessions\/L2$/), send("POST", /items\/nb-1\/jobs\/instances\/job-1\/cancel$/)], ["spark", "stop", "--workspace", "DEV-test-project", "--all-mine", "--yes"], { env });
    expect(r.out).toContain("stopped 2 Spark session(s)");
    expect(r.calls.filter((c: any) => c.method !== "GET")).toHaveLength(2);
    expect(r.calls.some((c: any) => /job-4|undefined/.test(c.url))).toBe(false);
  });
  it("needs --session or --all-mine, and a known session", async () => {
    expect((await go([sessions], ["spark", "stop", "--workspace", "DEV-test-project"])).errs[0]).toContain("usage");
    expect((await go([sessions], ["spark", "stop", "--workspace", "DEV-test-project", "--session", "nope"])).errs[0]).toContain("no Spark session nope");
  });
});
