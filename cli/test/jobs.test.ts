import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSync } from "esbuild";
import { describe, expect, it } from "vitest";
import { addJob, boardText, cardText, heartbeat, MIN_FREE_BYTES, readJob, resetHeartbeat, setState, STALE_FABRIC_MS, STALE_MS, STALE_READ_MS, staleMsFor, view, whyNot, type Board, type Machine } from "../src/lib/jobs.js";
import { main } from "../src/router.js";
import { ctxFor, fakeFetch, makeRepo } from "./helpers.js";

const NOW = Date.parse("2026-11-29T10:00:00Z");
const BIG: Machine = { cores: 8, freeBytes: 16 * 1024 ** 3 };
const board = (): Board => ({ dir: mkdtempSync(join(tmpdir(), "aihub-jobs-")), label: "test" });

describe("jobs board: add, start, update, done", () => {
  it("numbers jobs T1, T2 and keeps owner, state, last line and what is still to do", () => {
    const b = board();
    const a = addJob(b, { task: "repo-a: build and test", agent: "aihub-repo", key: "repo:repo-a", todo: "push" }, NOW, BIG);
    const p = addJob(b, { task: "PR text repo-a", agent: "aihub-pr-text" }, NOW, BIG);
    expect([a.job.id, p.job.id]).toEqual(["T1", "T2"]);
    expect(setState(b, "T1", "running", {}, NOW + 1000, BIG).started).toBe(true);
    setState(b, "T1", undefined, { last: "3 of 5 tests green" }, NOW + 2000, BIG);
    setState(b, "T2", "done", { last: "pr.md written", link: "C:/Users/test-user/pr.md" }, NOW + 3000, BIG);
    const j = readJob(b, "T1")!;
    expect(j).toMatchObject({ state: "running", last: "3 of 5 tests green", todo: "push", attempts: 1 });
    const text = boardText(view(b, NOW + 4000));
    expect(text.split("\n")[0]).toBe("board test: 1 of 2 done, 1 running (3s, at most 1 at once)");
    expect(text).toMatch(/running\s+T1\s+aihub-repo\s+repo-a: build and test\s+3 of 5 tests green/);
    expect(text).toContain("still to do: T1 push");
  });

  it("a key is held by one running job: the second stays queued with the reason, and starts once the first is done", () => {
    const b = board();
    addJob(b, { task: "build repo-a", key: "repo:repo-a", start: true }, NOW, BIG);
    const second = addJob(b, { task: "review repo-a", key: "repo:repo-a", start: true }, NOW, BIG);
    expect(second).toMatchObject({ started: false, held: "repo:repo-a is busy with T1" });
    expect(readJob(b, "T2")).toMatchObject({ state: "queued", reason: "repo:repo-a is busy with T1" });
    // another repository goes at the same time
    expect(addJob(b, { task: "build repo-b", key: "repo:repo-b", start: true }, NOW, BIG).started).toBe(true);
    setState(b, "T1", "done", { last: "pushed" }, NOW + 1, BIG);
    expect(setState(b, "T2", "running", {}, NOW + 2, BIG).started).toBe(true);
  });

  it("after: a job waits for its predecessors", () => {
    const b = board();
    addJob(b, { task: "build", start: true }, NOW, BIG);
    expect(addJob(b, { task: "pr create", after: ["T1"], start: true }, NOW, BIG).held).toBe("after T1");
    setState(b, "T1", "done", {}, NOW + 1, BIG);
    expect(setState(b, "T2", "running", {}, NOW + 2, BIG).started).toBe(true);
  });

  it("the brakes are in the CLI: low memory, busy cores (light jobs count half), and a 429 halves the room for 10 minutes", () => {
    const b = board();
    expect(addJob(b, { task: "x", start: true }, NOW, { cores: 8, freeBytes: MIN_FREE_BYTES - 1 }).held).toMatch(/^low memory: 1\.\d GB free$/);
    const two: Machine = { cores: 2, freeBytes: BIG.freeBytes };
    const c = board();
    addJob(c, { task: "a", start: true }, NOW, two);
    addJob(c, { task: "b", start: true }, NOW, two);
    expect(addJob(c, { task: "c", start: true }, NOW, two).held).toBe("2 of 2 cores busy");
    const d = board();
    addJob(d, { task: "read 1", agent: "aihub-researcher", start: true }, NOW, two);
    addJob(d, { task: "read 2", agent: "aihub-researcher", start: true }, NOW, two);
    expect(addJob(d, { task: "build", start: true }, NOW, two).started).toBe(true);
    const e = board();
    addJob(e, { task: "a", start: true }, NOW, BIG);
    setState(e, "T1", "failed", { reason: "model returned 429 Too Many Requests" }, NOW, BIG);
    for (let i = 0; i < 4; i++) expect(addJob(e, { task: `j${i}`, start: true }, NOW + 1, BIG).started).toBe(true);
    expect(addJob(e, { task: "fifth", start: true }, NOW + 1, BIG).held).toMatch(/^model limit \(429\) until 10:10: 4 of 4 slots busy$/);
    expect(addJob(e, { task: "later", start: true }, NOW + 11 * 60_000, BIG).started).toBe(true);
  });

  it("a running job without an update for 15 minutes is stale and no longer holds its key; a failed job runs again (attempt 2)", () => {
    const b = board();
    addJob(b, { task: "build", key: "repo:a", start: true }, NOW, BIG);
    expect(boardText(view(b, NOW + STALE_MS + 1))).toMatch(/^stale\s+T1/m);
    expect(whyNot(readJob(b, "T1")!, [], BIG, undefined, NOW)).toBeUndefined();
    expect(addJob(b, { task: "other", key: "repo:a", start: true }, NOW + STALE_MS + 1, BIG).started).toBe(true);
    setState(b, "T1", "failed", { last: "tests red" }, NOW, BIG);
    setState(b, "T2", "done", {}, NOW + STALE_MS + 2, BIG);
    expect(setState(b, "T1", "running", {}, NOW + STALE_MS + 2, { cores: 16, freeBytes: BIG.freeBytes }).job.attempts).toBe(2);
  });

  it("the board text: one totals line, at most 12 rows, the user's jobs first", () => {
    const b = board();
    for (let i = 0; i < 15; i++) addJob(b, { task: `job ${i}` }, NOW, BIG);
    for (let i = 1; i <= 13; i++) setState(b, `T${i}`, "done", { last: `ok ${i}` }, NOW + i, BIG);
    setState(b, "T15", "waiting", { reason: "az login needed" }, NOW + 20, BIG);
    const lines = boardText(view(b, NOW + 30)).split("\n");
    expect(lines[0]).toBe("board test: 13 of 15 done, 1 waiting, 1 queued");
    expect(lines[1]).toMatch(/^waiting\s+T15\s+-\s+job 14\s+az login needed  <- you$/);
    expect(lines).toHaveLength(1 + 12 + 1);
    expect(lines.at(-1)).toBe("(+3 more done)");
  });
});

