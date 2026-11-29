import { describe, expect, it } from "vitest";
import { itemNames, maxParallelSpark, startable, type RunRow } from "../src/commands/fabric-run-many.js";
import { main } from "../src/router.js";
import { ctxFor, fakeFetch, makeRepo, sh, tmp, write, type Route } from "./helpers.js";
import { getWarm, setWarm, warmKey } from "../src/lib/fabric-livy-warm.js";

const WS = "22222222-2222-2222-2222-222222222222";
const team = (extra = "") => `version: 1
fabric:
  workspaces:
    - { name: DEV-test-project, id: ${WS}, environment: dev }
${extra}`;

function repo(teamText: string): string {
  const { dir } = makeRepo();
  write(dir, ".agents/skills/_shared/references/team.yaml", teamText);
  sh(dir, ["add", "."]);
  sh(dir, ["commit", "-m", "team"]);
  return dir;
}

const ITEMS = [
  { id: "nb-a", displayName: "nb_a", type: "Notebook" },
  { id: "nb-b", displayName: "nb_b", type: "Notebook" },
  { id: "nb-c", displayName: "nb_c", type: "Notebook" },
  { id: "pl-x", displayName: "pl_x", type: "DataPipeline" },
  { id: "lh-1", displayName: "lh_core", type: "Lakehouse" },
];

/** A fake Fabric: every started job takes `polls` status reads; `fail` ends Failed; `full` answers 430 to the first start. */
function fabric(opts: { polls?: number; fail?: string[]; full?: string[] } = {}) {
  const st = { running: new Map<string, number>(), maxSpark: 0, starts: [] as string[], refusedOnce: new Set<string>() };
  const routes: Route[] = [
    { match: new RegExp(`/workspaces/${WS}/items$`), respond: () => ({ body: { value: ITEMS } }) },
    {
      method: "POST",
      match: /\/items\/([a-z-]+)\/jobs\/instances\?jobType=\w+$/,
      respond: (req: any) => {
        const id = /items\/([a-z-]+)\/jobs/.exec(req.url)![1];
        if (opts.full?.includes(id) && !st.refusedOnce.has(id)) {
          st.refusedOnce.add(id);
          return { status: 430, body: { errorCode: "TooManyRequestsForCapacity", message: "HTTP Response code 430: capacity compute limit" } };
        }
        st.starts.push(id);
        st.running.set(id, 0);
        const spark = [...st.running.keys()].filter((k) => k.startsWith("nb-")).length;
        st.maxSpark = Math.max(st.maxSpark, spark);
        return { status: 202, headers: { location: `https://api.fabric.microsoft.com/v1/workspaces/${WS}/items/${id}/jobs/instances/job-${id}` } };
      },
    } as any,
    {
      match: /\/items\/([a-z-]+)\/jobs\/instances\/job-[a-z-]+$/,
      respond: (req: any) => {
        const id = /items\/([a-z-]+)\/jobs/.exec(req.url)![1];
        const n = (st.running.get(id) ?? 0) + 1;
        st.running.set(id, n);
        if (n < (opts.polls ?? 2)) return { body: { id: `job-${id}`, status: "InProgress", startTimeUtc: "2026-11-28T10:00:00Z" } };
        st.running.delete(id);
        const failed = opts.fail?.includes(id);
        return { body: { id: `job-${id}`, status: failed ? "Failed" : "Completed", startTimeUtc: "2026-11-28T10:00:00Z", endTimeUtc: "2026-11-28T10:01:30Z", ...(failed ? { failureReason: { errorCode: "SparkError", message: "AnalysisException: table not found" } } : {}) } };
      },
    } as any,
  ];
  return { st, routes };
}

async function run(teamText: string, args: string[], f: ReturnType<typeof fabric>, home = tmp()) {
  const dir = repo(teamText);
  const { fn, calls } = fakeFetch(f.routes);
  const { ctx, lines, errs } = ctxFor(dir, fn);
  ctx.env = { AIHUB_FABRIC_TOKEN: "synthetic-token", AIHUB_POLL_MS: "0", AIHUB_CONFIG_HOME: home };
  const code = await main(["fabric", "run", "--workspace", "DEV-test-project", ...args], ctx);
  return { code, out: lines.join("\n"), errs, calls };
}

