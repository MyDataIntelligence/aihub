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

  it("a run link of another project, outside every repository: the link names organisation and project", async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const home = mkdtempSync(join(tmpdir(), "aihub-no-repo-"));
    const f = fakeFetch([{ match: /build\/builds\/77\?/, respond: () => ({ body: build("completed", "succeeded") }) }]);
    const c = ctxFor(home, f.fn);
    c.ctx.sleep = async () => {};
    expect(await main(["wait", "--run", "https://dev.azure.com/other-org/other-project/_build/results?buildId=77"], c.ctx)).toBe(0);
    expect(c.lines).toEqual(["run 77 (ci) succeeded on feature/12-export"]);
    expect(f.calls.every((x) => x.url.includes("/other-org/other-project/_apis/"))).toBe(true);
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

  it("usage, --first or --all, and --until only for a PR, a branch or a story", async () => {
    const s = setup([]);
    expect(await main(["wait"], s.ctx)).toBe(1);
    expect(s.errs.join("\n")).toMatch(/usage: aihub wait/);
    expect(await main(["wait", "--run", "1", "--run", "2", "--first", "--all"], s.ctx)).toBe(1);
    expect(s.errs.join("\n")).toContain("--first or --all, not both");
    expect(await main(["wait", "--run", "1", "--until", "vote"], s.ctx)).toBe(1);
    expect(s.errs.join("\n")).toContain("--until is for --pr and --branch");
  });
});

const run = (id: number, status: string, result?: string) => ({ ...build(status, result), id, definition: { name: `ci-${id}` } });

/** A run that is in progress for `polls` reads, then completed with `result`. */
const runRoute = (id: number, polls: number, result: string): Route => {
  let n = 0;
  return { match: new RegExp(`build/builds/${id}\\?`), respond: () => ({ body: n++ < polls ? run(id, "inProgress") : run(id, "completed", result) }) };
};