describe("jobs board: titles", () => {
  it("a longer title is cut to 40 characters at a word, not refused; it differs from the other open jobs; a done job's title may come back", () => {
    const b = board();
    expect(addJob(b, { task: "Implement ordermodule, pytest-tests, run tests, commit and push" }, NOW, BIG).job.task).toBe("Implement ordermodule, pytest-tests…");
    setState(b, "T1", "done", {}, NOW, BIG);
    addJob(b, { task: "test-project: orders module" }, NOW, BIG);
    expect(() => addJob(b, { task: "Test-Project:  orders module" }, NOW, BIG)).toThrow(/already the title of T2; start each title with what is different/);
    expect(addJob(b, { task: "test-consumer: orders module" }, NOW, BIG).job.id).toBe("T3");
    setState(b, "T2", "done", {}, NOW, BIG);
    expect(addJob(b, { task: "test-project: orders module" }, NOW, BIG).job.id).toBe("T4");
  });
});

describe("jobs board: who starts a job", () => {
  it("a subagent's job is not started by add --start: the subagent starts it itself; the orchestrator's own job is", () => {
    const b = board();
    const c = addJob(b, { task: "test-project: orders", agent: "aihub-repo", start: true }, NOW, BIG);
    expect(c).toMatchObject({ started: false, held: "added, not started: aihub-repo starts it itself with aihub jobs start; start the subagent now" });
    expect(readJob(b, "T1")!.state).toBe("queued");
    expect(addJob(b, { task: "plan", agent: "aihub", start: true }, NOW, BIG).started).toBe(true);
    expect(addJob(b, { task: "plan 2", start: true }, NOW, BIG).started).toBe(true);
  });

  it("the board says what to do with a stale job", () => {
    const b = board();
    addJob(b, { task: "test-project: orders" }, NOW, BIG);
    setState(b, "T1", "running", {}, NOW, BIG);
    expect(boardText(view(b, NOW + STALE_MS + 1))).toContain("stale T1 (15 min): no update for that long; start each again (aihub-retry) or aihub jobs done --job <job> --failed");
  });
});

