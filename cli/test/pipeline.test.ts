import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LOGS_BYTES, searchLog } from "../src/lib/pipeline.js";
import { commands, main } from "../src/router.js";
import { ctxFor, fakeFetch, makeRepo, type Route } from "./helpers.js";

const build = (id: number, status: string, result?: string, extra: object = {}) => ({
  id,
  buildNumber: `20260101.${id}`,
  status,
  result,
  sourceBranch: "refs/pull/5/merge",
  reason: "pullRequest",
  queueTime: "2026-01-01T10:00:00Z",
  definition: { id: 3, name: "test-project-ci" },
  ...extra,
});

const TIMELINE = {
  records: [
    { id: "s1", type: "Stage", name: "Test", order: 1 },
    { id: "j1", parentId: "s1", type: "Job", name: "Unit", order: 1 },
    { id: "t1", parentId: "j1", type: "Task", name: "Checkout", result: "succeeded", order: 1, log: { id: 1 } },
    { id: "t2", parentId: "j1", type: "Task", name: "Run tests", result: "failed", order: 2, log: { id: 2 } },
  ],
};
const LOG2 = "2026-01-01T10:01:00.0000000Z starting\n2026-01-01T10:01:02.0000000Z FAILED test_export\n2026-01-01T10:01:03.0000000Z ##[error]Bash exited with code 1\n";

const B = "/ferron-org/test-project/_apis/";
const routes = (seq: object[][]): { routes: Route[]; polls: () => number } => {
  let n = 0;
  return {
    polls: () => n,
    routes: [
      { match: /pullrequests\/5\?/, respond: () => ({ body: { pullRequestId: 5, status: "active", sourceRefName: "refs/heads/feature/5-x", targetRefName: "refs/heads/main" } }) },
      { match: /build\/builds\?.*branchName=refs%2Fpull%2F5%2Fmerge/, respond: () => ({ body: { value: seq[Math.min(n++, seq.length - 1)] } }) },
      { match: /build\/builds\/12\/timeline/, respond: () => ({ body: TIMELINE }) },
      { match: /build\/builds\/12\/logs\/2/, respond: () => ({ text: LOG2 }) },
      { match: /build\/builds\/12\/logs\/1/, respond: () => ({ text: "checkout ok\n" }) },
      { match: /build\/builds\/12\?/, respond: () => ({ body: build(12, "completed", "failed") }) },
      { match: /build\/definitions\?/, respond: () => ({ body: { value: [{ id: 3, name: "test-project-ci" }] } }) },
    ],
  };
};

function ctxWith(r: Route[]) {
  const { dir } = makeRepo();
  const f = fakeFetch(r);
  const c = ctxFor(dir, f.fn);
  let t = 0;
  c.ctx.now = () => (t += 1000);
  c.ctx.sleep = async () => {};
  return { ...c, f, dir };
}

