import { describe, expect, it } from "vitest";
import { commands, main } from "../src/router.js";
import { errorWords, namedIn } from "../src/lib/pipelineSinceGreen.js";
import { ctxFor, fakeFetch, makeRepo, type Route } from "./helpers.js";

const sha = (c: string) => c.padEnd(40, "0");
const G_SELF = sha("aaa1111");
const R_SELF = sha("bbb2222");
const G_DEV = sha("ccc3333");
const R_DEV = sha("ddd4444");
const get = (re: RegExp, body: unknown): Route => ({ match: re, respond: () => ({ body }) });
const post = (re: RegExp, body: unknown): Route => ({ method: "POST", match: re, respond: () => ({ body }) });

const build = (id: number, result: string, branch: string, commit: string) => ({
  id,
  status: "completed",
  result,
  sourceBranch: `refs/heads/${branch}`,
  sourceVersion: commit,
  finishTime: "2026-12-03T06:00:00Z",
  definition: { id: 9, name: "integration_test" },
  repository: { id: "central-id", name: "cdp_central_repo" },
});
const resources = (self: string, dev: string) => ({ resources: { repositories: { self: { repository: { id: "central-id" }, version: self }, developers: { repository: { id: "dev-id", fullName: "GIT Dataplatform/cdp_developers" }, version: dev } } } });

function ado(o: { greenOnBranch: boolean }): Route[] {
  return [
    get(/build\/builds\/50\/timeline/, { records: [{ id: "t", type: "Task", name: "Robot", result: "failed", order: 1, log: { id: 2 } }] }),
    { match: /build\/builds\/50\/logs\/2/, respond: () => ({ text: "2026-12-03T07:00:00.0000000Z ##[error]Table 'dim_customer' not found in load_customers.sql\n" }) },
    get(/build\/builds\/50\?/, build(50, "failed", "feature/7-x", R_SELF)),
    // succeeded runs per branch
    { match: /build\/builds\?.*branchName=refs%2Fheads%2Ffeature%2F7-x/, respond: () => ({ body: { value: o.greenOnBranch ? [build(48, "succeeded", "feature/7-x", G_SELF)] : [] } }) },
    { match: /build\/builds\?.*branchName=refs%2Fheads%2Fstaging/, respond: () => ({ body: { value: [build(40, "succeeded", "staging", G_SELF)] } }) },
    get(/pipelines\/9\/runs\/50\?/, resources(R_SELF, R_DEV)),
    get(/pipelines\/9\/runs\/(48|40)\?/, resources(G_SELF, G_DEV)),
    get(/git\/repositories\/dev-id\?/, { name: "cdp_developers" }),
    // commits per repository
    get(/repositories\/central-id\/commits\?/, { value: [{ commitId: R_SELF, comment: "Rename customer table" }, { commitId: sha("eee5555"), comment: "Docs" }] }),
    get(/repositories\/dev-id\/commits\?/, { value: [{ commitId: R_DEV, comment: "New test" }] }),
    get(new RegExp(`commits/${R_SELF}/changes`), { changes: [{ item: { path: "/models/load_customers.sql" } }] }),
    get(/commits\/eee5555\w*\/changes/, { changes: [{ item: { path: "/README.md" } }] }),
    get(new RegExp(`commits/${R_DEV}/changes`), { changes: [{ item: { path: "/tests/test_x.robot" } }] }),
    post(/pullrequestquery/, { results: [{ [R_SELF]: [{ pullRequestId: 5454 }] }] }),
    get(/pullrequests\/5454\?/, { pullRequestId: 5454, title: "Rename customer table" }),
    get(/pullrequests\/5454\/workitems/, { value: [] }),
  ];
}

async function go(routes: Route[]) {
  const { dir } = makeRepo();
  const f = fakeFetch(routes);
  const { ctx, lines, errs } = ctxFor(dir, f.fn);
  const code = await main(["pipeline", "since-green", "--run", "50"], ctx, commands);
  return { code, out: lines.join("\n"), errs };
}

describe("pipeline since-green: what changed since the last green integration test", () => {
  it("the last green run on the same branch, every repository the run checked out, the change named in the error first", async () => {
    const r = await go(ado({ greenOnBranch: true }));
    expect(r.errs).toEqual([]);
    expect(r.out).toContain("compared with run 48 on feature/7-x");
    expect(r.out).toContain("last green run on feature/7-x");
    expect(r.out).toMatch(/cdp_central_repo: aaa1111 -> bbb2222, 2 change\(s\)/);
    expect(r.out).toMatch(/cdp_developers: ccc3333 -> ddd4444, 1 change\(s\)/);
    const central = r.out.split("\n");
    const pr = central.findIndex((l) => l.includes('PR 5454 "Rename customer table"'));
    const docs = central.findIndex((l) => l.includes('"Docs"'));
    expect(pr).toBeGreaterThan(-1);
    expect(pr).toBeLessThan(docs);
    expect(central[pr]).toContain("named in the error: models/load_customers.sql");
  });

  it("no green run on the branch: the last green run on staging", async () => {
    const r = await go(ado({ greenOnBranch: false }));
    expect(r.out).toContain("compared with run 40 on staging");
    expect(r.out).toContain("no green run on feature/7-x: the last green run on staging");
  });

  it("logs --failed of an integration test shows the comparison right away, by default", async () => {
    const { dir } = makeRepo();
    const f = fakeFetch(ado({ greenOnBranch: true }));
    const { ctx, lines } = ctxFor(dir, f.fn);
    expect(await main(["pipeline", "logs", "--failed", "--run", "50"], ctx, commands)).toBe(0);
    const out = lines.join("\n");
    expect(out).toContain("since the last green run (aihub pipeline since-green --run 50):");
    expect(out).toContain("compared with run 48 on feature/7-x");
    expect(out).toContain("named in the error: models/load_customers.sql");
  });

  it("the words of an error and the files they name", () => {
    const w = errorWords(["Table 'dim_customer' not found in load_customers.sql"]);
    expect(w).toContain("load_customers.sql");
    expect(namedIn(["models/load_customers.sql", "README.md", "models/dim_customer.sql"], w)).toEqual(["models/load_customers.sql", "models/dim_customer.sql"]);
  });
});