describe("jobs board: the measurement", () => {
  it("seconds per job, first start to last end, and how many ran at once (list --json and the totals line)", () => {
    const b = board();
    addJob(b, { task: "test-project: orders" }, NOW, BIG);
    addJob(b, { task: "test-consumer: orders" }, NOW, BIG);
    addJob(b, { task: "pr text" }, NOW, BIG);
    setState(b, "T1", "running", {}, NOW, BIG);
    setState(b, "T2", "running", {}, NOW + 2_000, BIG);
    setState(b, "T1", "done", {}, NOW + 96_000, BIG);
    setState(b, "T2", "done", {}, NOW + 115_000, BIG);
    setState(b, "T3", "running", {}, NOW + 120_000, BIG);
    const v = view(b, NOW + 130_000);
    expect(v.jobs.map((j) => j.seconds)).toEqual([96, 113, 10]);
    expect(v.timing).toEqual({ wallSeconds: 130, mostAtOnce: 2, busySeconds: 219 });
    expect(boardText(v).split("\n")[0]).toBe("board test: 2 of 3 done, 1 running (130s, at most 2 at once)");
  });
});

describe("jobs board: writers at the same time", () => {
  it("8 processes that each add 5 jobs at once get 40 different ids, and every job is on the board", async () => {
    const b = board();
    const dir = mkdtempSync(join(tmpdir(), "aihub-jobs-bundle-"));
    const lib = join(dir, "jobs.cjs");
    buildSync({ entryPoints: [join(__dirname, "..", "src", "lib", "jobs.ts")], bundle: true, platform: "node", format: "cjs", outfile: lib, logLevel: "silent" });
    const script = join(dir, "add.cjs");
    writeFileSync(script, `const j = require(${JSON.stringify(lib)}); const b = { dir: process.argv[2], label: "t" }; for (let i = 0; i < 5; i++) j.addJob(b, { task: "w" + process.argv[3] + "-" + i }, Date.now(), { cores: 64, freeBytes: 1e12 });`);
    await Promise.all(
      Array.from({ length: 8 }, (_, n) => new Promise<void>((done, fail) => {
        const c = spawn(process.execPath, [script, b.dir, String(n)], { stdio: "ignore" });
        c.on("error", fail);
        c.on("close", (code) => (code === 0 ? done() : fail(new Error(`writer ${n} exited ${code}`))));
      })),
    );
    const ids = view(b, Date.now()).jobs.map((j) => j.id);
    expect(new Set(ids).size).toBe(40);
    expect(readdirSync(b.dir).filter((f) => f.endsWith(".json"))).toHaveLength(40);
  }, 60_000);
});