describe("aihub wait with several things: side by side, one line per outcome", () => {
  it("--all (the default): every outcome as it comes, then exit 0", async () => {
    const s = setup([runRoute(77, 0, "succeeded"), runRoute(78, 2, "failed")]);
    expect(await main(["wait", "--run", "77", "--run", "78"], s.ctx)).toBe(0);
    expect(s.lines).toEqual(["run 77 (ci-77) succeeded on feature/12-export", "run 78 (ci-78) failed on feature/12-export"]);
  });

  it("--first: the first outcome only; the other is not waited for", async () => {
    let polls78 = 0;
    const s = setup([
      runRoute(77, 1, "succeeded"),
      { match: /build\/builds\/78\?/, respond: () => (polls78++, { body: run(78, "inProgress") }) },
    ]);
    expect(await main(["wait", "--run", "77", "--run", "78", "--first", "--json"], s.ctx)).toBe(0);
    expect(s.lines.map((l) => JSON.parse(l))).toEqual([{ done: true, what: "run 77", failed: false, outcome: "run 77 (ci-77) succeeded on feature/12-export" }]);
    expect(polls78).toBeLessThanOrEqual(3);
  });

  it("--all with one still running at --max: the answered line, then exit 6 naming what is still open", async () => {
    const s = setup([runRoute(77, 0, "succeeded"), { match: /build\/builds\/78\?/, respond: () => ({ body: run(78, "inProgress") }) }], 20_000);
    expect(await main(["wait", "--run", "77", "--run", "78", "--max", "1m"], s.ctx)).toBe(6);
    expect(s.lines).toEqual(["run 77 (ci-77) succeeded on feature/12-export"]);
    expect(s.errs.join("\n")).toContain("still waiting on run 78 after 1 min; run the same aihub wait again");
  });

  it("--id <story>: its open pull requests (also in another repository) and the open jobs on its board", async () => {
    const pr = (id: number, status: string, repo: string) => ({ pullRequestId: id, status, sourceRefName: "refs/heads/f", targetRefName: "refs/heads/main", reviewers: [], repository: { name: repo } });
    const asked: string[] = [];
    const s = setup([
      { match: /wit\/workitems\/123\?/, respond: () => ({ body: { relations: [5, 6, 7].map((n) => ({ rel: "ArtifactLink", url: `vstfs:///Git/PullRequestId/p1%2Fr1%2F${n}` })) } }) },
      { match: /git\/pullrequests\/5\?/, respond: () => ({ body: pr(5, "active", "test-repo") }) },
      { match: /git\/pullrequests\/6\?/, respond: () => ({ body: pr(6, "active", "other-repo") }) },
      { match: /git\/pullrequests\/7\?/, respond: () => ({ body: pr(7, "completed", "test-repo") }) },
      { match: /pullrequests\/\d+\/threads/, respond: () => ({ body: { value: [] } }) },
      { match: /repositories\/([^/?]+)\/pullrequests\/(\d+)\?/, respond: (c) => (asked.push(c.url), { body: pr(Number(/pullrequests\/(\d+)/.exec(c.url)![1]), "active", "x") }) },
      { match: /build\/builds\?/, respond: () => ({ body: { value: [] } }) },
      { match: /policy\/evaluations/, respond: () => ({ body: { value: [] } }) },
      { match: /git\/repositories\/[^/?]+\?/, respond: () => ({ body: { id: "r1", project: { id: "p1" } } }) },
    ]);
    const { addJob, boardFor, setState } = await import("../src/lib/jobs.js");
    const b = boardFor(s.ctx, { id: "123" });
    addJob(b, { task: "build repo-a", start: true }, Date.now(), { cores: 8, freeBytes: 16 * 1024 ** 3 });
    // the job ends while the wait is running
    let sleeps = 0;
    s.ctx.sleep = async () => {
      if (++sleeps === 2) setState(b, "T1", "done", { last: "pushed" }, Date.now(), { cores: 8, freeBytes: 16 * 1024 ** 3 });
    };
    const code = await main(["wait", "--id", "123"], s.ctx);
    expect(s.errs.join("\n")).toBe("");
    expect(code).toBe(0);
    const card = s.lines.pop()!;
    expect([...s.lines].sort()).toEqual(["PR !5: no checks or build policies, ready for review", "PR !6 (other-repo): no checks or build policies, ready for review", "job T1 (build repo-a) done: pushed"]);
    // the board's status card follows, so the user sees the whole board without asking
    expect(card).toMatch(/^Board story 123: 1\/1 done/);
    expect(card).toContain("✓ T1 build repo-a — pushed");
    // the completed PR 7 is not followed; PR 6 is read in its own repository
    expect(s.lines.join("\n")).not.toContain("!7");
  });

  it("--id: a linked pull request this account cannot read (another project) is a warning; the wait goes on for the rest", async () => {
    const pr = (id: number, repo: string) => ({ pullRequestId: id, status: "active", sourceRefName: "refs/heads/f", targetRefName: "refs/heads/main", reviewers: [], repository: { name: repo } });
    const s = setup([
      { match: /wit\/workitems\/125\?/, respond: () => ({ body: { relations: [5, 8, 9].map((n) => ({ rel: "ArtifactLink", url: `vstfs:///Git/PullRequestId/p1%2Fr1%2F${n}` })) } }) },
      { match: /git\/pullrequests\/5\?/, respond: () => ({ body: pr(5, "test-repo") }) },
      { match: /git\/pullrequests\/8\?/, respond: () => ({ status: 404, body: { message: "not found" } }) },
      { match: /git\/pullrequests\/9\?/, respond: () => ({ body: pr(9, "other-repo") }) },
      { match: /repositories\/other-repo\//, respond: () => ({ status: 404, body: { message: "not found" } }) },
      { match: /pullrequests\/\d+\/threads/, respond: () => ({ body: { value: [] } }) },
      { match: /repositories\/[^/?]+\/pullrequests\/5\?/, respond: () => ({ body: pr(5, "test-repo") }) },
      { match: /build\/builds\?/, respond: () => ({ body: { value: [] } }) },
      { match: /policy\/evaluations/, respond: () => ({ body: { value: [] } }) },
      { match: /git\/repositories\/[^/?]+\?/, respond: () => ({ body: { id: "r1", project: { id: "p1" } } }) },
    ]);
    expect(await main(["wait", "--id", "125"], s.ctx)).toBe(0);
    expect(s.lines).toEqual(["PR !5: no checks or build policies, ready for review"]);
    expect(s.errs).toEqual([
      "warning: PR !8 linked to story 125 cannot be read (another project or no access): skipped",
      "warning: PR !9 (other-repo) cannot be read (another project or no access): skipped",
    ]);
  });

  it("--id with nothing open: one line, exit 0", async () => {
    const s = setup([{ match: /wit\/workitems\/124\?/, respond: () => ({ body: { relations: [] } }) }]);
    expect(await main(["wait", "--id", "124"], s.ctx)).toBe(0);
    expect(s.lines).toEqual(["story 124: no open pull request or job to wait for"]);
  });
});

describe("aihub wait --board: the jobs of a board without a story", () => {
  it("waits for the open jobs of a named board, outside a repository too", async () => {
    const { tmp, ctxFor: cf, fakeFetch: ff } = await import("./helpers.js");
    const { boardFor, addJob, setState } = await import("../src/lib/jobs.js");
    const c = cf(tmp(), ff([]).fn);
    c.ctx.env = { ...c.ctx.env, AIHUB_CONFIG_HOME: tmp("aihub-cfg-") };
    let t = 0;
    c.ctx.now = () => (t += 1000);
    const b = boardFor(c.ctx, { board: "quick-fix" });
    const big = { cores: 64, freeBytes: 64 * 1024 ** 3 };
    addJob(b, { task: "fix the test", agent: "aihub-repo" }, Date.now(), big);
    setState(b, "T1", "running", {}, Date.now(), big);
    c.ctx.sleep = async () => void setState(b, "T1", "done", { last: "test green" }, Date.now(), big);
    expect(await main(["wait", "--board", "quick-fix"], c.ctx)).toBe(0);
    expect(c.lines.join("\n")).toContain("job T1 (fix the test) done: test green");
  });
});

describe("aihub wait on a board: a job that hangs is reported, not waited for forever", () => {
  it("a running job without an update for its stale time comes back as stale (failed) with the way out", async () => {
    const { tmp, ctxFor: cf, fakeFetch: ff } = await import("./helpers.js");
    const { boardFor, addJob, setState } = await import("../src/lib/jobs.js");
    const c = cf(tmp(), ff([]).fn);
    c.ctx.env = { ...c.ctx.env, AIHUB_CONFIG_HOME: tmp("aihub-cfg-") };
    const big = { cores: 64, freeBytes: 64 * 1024 ** 3 };
    const b = boardFor(c.ctx, { board: "story-x" });
    addJob(b, { task: "repo c", agent: "aihub-repo" }, Date.now(), big);
    setState(b, "T1", "running", {}, Date.now(), big);
    c.ctx.now = () => Date.now() + 20 * 60_000;
    c.ctx.sleep = async () => {};
    expect(await main(["wait", "--board", "story-x"], c.ctx)).toBe(0);
    expect(c.lines.join("\n")).toMatch(/job T1 \(repo c\) stale: no update for 20 min; start it again with aihub-retry/);
  });
});

describe("aihub wait on a board: a job that waits with a question comes back to the orchestrator", () => {
  it("the question and its choices, with the way out", async () => {
    const { tmp, ctxFor: cf, fakeFetch: ff } = await import("./helpers.js");
    const { boardFor, addJob, setState } = await import("../src/lib/jobs.js");
    const c = cf(tmp(), ff([]).fn);
    c.ctx.env = { ...c.ctx.env, AIHUB_CONFIG_HOME: tmp("aihub-cfg-") };
    const big = { cores: 64, freeBytes: 64 * 1024 ** 3 };
    const b = boardFor(c.ctx, { board: "g3" });
    addJob(b, { task: "repo b", agent: "aihub-repo" }, Date.now(), big);
    setState(b, "T1", "running", {}, Date.now(), big);
    setState(b, "T1", "waiting", { question: { text: "Which module names?", choices: [{ label: "send the spec" }, { label: "use the conventions" }], kind: "question" } }, Date.now(), big);
    c.ctx.sleep = async () => {};
    expect(await main(["wait", "--board", "g3"], c.ctx)).toBe(0);
    expect(c.lines.join("\n")).toContain("job T1 (repo b) waits: Which module names?");
  });
});