describe("pipeline follow/status", () => {
  it("prints status changes until done and then the failing step with a log excerpt", async () => {
    const r = routes([[build(12, "notStarted")], [build(12, "inProgress")], [build(12, "completed", "failed")]]);
    const { ctx, lines, errs } = ctxWith(r.routes);
    const code = await main(["pipeline", "follow", "--pr", "5"], ctx, commands);
    const out = lines.join("\n");
    expect(code).toBe(1);
    expect(out).toMatch(/test-project-ci #20260101\.12 \(run 12\): notStarted/);
    expect(out).toMatch(/: inProgress/);
    expect(out).toMatch(/: failed/);
    expect(out).toContain("failed: Test / Run tests");
    expect(out).toContain(">> FAILED test_export");
    expect(out).toContain(">> ##[error]Bash exited with code 1");
    expect(out).not.toContain("2026-01-01T10:01");
    expect(errs.join("\n")).toContain("1 of 1 pipeline run(s) did not succeed");
  });

  it("green run ends with code 0; a run that outlasts the limit is 'still running' (exit 6), not a failure", async () => {
    const ok = ctxWith(routes([[build(13, "completed", "succeeded")]]).routes);
    expect(await main(["pipeline", "follow", "--pr", "5"], ok.ctx, commands)).toBe(0);
    expect(ok.lines.join("\n")).toContain("all 1 pipeline run(s) finished green");
    const slow = ctxWith(routes([[build(14, "inProgress")]]).routes);
    expect(await main(["pipeline", "follow", "--pr", "5", "--timeout", "5s"], slow.ctx, commands)).toBe(6);
    expect(slow.errs.join("\n")).toMatch(/still running after 5s: test-project-ci #20260101\.14 \(run 14\): inProgress; no failure: run the same aihub pipeline follow again/);
    // the second wait on the same run says the same, and is never called "the same answer: change the cause first"
    const again = ctxWith(routes([[build(14, "inProgress")]]).routes);
    expect(await main(["pipeline", "follow", "--pr", "5", "--timeout", "5s"], again.ctx, commands)).toBe(6);
    expect(again.errs.join("\n")).not.toContain("the same answer");
  });

  it("a second red round of one pipeline on the pull request gets one note: the cheapest check first (no stop)", async () => {
    const once = ctxWith(routes([[build(12, "completed", "failed")]]).routes);
    expect(await main(["pipeline", "follow", "--pr", "5"], once.ctx, commands)).toBe(1);
    expect(once.lines.join("\n")).not.toContain("red round");
    const twice = ctxWith(routes([[build(12, "completed", "failed"), build(11, "completed", "failed", { queueTime: "2026-01-01T09:00:00Z" })]]).routes);
    expect(await main(["pipeline", "follow", "--pr", "5"], twice.ctx, commands)).toBe(1);
    expect(twice.lines.join("\n")).toContain("note: red round 2 of test-project-ci on this pull request: prove the cause with the cheapest check (one scenario, an existing test) before the next full run");
  });

  it("status is a one-shot snapshot with the failed step", async () => {
    const { ctx, lines } = ctxWith(routes([[build(12, "completed", "failed")]]).routes);
    expect(await main(["pipeline", "status", "--pr", "5"], ctx, commands)).toBe(0);
    expect(lines.join("\n")).toMatch(/PR !5\n {2}test-project-ci #20260101\.12 \(run 12\): failed\n {4}failed: Test \/ Run tests/);
  });
});

describe("pipeline runs/logs/run", () => {
  it("lists runs", async () => {
    const { ctx, lines } = ctxWith(routes([[build(12, "completed", "failed"), build(11, "completed", "succeeded")]]).routes);
    expect(await main(["pipeline", "runs", "--pr", "5", "--top", "5"], ctx, commands)).toBe(0);
    expect(lines.join("\n")).toMatch(/12 +failed +pull\/5\/merge +2026-01-01 10:00 +pullRequest +test-project-ci/);
    expect(lines.join("\n")).toMatch(/11 +succeeded/);
  });

  it("logs: failing steps first with highlighted errors; search and step filters", async () => {
    const { ctx, lines } = ctxWith(routes([[]]).routes);
    expect(await main(["pipeline", "logs", "--run", "12", "--tail", "2"], ctx, commands)).toBe(0);
    let out = lines.join("\n");
    expect(out).toContain("== Run tests [failed] last 2 lines");
    expect(out).toContain(">> ##[error]Bash exited with code 1");
    expect(out).not.toContain("Checkout");
    lines.length = 0;
    await main(["pipeline", "logs", "--run", "12", "--search", "test_export"], ctx, commands);
    out = lines.join("\n");
    expect(out).toContain("== Run tests [failed] 1 match(es)");
    expect(out).toMatch(/ 2: FAILED test_export/);
    lines.length = 0;
    await main(["pipeline", "logs", "--run", "12", "--step", "checkout"], ctx, commands);
    expect(lines.join("\n")).toContain("checkout ok");
  });

  it("in the folder of a worktree set (no repository itself): a read runs in a repository of the set and says so", async () => {
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { dir } = makeRepo();
    const set = mkdtempSync(join(tmpdir(), "aihub-set-"));
    writeFileSync(join(set, ".aihub-set.json"), JSON.stringify({ story: 12, branch: "feature/12-export", repos: [{ name: "test-repo", source: dir, path: dir }] }));
    const { ctx, lines, errs } = ctxFor(set, fakeFetch(routes([[]]).routes).fn);
    const code = await main(["pipeline", "logs", "--run", "12", "--tail", "2"], ctx, commands);
    expect(errs).toEqual(["note: set folder: ran in test-repo"]);
    expect(code).toBe(0);
    expect(lines.join("\n")).toContain(">> ##[error]Bash exited with code 1");
    expect(errs).toEqual(["note: set folder: ran in test-repo"]);
  });

  it("logs of a run link from another project, outside every repository: the link names organisation and project", async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const home = mkdtempSync(join(tmpdir(), "aihub-no-repo-"));
    const f = fakeFetch(routes([[]]).routes);
    const { ctx, lines, errs } = ctxFor(home, f.fn);
    // no clones on this (synthetic) PC: the real clones of the machine that runs the tests stay out of it
    (await import("../src/lib/machineScan.js")).writeLookIn(ctx.env, [home]);
    const link = "https://dev.azure.com/other-org/other-project/_build/results?buildId=12&view=logs";
    const first = await main(["pipeline", "logs", "--run", link, "--tail", "2"], ctx, commands);
    expect(errs).toEqual([]);
    expect(first).toBe(0);
    expect(lines.join("\n")).toContain(">> ##[error]Bash exited with code 1");
    expect(f.calls.every((c) => c.url.includes("/other-org/other-project/_apis/"))).toBe(true);
    const failed = await main(["pipeline", "logs", "--failed", "--run", link], ctx, commands);
    expect(errs).toEqual([]);
    expect(failed).toBe(0);
    expect(f.calls.every((c) => c.url.includes("/other-org/other-project/_apis/"))).toBe(true);
    // a bare id outside a repository: what to pass instead of "not a git repository"
    expect(await main(["pipeline", "logs", "--run", "12"], ctx, commands)).toBe(1);
    expect(errs.join("\n")).toContain("this folder is no repository: pass the run link (it names the project) or --project <name>");
  });

  it("queues a run with parameters from a file", async () => {
    const r = routes([[]]);
    r.routes.push({ method: "POST", match: /build\/builds\?/, respond: () => ({ body: { id: 99 } }) });
    const { ctx, lines, f, dir } = ctxWith(r.routes);
    const { writeFileSync } = await import("node:fs");
    writeFileSync(`${dir}/p.yaml`, "env: test\nretries: 2\n");
    expect(await main(["pipeline", "run", "--name", "test-project-ci", "--branch", "feature/5-x", "--params-file", `${dir}/p.yaml`], ctx, commands)).toBe(0);
    expect(lines[0]).toBe("queued test-project-ci on feature/5-x: run 99");
    const post = f.calls.find((c) => c.method === "POST")!;
    expect(post.body).toEqual({ definition: { id: 3 }, sourceBranch: "refs/heads/feature/5-x", templateParameters: { env: "test", retries: "2" } });
  });

  it("shows why Azure DevOps refused to queue the run (ValidationResults, live: unknown branch)", async () => {
    const r = routes([[]]);
    r.routes.push({
      method: "POST",
      match: /build\/builds\?/,
      respond: () => ({
        status: 400,
        body: {
          message: "Could not queue the build because there were validation errors or warnings.",
          customProperties: { ValidationResults: [{ result: "error", message: "Unable to resolve the reference 'refs/heads/feature/gone' to a specific version." }] },
        },
      }),
    });
    const { ctx, errs } = ctxWith(r.routes);
    expect(await main(["pipeline", "run", "--name", "test-project-ci", "--branch", "feature/gone"], ctx, commands)).not.toBe(0);
    expect(errs.join("\n")).toContain("Unable to resolve the reference 'refs/heads/feature/gone'");
  });
});

describe("a pipeline whose YAML pushes with --force-with-lease is started: that push is the pipeline's, not the agent's", () => {
  it("aihub pipeline run queues it on a feature branch; the agent's own force-push stays denied", async () => {
    const defs: Route = { match: /build\/definitions\?/, respond: () => ({ body: { value: [{ id: 7, name: "integration-cd" }] } }) };
    const post: Route = { method: "POST", match: /build\/builds\?/, respond: () => ({ body: { id: 701 } }) };
    const { ctx, lines, f, dir } = ctxWith([defs, post]);
    const { writeFileSync } = await import("node:fs");
    writeFileSync(`${dir}/azure-pipelines.yml`, "steps:\n  - script: git push --force-with-lease origin HEAD:integration_test\n    displayName: update the integration branch\n");
    expect(await main(["pipeline", "run", "--name", "integration-cd", "--branch", "feature/integration_test"], ctx, commands)).toBe(0);
    expect(lines[0]).toBe("queued integration-cd on feature/integration_test: run 701");
    expect(f.calls.filter((c) => c.method === "POST")).toHaveLength(1);
    // the text: starting a pipeline is no push; the agent's own force-push is still denied by its permissions
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const agent = readFileSync(join(__dirname, "..", "..", "agents", "opencode2", "aihub.md"), "utf8").replace(/\r\n/g, "\n");
    expect(agent).toContain("Starting a pipeline is no push, even one force-updating a test branch, story or not.");
    expect(readFileSync(join(__dirname, "..", "..", "agents", "opencode2", "aihub-tests.md"), "utf8")).toContain("Starting a pipeline or run is never a push, even one force-updating a test branch.");
    expect(agent).toMatch(/resource: "\*git push \*--force\*"\n\s+effect: deny/);
    expect(readFileSync(join(__dirname, "..", "..", "skills", "pipeline", "SKILL.md"), "utf8")).toContain("Starting a pipeline is no push of yours, whatever its YAML runs, story or not; ACC/PRD stages stay refused.");
  });
});

describe("aihub pipeline run with several --name: side by side, dev and test only", () => {
  const defs: Route = { match: /build\/definitions\?/, respond: (c) => ({ body: { value: [{ id: /tests-b/.test(c.url) ? 4 : 3, name: decodeURIComponent(/name=([^&]+)/.exec(c.url)?.[1] ?? "") }] } }) };
  const post = (): Route => ({ method: "POST", match: /build\/builds\?/, respond: (c) => ({ body: { id: (c.body as { definition: { id: number } }).definition.id === 4 ? 102 : 101 } }) });

  it("queues them on one branch, in the order given, and says how to wait for the first", async () => {
    const { ctx, lines, f } = ctxWith([defs, post()]);
    expect(await main(["pipeline", "run", "--name", "test-project-ci", "--name", "tests-b", "--branch", "feature/5-x"], ctx, commands)).toBe(0);
    expect(lines.join("\n").split("\n")).toEqual(["queued test-project-ci on feature/5-x: run 101", "queued tests-b on feature/5-x: run 102", "follow them: aihub wait --run 101 --run 102 --first"]);
    expect(f.calls.filter((c) => c.method === "POST")).toHaveLength(2);
  });

  it("refuses an ACC or PRD pipeline or branch before anything is queued", async () => {
    const { ctx, errs, f } = ctxWith([defs, post()]);
    expect(await main(["pipeline", "run", "--name", "test-project-ci", "--name", "deploy-acc", "--branch", "feature/5-x"], ctx, commands)).not.toBe(0);
    expect(errs.join("\n")).toContain("'deploy-acc' reads as ACC");
    expect(await main(["pipeline", "run", "--name", "a", "--name", "b", "--branch", "release/prd"], ctx, commands)).not.toBe(0);
    expect(f.calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });
});

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** Run 20: two failed steps with a long log each (400 lines of about 190 bytes, the error on the last line) and a green one. */
const bigLog = (step: number) => `${range(1, 400).map((n) => `2026-01-01T10:02:00.0000000Z line ${n} of step ${step} ${"x".repeat(170)}`).join("\n")}\n2026-01-01T10:03:00.0000000Z ##[error]step ${step} failed: orders table missing\n`;
const bigRoutes = (): Route[] => [
  {
    match: /build\/builds\/20\/timeline/,
    respond: () => ({
      body: {
        records: [
          { id: "a", type: "Task", name: "Step A", result: "failed", order: 1, log: { id: 1 } },
          { id: "b", type: "Task", name: "Step B", result: "failed", order: 2, log: { id: 2 } },
          { id: "c", type: "Task", name: "Step C", result: "succeeded", order: 3, log: { id: 3 } },
        ],
      },
    }),
  },
  { match: /build\/builds\/20\/logs\/\d/, respond: (c) => ({ text: /logs\/3/.test(c.url) ? "all fine\n" : bigLog(Number(/logs\/(\d)/.exec(c.url)![1])) }) },
  { match: /build\/builds\/20\?/, respond: () => ({ body: build(20, "completed", "failed", { sourceBranch: "refs/heads/feature/5-x" }) }) },
  { match: /build\/builds\?/, respond: () => ({ body: { value: [] } }) },
];

describe("pipeline logs: several searches in one call, context around a match", () => {
  it("--search may repeat: one section per text, a text without a match is one line and no error, the run is read once", async () => {
    const { ctx, lines, errs, f } = ctxWith(routes([[]]).routes);
    expect(await main(["pipeline", "logs", "--run", "12", "--search", "test_export", "--search", "no such text", "--search", "OK"], ctx, commands)).toBe(0);
    expect(errs).toEqual([]);
    expect(lines.join("\n").split("\n")).toEqual([
      "'test_export': 1 match(es) in 1 step(s)",
      "== Run tests [failed] 1 match(es)",
      "    2: FAILED test_export",
      "'no such text': no log line contains it",
      "'OK': 1 match(es) in 1 step(s)",
      "== Checkout [succeeded] 1 match(es)",
      "    1: checkout ok",
    ]);
    // three texts, still one timeline and one download per step log
    expect(f.calls.filter((c) => /timeline/.test(c.url))).toHaveLength(1);
    expect(f.calls.filter((c) => /logs\/\d/.test(c.url))).toHaveLength(2);
    // one text without a match: the line it always was, exit 0
    lines.length = 0;
    expect(await main(["pipeline", "logs", "--run", "12", "--search", "no such text"], ctx, commands)).toBe(0);
    expect(lines).toEqual(["run 12: no log line contains 'no such text'"]);
  });

  it("--json carries the same per text", async () => {
    const { ctx, lines } = ctxWith(routes([[]]).routes);
    await main(["pipeline", "logs", "--run", "12", "--search", "test_export", "--search", "no such text", "--context", "1", "--json"], ctx, commands);
    expect(JSON.parse(lines.join(""))).toEqual({
      run: 12,
      searches: [
        {
          pattern: "test_export",
          matches: 1,
          steps: [{ step: "Run tests", result: "failed", matches: 1, lines: [{ n: 1, text: "starting", match: false }, { n: 2, text: "FAILED test_export", match: true }, { n: 3, text: "##[error]Bash exited with code 1", match: false }] }],
        },
        { pattern: "no such text", matches: 0, steps: [] },
      ],
    });
    lines.length = 0;
    await main(["pipeline", "logs", "--run", "12", "--tail", "2", "--json"], ctx, commands);
    expect(JSON.parse(lines.join(""))).toEqual({ run: 12, steps: [{ step: "Run tests", result: "failed", totalLines: 3, lines: ["FAILED test_export", "##[error]Bash exited with code 1"] }] });
  });

  it("--context N: the lines before and after a match; windows that overlap or touch are one block", async () => {
    const log = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
    const at = (pattern: string, context: number, max?: number) => searchLog(log, pattern, context, max);
    // matches on 10, 20, 30, 40; 4 lines around each leave a gap, 5 lines meet
    expect(at("0", 0).lines.map((l) => l.n)).toEqual([10, 20, 30, 40]);
    expect(at("0", 4).lines.map((l) => l.n)).toEqual([...range(6, 14), ...range(16, 24), ...range(26, 34), ...range(36, 40)]);
    expect(at("0", 5).lines.map((l) => l.n)).toEqual(range(5, 40));
    expect(at("0", 5).lines.filter((l) => l.match).map((l) => l.n)).toEqual([10, 20, 30, 40]);
    expect(at("0", 5)).toMatchObject({ matches: 4 });
    // at the start and the end of the log the window stops there; no line twice
    expect(at("line 1", 2, 1).lines.map((l) => l.n)).toEqual([1, 2, 3]);
    // on the terminal: a match is `n: text`, a line around it `n- text`, `--` between two blocks
    const { ctx, lines } = ctxWith(bigRoutes());
    expect(await main(["pipeline", "logs", "--run", "20", "--step", "Step A", "--search", "0 of step 1", "--context", "4", "--tail", "2"], ctx, commands)).toBe(0);
    const out = lines.join("\n").split("\n");
    expect(out[0]).toBe("== Step A [failed] 40 match(es), first 2 shown");
    expect(out.slice(1).map((l) => l.slice(0, 16))).toEqual([...range(6, 14).map((n) => `${String(n).padStart(5)}${n === 10 ? ":" : "-"} line ${n} of `.slice(0, 16)), "   --", ...range(16, 24).map((n) => `${String(n).padStart(5)}${n === 20 ? ":" : "-"} line ${n} of `.slice(0, 16))]);
    lines.length = 0;
    await main(["pipeline", "logs", "--run", "20", "--step", "Step A", "--search", "0 of step 1", "--context", "5", "--tail", "2"], ctx, commands);
    expect(lines.join("\n").split("\n").filter((l) => l.trim() === "--")).toEqual([]);
    expect(lines.join("\n").split("\n")).toHaveLength(1 + 21); // 5..25 in one block
    // the flag an agent guessed: no "Unknown option" any more; not a number is said in one line
    const small = ctxWith(routes([[]]).routes);
    expect(await main(["pipeline", "logs", "--run", "12", "--search", "test_export", "--context", "10"], small.ctx, commands)).toBe(0);
    expect(small.lines.join("\n").split("\n")).toEqual(["== Run tests [failed] 1 match(es)", "    1- starting", "    2: FAILED test_export", "    3- ##[error]Bash exited with code 1"]);
    expect(await main(["pipeline", "logs", "--run", "12", "--search", "x", "--context", "many"], small.ctx, commands)).toBe(1);
    expect(small.errs.join("\n")).toContain("--context must be a number of lines");
  });
});

describe("pipeline logs: the terminal gets about 8 KB, --out <file> gets everything, an explicit --tail is printed as asked", () => {
  const BODY = /^(>> | {3})(line \d+ of step \d x{170}|##\[error\]step \d failed: orders table missing)$/;
  const LEFT = /^\.\.\. (\d+) earlier line\(s\) left out to stay under 8 KB; all of it: add --out <file> \(or --tail N\)$/;

  it("failed steps: every step keeps its last lines (the error), whole lines only, and one line says what was left out", async () => {
    const { ctx, lines } = ctxWith(bigRoutes());
    expect(await main(["pipeline", "logs", "--run", "20"], ctx, commands)).toBe(0);
    const text = lines.join("\n");
    const out = text.split("\n");
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(LOGS_BYTES + 300);
    expect(Buffer.byteLength(text)).toBeGreaterThan(LOGS_BYTES / 2);
    const heads = out.filter((l) => l.startsWith("== "));
    expect(heads.map((h) => h.replace(/\d+ lines$/, "N lines"))).toEqual(["== Step A [failed] last N lines", "== Step B [failed] last N lines"]);
    const shown = heads.map((h) => Number(/last (\d+) lines/.exec(h)![1]));
    expect(shown[0]).toBeGreaterThan(10);
    expect(shown[0]).toBeLessThan(40);
    const body = out.filter((l) => !l.startsWith("== ") && !l.startsWith("... "));
    expect(body).toHaveLength(shown[0] + shown[1]);
    expect(body.filter((l) => !BODY.test(l))).toEqual([]); // never cut in the middle of a line
    expect(body.filter((l) => l.startsWith(">> "))).toEqual([">> ##[error]step 1 failed: orders table missing", ">> ##[error]step 2 failed: orders table missing"]);
    expect(Number(LEFT.exec(out[out.length - 1])?.[1])).toBe(80 - shown[0] - shown[1]);
  });

  it("an explicit --tail N is printed as asked; a short result is not touched", async () => {
    const { ctx, lines } = ctxWith(bigRoutes());
    await main(["pipeline", "logs", "--run", "20", "--tail", "40"], ctx, commands);
    const out = lines.join("\n").split("\n");
    expect(out).toHaveLength(82);
    expect(out.filter((l) => l.startsWith("== "))).toEqual(["== Step A [failed] last 40 lines", "== Step B [failed] last 40 lines"]);
    expect(Buffer.byteLength(lines.join("\n"))).toBeGreaterThan(LOGS_BYTES);
    lines.length = 0;
    await main(["pipeline", "logs", "--run", "20", "--step", "Step C"], ctx, commands);
    expect(lines.join("\n")).toBe("== Step C [succeeded] last 1 lines\n   all fine");
  });

  it("--out <file>: every line of the steps in the file; the terminal gets the steps, the error lines and the path", async () => {
    const { ctx, lines, dir } = ctxWith(bigRoutes());
    const file = join(dir, "run20.txt");
    expect(await main(["pipeline", "logs", "--run", "20", "--out", file], ctx, commands)).toBe(0);
    const said = lines.join("\n").split("\n");
    expect(said.slice(0, 4)).toEqual(["== Step A [failed] 401 lines", "== Step B [failed] 401 lines", "error: step 1 failed: orders table missing", "error: step 2 failed: orders table missing"]);
    expect(said).toHaveLength(5);
    expect(said[4].startsWith(`whole result: ${file} (804 lines, `)).toBe(true);
    const whole = readFileSync(file, "utf8").split("\n");
    expect(whole).toHaveLength(805); // two steps: a line each and 401 log lines, then the last line end
    expect(whole[0]).toBe("== Step A [failed] last 401 lines");
    expect(whole[1]).toMatch(/^ {3}line 1 of step 1 x{170}$/);
    expect(whole[803]).toBe(">> ##[error]step 2 failed: orders table missing");
    // with --tail the file holds what --tail asks for
    await main(["pipeline", "logs", "--run", "20", "--tail", "5", "--out", file], ctx, commands);
    expect(readFileSync(file, "utf8").split("\n")).toHaveLength(13);
  });

  it("--search: the first matches, then one line with how many lines were cut and how to get them; several texts share the budget", async () => {
    const { ctx, lines, dir } = ctxWith(bigRoutes());
    await main(["pipeline", "logs", "--run", "20", "--search", "of step"], ctx, commands);
    let out = lines.join("\n").split("\n");
    expect(out[0]).toBe("== Step A [failed] 400 match(es), first 40 shown");
    expect(out[1]).toMatch(/^ {4}1: line 1 of step 1 x{170}$/);
    expect(out[out.length - 1]).toMatch(/^\.\.\. \d+ more line\(s\) cut; narrow the search \(--step, another text\) or add --out <file> for all of it$/);
    expect(out.slice(1, -1).filter((l) => !l.startsWith("== ") && !/^ +\d+: line \d+ of step \d x{170}$/.test(l))).toEqual([]);
    expect(Buffer.byteLength(lines.join("\n"))).toBeLessThanOrEqual(LOGS_BYTES + 200);
    lines.length = 0;
    await main(["pipeline", "logs", "--run", "20", "--search", "of step 1", "--search", "of step 2", "--search", "nowhere"], ctx, commands);
    out = lines.join("\n").split("\n");
    expect(out.filter((l) => l.startsWith("'"))).toEqual(["'of step 1': 400 match(es) in 1 step(s)", "'of step 2': 400 match(es) in 1 step(s)", "'nowhere': no log line contains it"]);
    expect(out.filter((l) => l.startsWith("... "))).toHaveLength(2);
    expect(Buffer.byteLength(lines.join("\n"))).toBeLessThanOrEqual(LOGS_BYTES + 400);
    // --out: every match in the file, per text one line on the terminal
    lines.length = 0;
    const file = join(dir, "search.txt");
    await main(["pipeline", "logs", "--run", "20", "--search", "of step 1", "--search", "nowhere", "--out", file], ctx, commands);
    expect(lines.join("\n").split("\n").slice(0, 2)).toEqual(["'of step 1': 400 match(es) in 1 step(s)", "'nowhere': no log line contains it"]);
    expect(lines.join("\n")).toContain(`whole result: ${file} (403 lines, `);
    expect(readFileSync(file, "utf8").split("\n")[401]).toMatch(/^ {2}400: line 400 of step 1 x{170}$/);
  });

  it("logs --failed: the facts and the error first, then the step logs in what is left of the budget", async () => {
    const { ctx, lines, dir } = ctxWith(bigRoutes());
    expect(await main(["pipeline", "logs", "--failed", "--run", "20"], ctx, commands)).toBe(0);
    const out = lines.join("\n").split("\n");
    expect(out[0]).toBe("run 20 failed on feature/5-x; protected: no; red runs in a row: 1");
    expect(out[1]).toBe("error (quote it as is): step 1 failed: orders table missing | step 2 failed: orders table missing");
    expect(out).toContain(">> ##[error]step 2 failed: orders table missing");
    expect(out[out.length - 1]).toMatch(LEFT);
    expect(Buffer.byteLength(lines.join("\n"))).toBeLessThanOrEqual(LOGS_BYTES + 300);
    lines.length = 0;
    const file = join(dir, "failed.txt");
    await main(["pipeline", "logs", "--failed", "--run", "20", "--out", file], ctx, commands);
    expect(lines.join("\n")).toMatch(/^run 20 failed on feature\/5-x[\s\S]*\nwhole result: .*failed\.txt \(\d+ lines, \d+ KB\)$/);
    expect(lines.join("\n")).not.toContain("line 400 of step 1");
    expect(readFileSync(file, "utf8")).toContain("   line 1 of step 2 ");
  });
});

void B;