describe("aihub jobs", () => {
  it("reads --id T1 --job <story> (swapped) as --id <story> --job T1, and explains --id T1 without a story", async () => {
    const { ctx, lines, errs } = ctxFor(mkdtempSync(join(tmpdir(), "aihub-jobs-cwd-")), fakeFetch([]).fn);
    expect(await main(["jobs", "add", "--id", "880012", "--task", "story A: build"], ctx)).toBe(0);
    expect(await main(["jobs", "start", "--id", "T1", "--job", "880012"], ctx)).toBe(0);
    expect(lines.at(-1)).toBe("T1 running: story A: build");
    expect(errs.at(-1)).toBe("note: --id and --job were swapped; read as --id 880012 --job T1");
    expect(await main(["jobs", "start", "--id", "T1"], ctx)).toBe(1);
    expect(errs.at(-1)).toContain("aihub jobs start --id <story> --job T1");
  });

  it("a subagent's job after another one is not started with it: the orchestrator hears to start it when that one is done", async () => {
    const { ctx, lines } = ctxFor(mkdtempSync(join(tmpdir(), "aihub-jobs-cwd-")), fakeFetch([]).fn);
    const go = (a: string[]) => main(["jobs", ...a], ctx);
    expect(await go(["add", "--board", "dep", "--task", "repo-a: build", "--agent", "aihub-repo", "--start"])).toBe(0);
    expect(await go(["add", "--board", "dep", "--task", "repo-a: PR", "--agent", "aihub-pr-text", "--after", "T1", "--start"])).toBe(0);
    expect(lines.at(-1)).toBe("T2 added, not started: it comes after T1; start its subagent only when that one is done, not now");
    expect(await go(["add", "--board", "dep", "--task", "repo-a: review", "--agent", "aihub-review", "--after", "T1"])).toBe(0);
    expect(lines.at(-1)).toBe("T3 comes after T1: start its subagent only when that one is done, not now");
    expect(await go(["start", "--job", "T1", "--board", "dep"])).toBe(0);
    expect(await go(["done", "--job", "T1", "--board", "dep", "--result", "built"])).toBe(0);
    expect(await go(["add", "--board", "dep", "--task", "repo-a: docs", "--agent", "aihub-repo", "--after", "T1", "--start"])).toBe(0);
    expect(lines.at(-1)).toBe("T4 added, not started: aihub-repo starts it itself with aihub jobs start; start the subagent now");
  });

  it("add, start, update, done and list through the command line, on a named board, with AIHUB_JOB", async () => {
    const { ctx, lines, errs } = ctxFor(mkdtempSync(join(tmpdir(), "aihub-jobs-cwd-")), fakeFetch([]).fn);
    ctx.now = () => NOW;
    const go = (a: string[]) => main(["jobs", ...a], ctx);
    expect(await go(["add", "--board", "demo", "--task", "repo-a: build", "--agent", "aihub-repo", "--key", "repo:repo-a", "--start"])).toBe(0);
    expect(lines.at(-1)).toBe("T1 added, not started: aihub-repo starts it itself with aihub jobs start; start the subagent now");
    // the subagent's shell in opencode has OPENCODE_SESSION_ID: its own start links the job to its session (the bar, jobs answer)
    ctx.env = { ...ctx.env, OPENCODE_SESSION_ID: "ses_child_1" };
    expect(await go(["start", "--job", "T1", "--board", "demo"])).toBe(0);
    ctx.env = { ...ctx.env, OPENCODE_SESSION_ID: "" };
    expect(lines.at(-1)).toBe("T1 running: repo-a: build");
    ctx.env = { ...ctx.env, AIHUB_BOARD: "demo", AIHUB_JOB: "T1" };
    expect(await go(["add", "--task", "repo-a: review", "--key", "repo:repo-a", "--start"])).toBe(0);
    expect(lines.at(-1)).toBe("T2 stays queued: repo:repo-a is busy with T1; start it again when that changes");
    expect(await go(["update", "--last", "tests green"])).toBe(0);
    expect(await go(["done", "--result", "pushed 2 commits"])).toBe(0);
    // T2's own subagent starts it (a subagent runs with the AIHUB_JOB of its own job)
    ctx.env = { ...ctx.env, AIHUB_JOB: "T2" };
    expect(await go(["start", "--job", "T2", "--session", "ses_child_2"])).toBe(0);
    expect(lines.at(-1)).toBe("T2 running: repo-a: review");
    ctx.env = { ...ctx.env, AIHUB_JOB: "T1" };
    expect(await go(["list"])).toBe(0);
    expect(lines.at(-1)).toMatch(/^board demo: 1 of 2 done, 1 running \(\d+s, at most \d at once\)\nrunning\s+T2/);
    expect(await go(["list", "--json"])).toBe(0);
    const json = JSON.parse(lines.at(-1)!);
    expect(json.jobs.map((j: { id: string; state: string }) => `${j.id}:${j.state}`)).toEqual(["T1:done", "T2:running"]);
    expect(json.jobs[1].session).toBe("ses_child_2");
    expect(json.jobs[0].session).toBe("ses_child_1");
    expect(json.counts).toEqual({ done: 1, running: 1 });
    expect(await go(["update", "--state", "done"])).toBe(1);
    expect(errs.at(-1)).toContain("aihub jobs done --job T1");
    // clearing the board is the orchestrator's: without AIHUB_JOB
    ctx.env = { ...ctx.env, AIHUB_JOB: "" };
    expect(await go(["clear"])).toBe(0);
    expect(lines.at(-1)).toBe("removed 1 done job(s) from the board demo");
  });

  it("a subagent in another folder finds the story's board without --id; no board at all says so without asking the user", async () => {
    const { ctx, lines, errs } = ctxFor(mkdtempSync(join(tmpdir(), "aihub-jobs-cwd-")), fakeFetch([]).fn);
    expect(await main(["jobs", "list"], ctx)).toBe(1);
    expect(errs.at(-1)).toContain("never asks the user for a board or job id");
    // the orchestrator in a repository adds the job; the subagent runs in a folder outside it (no git, no AIHUB_BOARD)
    ctx.cwd = makeRepo().dir;
    expect(await main(["jobs", "add", "--id", "880011", "--task", "story A: build", "--agent", "aihub-repo"], ctx)).toBe(0);
    ctx.cwd = mkdtempSync(join(tmpdir(), "aihub-jobs-other-"));
    expect(await main(["jobs", "start", "--job", "T1"], ctx)).toBe(0);
    expect(lines.at(-1)).toBe("T1 running: story A: build");
    expect(await main(["jobs", "list", "--id", "880011"], ctx)).toBe(0);
    expect(lines.at(-1)).toMatch(/^board story 880011: .*1 running/);
  });
});

