import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/router.js";
import { ctxFor, fakeFetch, makeRepo, type Route } from "./helpers.js";

const build = (status: string, result?: string) => ({
  id: 77,
  buildNumber: "20260101.7",
  status,
  result,
  sourceBranch: "refs/heads/feature/12-export",
  definition: { name: "ci" },
  _links: { web: { href: "https://dev.azure.com/ferron-org/test-project/_build/results?buildId=77" } },
});

function setup(routes: Route[], step = 1000) {
  const { dir } = makeRepo();
  const c = ctxFor(dir, fakeFetch(routes).fn);
  let t = 0;
  c.ctx.now = () => (t += step);
  c.ctx.sleep = async () => {};
  return { dir, ...c };
}

describe("aihub wait: the agent waits in the foreground for an outcome", () => {
  it("a run that ends: one line with the outcome, exit 0, nothing recorded or notified", async () => {
    let n = 0;
    const s = setup([{ match: /build\/builds\/77\?/, respond: () => ({ body: n++ < 2 ? build("inProgress") : build("completed", "failed") }) }]);
    expect(await main(["wait", "--run", "77"], s.ctx)).toBe(0);
    expect(n).toBe(3);
    expect(s.lines).toEqual(["run 77 (ci) failed on feature/12-export"]);
    expect(existsSync(join(s.dir, ".git", "aihub", "events.log"))).toBe(false);
  });

  it("nothing yet after --max: exit 6 and the hint to run it again (the shell tool has a time limit)", async () => {
    const s = setup([{ match: /build\/builds\/77\?/, respond: () => ({ body: build("inProgress") }) }], 20_000);
    expect(await main(["wait", "--run", "77", "--max", "1m", "--json"], s.ctx)).toBe(6);
    expect(JSON.parse(s.lines[0])).toEqual({ done: false, what: "run 77" });
    expect(s.errs.join("\n")).toContain("still waiting: nothing new on run 77 after 1 min; run the same aihub wait again");
  });

  it("--json gives done, failed and the outcome", async () => {
    const s = setup([{ match: /build\/builds\/77\?/, respond: () => ({ body: build("completed", "succeeded") }) }]);
    expect(await main(["wait", "--run", "77", "--json"], s.ctx)).toBe(0);
    expect(JSON.parse(s.lines[0])).toEqual({ done: true, what: "run 77", failed: false, outcome: "run 77 (ci) succeeded on feature/12-export" });
  });

  const prRoutes = (policies: object[]): Route[] => [
    { match: /pullrequests\/5\/threads/, respond: () => ({ body: { value: [] } }) },
    { match: /pullrequests\/5\?/, respond: () => ({ body: { pullRequestId: 5, status: "active", sourceRefName: "refs/heads/f", targetRefName: "refs/heads/main", reviewers: [] } }) },
    { match: /build\/builds\?/, respond: () => ({ body: { value: [] } }) },
    { match: /policy\/evaluations/, respond: () => ({ body: { value: policies } }) },
    { match: /git\/repositories\/[^/?]+\?/, respond: () => ({ body: { id: "r1", project: { id: "p1" } } }) },
  ];

  it("a PR without checks and without a build policy: at once 'ready for review', exit 0 (no hang until the shell time-out)", async () => {
    const s = setup(prRoutes([]));
    expect(await main(["wait", "--pr", "5"], s.ctx)).toBe(0);
    expect(s.lines).toEqual(["PR !5: no checks or build policies, ready for review"]);
  });

  it("a build policy whose run has not started after a minute: nothing to wait for", async () => {
    const policy = { evaluationId: "e1", status: "queued", configuration: { isBlocking: true, type: { displayName: "Build" }, settings: { displayName: "ci" } } };
    const s = setup(prRoutes([policy]), 20_000);
    expect(await main(["wait", "--pr", "5"], s.ctx)).toBe(0);
    expect(s.lines).toEqual(["no pipeline run or check on PR !5 after 1 min: nothing to wait for"]);
  });

  it("one thing at a time, and --until only for a PR or branch", async () => {
    const s = setup([]);
    expect(await main(["wait"], s.ctx)).toBe(1);
    expect(s.errs.join("\n")).toMatch(/usage: aihub wait/);
    expect(await main(["wait", "--run", "1", "--pr", "2"], s.ctx)).toBe(1);
    expect(await main(["wait", "--run", "1", "--until", "vote"], s.ctx)).toBe(1);
    expect(s.errs.join("\n")).toContain("--until is for --pr and --branch");
    expect(await main(["wait", "--run", "1", "--run", "2", "--pr", "3"], s.ctx)).toBe(1);
    expect(s.errs.join("\n")).toContain("several runs: only --run and --robot together");
  });

  it("several runs: one look at all of them per interval, the answer when the first ends, with the ones still running", async () => {
    let looks = 0;
    const b = (id: number, status: string, result?: string) => ({ ...build(status, result), id, definition: { name: id === 78 ? "tests-b" : "ci" } });
    const s = setup([
      { match: /build\/builds\/77\?/, respond: () => ({ body: b(77, "inProgress") }) },
      { match: /build\/builds\/78\?/, respond: () => ({ body: looks++ < 1 ? b(78, "inProgress") : b(78, "completed", "failed") }) },
    ]);
    expect(await main(["wait", "--run", "77", "--run", "78", "--json"], s.ctx)).toBe(0);
    expect(JSON.parse(s.lines[0])).toEqual({ done: true, ended: [{ what: "run 78", failed: true, outcome: "run 78 (tests-b) failed on feature/12-export" }], running: ["run 77"] });
    expect(looks).toBe(2);
  });

  it("several runs and none ends before --max: exit 6", async () => {
    const s = setup([{ match: /build\/builds\/7[78]\?/, respond: () => ({ body: build("inProgress") }) }], 20_000);
    expect(await main(["wait", "--run", "77", "--run", "78", "--max", "1m"], s.ctx)).toBe(6);
    expect(s.errs.join("\n")).toContain("still waiting: none of run 77, run 78 ended after 1 min");
  });
});