describe("aihub fabric run with several items", () => {
  it("a pipeline and three notebooks in one call: the pipeline at once, notebooks at most maxParallelSpark at a time, one line per item", async () => {
    const f = fabric({ polls: 2 });
    const r = await run(team("  maxParallelSpark: 2"), ["--item", "nb_a", "--item", "nb_b", "--item", "nb_c", "--item", "pl_x", "--wait"], f);
    expect(r.code).toBe(0);
    expect(f.st.maxSpark).toBe(2);
    expect(f.st.starts.slice(0, 3).sort()).toEqual(["nb-a", "nb-b", "pl-x"]);
    expect(f.st.starts).toContain("nb-c");
    expect(r.out).toContain("4 item(s) in DEV-test-project (dev)");
    for (const n of ["nb_a", "nb_b", "nb_c", "pl_x"]) expect(r.out).toMatch(new RegExp(`${n} \\| \\w+ \\| Completed \\| 1m30s`));
  });

  it("one failure: the others still finish, its short cause is in its line, the exit code is the worst", async () => {
    const f = fabric({ fail: ["nb-b"] });
    const r = await run(team(), ["--items", "nb_a,nb_b,pl_x", "--wait"], f);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/nb_a \| Notebook \| Completed/);
    expect(r.out).toMatch(/nb_b \| Notebook \| Failed .*AnalysisException: table not found/);
    expect(r.out).toMatch(/pl_x \| DataPipeline \| Completed/);
    expect(r.out).toContain("full log: aihub fabric logs --workspace DEV-test-project --item nb_b --job job-nb-b");
    expect(r.errs.join(" ")).toContain("1 of 3 item(s) did not complete: nb_b");
  });

  it("a full capacity (430) at the start waits in the queue and starts later instead of failing", async () => {
    const f = fabric({ full: ["nb-a"] });
    const r = await run(team("  maxParallelSpark: 1"), ["--item", "nb_a", "--item", "nb_b", "--wait"], f);
    expect(r.code).toBe(0);
    expect(f.st.maxSpark).toBe(1);
    expect(f.st.starts).toEqual(expect.arrayContaining(["nb-a", "nb-b"]));
    expect(r.out).not.toContain("Error");
  });

  it("without --wait: starts what may start now and says which notebooks wait for a slot", async () => {
    const f = fabric();
    const r = await run(team("  maxParallelSpark: 1"), ["--item", "nb_a", "--item", "nb_b", "--item", "pl_x", "--json"], f);
    const j = JSON.parse(r.out.split("\n").filter((l) => l.startsWith("{")).pop()!).result;
    expect(j.items.map((i: any) => [i.item, i.status])).toEqual([["nb_a", "Started"], ["nb_b", "Waiting for a Spark slot"], ["pl_x", "Started"]]);
    expect(f.st.starts.sort()).toEqual(["nb-a", "pl-x"]);
  });

  it("refuses items that cannot run, and a dry-run starts nothing", async () => {
    const bad = await run(team(), ["--item", "nb_a", "--item", "lh_core", "--wait"], fabric());
    expect(bad.errs.join(" ")).toContain("only notebooks, pipelines and Copy jobs run on demand: lh_core (Lakehouse)");
    const dry = await run(team(), ["--item", "nb_a", "--item", "pl_x", "--dry-run"], fabric());
    expect(dry.out).toContain("at most 6 at a time");
    expect(dry.calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("one --item is the run it always was", async () => {
    const f = fabric({ polls: 1 });
    const r = await run(team(), ["--item", "nb_a", "--wait"], f);
    expect(r.code).toBe(0);
    expect(r.out).toContain("job job-nb-a: Completed (nb_a)");
  });
});

describe("warm Livy sessions and notebook runs", () => {
  it("a warm Livy session of this PC in the workspace is closed before the notebooks start (it would hold the capacity)", async () => {
    const home = tmp();
    const env = { AIHUB_CONFIG_HOME: home } as NodeJS.ProcessEnv;
    setWarm(env, warmKey(WS, "lh-1"), { sessionId: "S9", lastUsed: Date.now(), started: Date.now() });
    setWarm(env, warmKey("99999999-9999-9999-9999-999999999999", "lh-2"), { sessionId: "S8", lastUsed: Date.now(), started: Date.now() });
    const f = fabric();
    let closed = "";
    f.routes.push({ method: "DELETE", match: /livyapi\/versions\/2023-12-01\/sessions\/S9$/, respond: (c: any) => ((closed = c.url), { body: {} }) } as any);
    const r = await run(team(), ["--item", "nb_a", "--item", "pl_x", "--wait"], f, home);
    expect(r.code).toBe(0);
    expect(closed).toContain(`/workspaces/${WS}/lakehouses/lh-1/livyapi/versions/2023-12-01/sessions/S9`);
    expect(r.out).toContain("closed 1 warm Livy session(s) of this PC");
    expect(getWarm(env, warmKey(WS, "lh-1"))).toBeUndefined();
    expect(getWarm(env, warmKey("99999999-9999-9999-9999-999999999999", "lh-2"))?.sessionId).toBe("S8");
  });
});

describe("helpers", () => {
  it("item names from --item and --items, once each; the Spark ceiling from team.yaml", () => {
    expect(itemNames({ itemList: ["a", "b"], items: "c, A ,d" })).toEqual(["a", "b", "c", "d"]);
    expect(itemNames({ item: "x" })).toEqual(["x"]);
    expect(maxParallelSpark({ fabric: { maxParallelSpark: 3 } })).toBe(3);
    expect(maxParallelSpark({ fabric: { maxParallelSpark: 0 } })).toBe(6);
    expect(maxParallelSpark(undefined)).toBe(6);
  });
  it("startable: pipelines always, Spark items up to the ceiling counting the running ones", () => {
    const row = (name: string, spark: boolean, state: RunRow["state"]): RunRow => ({ item: { id: name, displayName: name, type: spark ? "Notebook" : "DataPipeline" } as any, spark, state, capacityWaits: 0 });
    const rows = [row("a", true, "running"), row("b", true, "queued"), row("c", true, "queued"), row("p", false, "queued")];
    expect(startable(rows, 2).map((r) => r.item.displayName)).toEqual(["b", "p"]);
    rows[1].notBefore = Date.now() + 60_000;
    expect(startable(rows, 2).map((r) => r.item.displayName)).toEqual(["c", "p"]);
  });
});