describe("stale per kind of job, and the heartbeat of long waits", () => {
  it("a reading job is stale after 5 min, a Fabric job after 30, the rest after 15", () => {
    expect(staleMsFor({ agent: "aihub-researcher" })).toBe(STALE_READ_MS);
    expect(staleMsFor({ agent: "aihub-tests", key: "fabric:aihub-test-dev bench" })).toBe(STALE_FABRIC_MS);
    expect(staleMsFor({ agent: "aihub-repo", key: "repo:a" })).toBe(STALE_MS);
    const b = board();
    addJob(b, { task: "read the logs", agent: "aihub-researcher" }, NOW, BIG);
    addJob(b, { task: "Fabric tests DEV", agent: "aihub-tests", key: "fabric:DEV" }, NOW, BIG);
    setState(b, "T1", "running", {}, NOW, BIG);
    setState(b, "T2", "running", {}, NOW, BIG);
    const at20 = view(b, NOW + 20 * 60_000);
    expect(at20.jobs.map((j) => j.shown)).toEqual(["stale", "running"]);
    expect(boardText(at20)).toContain("stale T1 (5 min)");
    expect(view(b, NOW + 31 * 60_000).jobs.map((j) => j.shown)).toEqual(["stale", "stale"]);
    expect(view(b, NOW).jobs.map((j) => j.staleAfterMs)).toEqual([STALE_READ_MS, STALE_FABRIC_MS]);
    // the bar reads the job files itself (no process at rest): the limit is in the file
    expect([readJob(b, "T1")!.staleAfterMs, readJob(b, "T2")!.staleAfterMs]).toEqual([STALE_READ_MS, STALE_FABRIC_MS]);
  });
  it("heartbeat: keeps the job of AIHUB_JOB on AIHUB_BOARD fresh, at most once a minute, silent without them", () => {
    const home = mkdtempSync(join(tmpdir(), "aihub-hb-"));
    const ctx = { env: { AIHUB_CONFIG_HOME: home, AIHUB_BOARD: "hb", AIHUB_JOB: "T1" }, cwd: home } as any;
    const b: Board = { dir: join(home, "jobs", "hb"), label: "hb" };
    addJob(b, { task: "Fabric tests", agent: "aihub-tests", key: "fabric:DEV", start: true }, NOW, BIG);
    resetHeartbeat();
    heartbeat(ctx, "fabric run: 1 of 3 done", NOW + 10 * 60_000);
    expect(readJob(b, "T1")).toMatchObject({ last: "fabric run: 1 of 3 done", updatedAt: new Date(NOW + 10 * 60_000).toISOString() });
    heartbeat(ctx, "fabric run: 2 of 3 done", NOW + 10 * 60_000 + 30_000);
    expect(readJob(b, "T1")!.last).toBe("fabric run: 1 of 3 done");
    heartbeat(ctx, "fabric run: 2 of 3 done", NOW + 11 * 60_000 + 1);
    expect(readJob(b, "T1")!.last).toBe("fabric run: 2 of 3 done");
    resetHeartbeat();
    expect(() => heartbeat({ env: {}, cwd: home } as any, "x", NOW)).not.toThrow();
    expect(() => heartbeat({ env: { AIHUB_CONFIG_HOME: home, AIHUB_BOARD: "hb", AIHUB_JOB: "T9" }, cwd: home } as any, "x", NOW + 99 * 60_000)).not.toThrow();
  });
});

describe("jobs board: the notes of a job", () => {
  it("done --details-file keeps the notes beside the job; the result stays one line; clear removes both", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aihub-jobs-cli-"));
    const notes = join(dir, "notes.md");
    writeFileSync(notes, "pipeline run 374, step Tests, line 88: ModuleNotFoundError: No module named 'context_fixture_a'\n");
    const { ctx, lines } = ctxFor(dir, fakeFetch([]).fn);
    ctx.env = { ...ctx.env, AIHUB_CONFIG_HOME: dir };
    expect(await main(["jobs", "add", "--board", "diag", "--task", "diagnose pipeline log", "--agent", "aihub-diagnose", "--start"], ctx)).toBe(0);
    expect(await main(["jobs", "done", "--board", "diag", "--job", "T1", "--result", "missing module context_fixture_a (zeker)", "--details-file", notes], ctx)).toBe(0);
    lines.length = 0;
    expect(await main(["jobs", "list", "--board", "diag", "--json"], ctx)).toBe(0);
    const j = JSON.parse(lines.join("")).jobs[0];
    expect(j).toMatchObject({ state: "done", last: "missing module context_fixture_a (zeker)" });
    expect(readFileSync(j.details, "utf8")).toContain("line 88: ModuleNotFoundError");
    expect(await main(["jobs", "done", "--board", "diag", "--job", "T1", "--details-file", join(dir, "nope.md")], ctx)).not.toBe(0);
    expect(await main(["jobs", "clear", "--board", "diag"], ctx)).toBe(0);
    expect(existsSync(j.details)).toBe(false);
  });
  it("done --details keeps notes given as text, so a subagent never writes a file outside the project (D3: that asked a permission nobody answered)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aihub-jobs-cli-"));
    const { ctx, lines } = ctxFor(dir, fakeFetch([]).fn);
    ctx.env = { ...ctx.env, AIHUB_CONFIG_HOME: dir };
    expect(await main(["jobs", "add", "--board", "diag", "--task", "diagnose job 2", "--agent", "aihub-diagnose", "--start"], ctx)).toBe(0);
    expect(await main(["jobs", "done", "--board", "diag", "--job", "T1", "--result", "a typo in the step (zeker)", "--details", "ran: aihub pipeline logs --failed --run 472\n\nline 12: Error: unknown option"], ctx)).toBe(0);
    lines.length = 0;
    expect(await main(["jobs", "list", "--board", "diag", "--json"], ctx)).toBe(0);
    const j = JSON.parse(lines.join("")).jobs[0];
    expect(j.details.startsWith(dir)).toBe(true);
    expect(readFileSync(j.details, "utf8")).toBe("ran: aihub pipeline logs --failed --run 472\n\nline 12: Error: unknown option");
  });
});

describe("jobs board: reading jobs share a key", () => {
  it("three aihub-diagnose jobs on repo:test-project run at once; a writer still waits for them, and they for a writer", () => {
    const b = board();
    // a subagent starts its own job (aihub jobs start = setState running)
    for (const n of [1, 2, 3]) {
      const { job } = addJob(b, { task: `diagnose job ${n}`, agent: "aihub-diagnose", key: "repo:test-project" }, NOW, BIG);
      expect(setState(b, job.id, "running", {}, NOW, BIG).started).toBe(true);
    }
    addJob(b, { task: "fix test-project", agent: "aihub-repo", key: "repo:test-project" }, NOW, BIG);
    expect(setState(b, "T4", "running", {}, NOW, BIG).held).toBe("repo:test-project is busy with T1");
    const c = board();
    addJob(c, { task: "fix test-project", agent: "aihub-repo", key: "repo:test-project" }, NOW, BIG);
    setState(c, "T1", "running", {}, NOW, BIG);
    addJob(c, { task: "diagnose job 1", agent: "aihub-diagnose", key: "repo:test-project" }, NOW, BIG);
    expect(setState(c, "T2", "running", {}, NOW, BIG).held).toBe("repo:test-project is busy with T1");
  });
});


describe("jobs card: the board for the user, unasked", () => {
  it("at most 8 lines in the team language: counts and minutes, what needs the user first, the repository, the last fact, what comes next", () => {
    const b = board();
    addJob(b, { task: "orders module", agent: "aihub-repo", key: "repo:test-project" }, NOW, BIG);
    addJob(b, { task: "PR text", agent: "aihub-pr-text" }, NOW, BIG);
    addJob(b, { task: "billing module", agent: "aihub-repo", key: "repo:test-developers" }, NOW, BIG);
    for (let i = 4; i <= 9; i++) addJob(b, { task: `part ${i}`, agent: "aihub-repo" }, NOW, BIG);
    setState(b, "T1", "running", {}, NOW, BIG);
    setState(b, "T1", undefined, { last: "tests 136/136 green" }, NOW + 60_000, BIG);
    setState(b, "T2", "running", {}, NOW, BIG);
    setState(b, "T2", "done", { last: "pr.md written" }, NOW + 120_000, BIG);
    setState(b, "T3", "running", {}, NOW, BIG);
    setState(b, "T3", "waiting", { question: { text: "Which branch: main or staging?", kind: "question" } }, NOW + 30_000, BIG);
    const nl = cardText(view(b, NOW + 14 * 60_000), "nl", NOW + 14 * 60_000).split("\n");
    expect(nl.length).toBeLessThanOrEqual(8);
    expect(nl[0]).toBe("Bord test: 1/9 klaar · 1 bezig · 1 wacht op jou · 6 in de rij · 14 min");
    expect(nl[1]).toBe("? T3 test-developers: billing module — Which branch: main or staging? (14 min)");
    expect(nl[2]).toBe("⟳ T1 test-project: orders module — tests 136/136 green (14 min)");
    expect(nl.at(-1)).toBe("(+3) Volgende: T3 wacht op jouw antwoord");
    const en = cardText(view(b, NOW + 14 * 60_000), "en", NOW + 14 * 60_000);
    expect(en.split("\n")[0]).toBe("Board test: 1/9 done · 1 running · 1 waiting for you · 6 queued · 14 min");
  });

  it("all done: the time of the board, and the next step is putting the results together; update --note is --last", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aihub-jobs-cli-"));
    const { ctx, lines } = ctxFor(dir, fakeFetch([]).fn);
    ctx.env = { ...ctx.env, AIHUB_CONFIG_HOME: dir };
    expect(await main(["jobs", "add", "--board", "card", "--task", "repo-a: build", "--key", "repo:repo-a", "--start"], ctx)).toBe(0);
    expect(await main(["jobs", "update", "--board", "card", "--job", "T1", "--note", "pushed 70e7838"], ctx)).toBe(0);
    lines.length = 0;
    expect(await main(["jobs", "card", "--board", "card"], ctx)).toBe(0);
    expect(lines.join("\n")).toContain("⟳ T1 repo-a: repo-a: build — pushed 70e7838");
    expect(await main(["jobs", "done", "--board", "card", "--job", "T1", "--result", "pushed 70e7838"], ctx)).toBe(0);
    lines.length = 0;
    expect(await main(["jobs", "card", "--board", "card"], ctx)).toBe(0);
    expect(lines.join("\n")).toMatch(/^Board card: 1\/1 done · \d+s\n✓ T1 repo-a: repo-a: build — pushed 70e7838 \(\d+s\)\nNext: all done: put the results together$/);
  });
});

describe("one aihub call per change of a job: the card comes with it", () => {
  it("the orchestrator's update --state, done and failed print the card; a subagent's note, start and its own done do not", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aihub-jobs-card-"));
    const { ctx, lines } = ctxFor(dir, fakeFetch([]).fn);
    ctx.env = { ...ctx.env, AIHUB_CONFIG_HOME: dir, OPENCODE_SESSION_ID: "" };
    const go = async (argv: string[], env: NodeJS.ProcessEnv = {}) => {
      lines.length = 0;
      expect(await main(["jobs", ...argv, "--board", "once"], { ...ctx, env: { ...ctx.env, ...env } })).toBe(0);
      return lines.join("\n");
    };
    await go(["add", "--task", "repo-a: build", "--key", "repo:repo-a"]);
    await go(["add", "--task", "repo-b: build", "--key", "repo:repo-b"]);
    // the subagents, each in its own opencode session
    expect(await go(["start", "--job", "T1"], { OPENCODE_SESSION_ID: "ses_t1" })).not.toContain("Board once");
    expect(await go(["start", "--job", "T2"], { OPENCODE_SESSION_ID: "ses_t2" })).not.toContain("Board once");
    expect(await go(["update", "--job", "T1", "--note", "tests 12/12 green"], { OPENCODE_SESSION_ID: "ses_t1" })).toBe("T1 updated: repo-a: build");
    expect(await go(["done", "--job", "T1", "--result", "pushed 70e7838"], { OPENCODE_SESSION_ID: "ses_t1" })).not.toContain("Board once");
    expect(await go(["update", "--job", "T2", "--note", "half way"], { AIHUB_JOB: "T2" })).not.toContain("Board once");
    // the orchestrator (its own session, or none): one call changes the job and gives the card to show
    const waiting = await go(["update", "--job", "T2", "--state", "waiting", "--reason", "user takes over"], { OPENCODE_SESSION_ID: "ses_main" });
    expect(waiting).toMatch(/^T2 waiting: repo-b: build\nBoard once: 1\/2 done · 1 waiting for you/);
    expect(waiting).toContain("✓ T1 repo-a: repo-a: build — pushed 70e7838");
    expect(await go(["done", "--job", "T2", "--failed", "--reason", "user takes over"])).toMatch(/\nBoard once: 1\/2 done · 1 failed/);
    expect(await go(["update", "--job", "T2", "--state", "waiting", "--json"])).not.toContain("Board once");
  });
});

describe("jobs criteria: word for word to the subagent (G10: a summary lost 'at least six test files')", () => {
  it("add --criteria-file keeps them as written; start prints them; done without --checked says so and the card shows it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aihub-jobs-cli-"));
    const crit = join(dir, "contract-part.md");
    writeFileSync(crit, "1. At least six test files in tests/orders/.\n2. 24 tests per package, not 24 together.\n");
    const { ctx, lines } = ctxFor(dir, fakeFetch([]).fn);
    ctx.env = { ...ctx.env, AIHUB_CONFIG_HOME: dir };
    expect(await main(["jobs", "add", "--board", "crit", "--task", "orders: tests", "--agent", "aihub-repo", "--criteria-file", crit], ctx)).toBe(0);
    lines.length = 0;
    expect(await main(["jobs", "start", "--board", "crit", "--job", "T1"], ctx)).toBe(0);
    const started = lines.join("\n");
    expect(started).toContain("criteria (word for word; meet every one");
    expect(started).toContain("  1. At least six test files in tests/orders/.");
    expect(started).toContain("  2. 24 tests per package, not 24 together.");
    lines.length = 0;
    expect(await main(["jobs", "done", "--board", "crit", "--job", "T1", "--result", "tests added"], ctx)).toBe(0);
    expect(lines.join("\n")).toContain("note: T1 has criteria and no --checked");
    lines.length = 0;
    expect(await main(["jobs", "card", "--board", "crit"], ctx)).toBe(0);
    expect(lines.join("\n")).toContain("T1 orders: tests — tests added · criteria not checked");
    expect(await main(["jobs", "update", "--board", "crit", "--job", "T1", "--checked", "1 met (6 files); 2 met (24 per package)"], ctx)).toBe(0);
    lines.length = 0;
    expect(await main(["jobs", "list", "--board", "crit", "--json"], ctx)).toBe(0);
    expect(JSON.parse(lines.join("")).jobs[0]).toMatchObject({ criteria: "1. At least six test files in tests/orders/.\n2. 24 tests per package, not 24 together.", checked: "1 met (6 files); 2 met (24 per package)" });
  });

  it("criteria that are too long are refused with what to do", () => {
    const b = board();
    expect(() => addJob(b, { task: "x", criteria: "c".repeat(9000) }, NOW, BIG)).toThrow(/at most 8000: give only this part's criteria/);
  });
});
