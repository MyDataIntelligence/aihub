import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/router.js";
import { boardFor, readJobs } from "../src/lib/jobs.js";
import { recordLocalRun } from "../src/lib/localTests.js";
import { backgroundFile, expectedMs, parallelPlan, readBackground, runBackground } from "../src/lib/testBackground.js";
import { ctxFor, fakeFetch, makeRepo, sh, write } from "./helpers.js";

const CMD = "node suite.js tests/unit/test_orders.py";

/** A story branch whose tests ran 200 s last time (test-results.json): the next run goes to the background. */
function slowRepo(suite: string) {
  const { dir } = makeRepo();
  write(dir, ".agents/skills/_shared/references/team.yaml", 'repositories:\n  - name: test-repo\n    defaultTarget: main\ntests:\n  command: "node suite.js {tests}"\n');
  write(dir, "suite.js", suite);
  write(dir, "src/orders.py", "def o(): return 1\n");
  write(dir, "tests/unit/test_orders.py", "from src import orders\n");
  sh(dir, ["add", "."]);
  sh(dir, ["commit", "-m", "base"]);
  sh(dir, ["push", "origin", "main"]);
  sh(dir, ["checkout", "-b", "feature/42-orders"]);
  write(dir, "src/orders.py", "def o(): return 2\n");
  recordLocalRun(dir, { command: CMD, exit: 0, passed: 690, durationMs: 200_000, at: "2026-12-01T10:00:00.000Z", head: "0000000", branch: "feature/41-other", files: [] });
  const c = ctxFor(dir, fakeFetch([]).fn);
  const started: string[][] = [];
  c.ctx.spawnBackground = (args) => started.push(args);
  const run = async (argv: string[]) => {
    c.lines.length = 0;
    const code = await main(argv, c.ctx);
    return { code, out: c.lines.join("\n") };
  };
  return { dir, ctx: c.ctx, started, run };
}

describe("long test runs go to the background by themselves", () => {
  it("a run that took 200 s here starts in the background with a job on the board; the outcome comes with wait --tests", async () => {
    const { dir, ctx, started, run } = slowRepo('console.log("690 passed in 1.2s"); process.exit(0);\n');
    const first = await run(["test", "changed", "--run"]);
    expect(first.code).toBe(0);
    expect(first.out).toContain("tests run in the background, expected ~3 min");
    expect(first.out).toContain("aihub wait --tests");
    expect(first.out).not.toContain("running: ");
    expect(started).toEqual([["test", "background-run", "--state", backgroundFile(dir)]]);
    const board = boardFor(ctx, { id: "42" });
    expect(readJobs(board)).toMatchObject([{ task: "tests: " + dir.split(/[\\/]/).pop()!.slice(0, 33), state: "running", last: expect.stringContaining("expected ~3 min") }]);

    // asked again while it runs: not a second run
    const again = await run(["test", "changed", "--run"]);
    expect(again.out).toContain("not started again: these tests already run in the background for this work");
    expect(started.length).toBe(1);

    // the detached process does its work; the outcome is there for status and wait, the job is done
    runBackground(ctx, backgroundFile(dir));
    const wait = await run(["wait", "--tests"]);
    expect(wait.code).toBe(0);
    expect(wait.out).toContain("tests passed in the background (690 passed in");
    expect((await run(["test", "status"])).out).toContain("tests passed in the background");
    expect(readJobs(board)[0]).toMatchObject({ state: "done", last: expect.stringContaining("690 passed") });
    // the same work passed: never again
    expect((await run(["test", "changed", "--run"])).out).toContain("not run again: nothing changed since these tests passed");
  }, 60_000);

  it("a failure shows only the failing tests and the end of the stack trace, and is not run again on the same work", async () => {
    const pytestOut = [
      "============================= test session starts ==============================",
      "collected 3 items",
      "tests/unit/test_orders.py .F.",
      "=================================== FAILURES ===================================",
      "_________________________________ test_total __________________________________",
      "    def test_total():",
      ">       assert total([1, 2]) == 4",
      "E       assert 3 == 4",
      "tests/unit/test_orders.py:7: AssertionError",
      "=========================== short test summary info ============================",
      "FAILED tests/unit/test_orders.py::test_total - assert 3 == 4",
      "========================= 1 failed, 2 passed in 0.12s ==========================",
    ];
    const { dir, ctx, run } = slowRepo(`console.log(${JSON.stringify(pytestOut.join("\n"))}); process.exit(1);\n`);
    await run(["test", "changed", "--run"]);
    runBackground(ctx, backgroundFile(dir));
    const wait = await run(["wait", "--tests"]);
    expect(wait.code).toBe(0); // like a failed pipeline run: the outcome is the answer
    expect(wait.out).toContain("tests failed in the background (exit 1: 2 passed, 1 failed");
    expect(wait.out).toContain("failing:\n  tests/unit/test_orders.py::test_total");
    expect(wait.out).toContain("end of the stack trace:");
    expect(wait.out).toContain("E       assert 3 == 4");
    expect(wait.out).not.toContain("test session starts");
    const again = await run(["test", "changed", "--run"]);
    expect(again.out).toContain("not run again: nothing changed since these tests failed");
    expect(readBackground(dir)!.state).toBe("failed");
  }, 60_000);

  it("--foreground and a short run stay in the foreground", async () => {
    const { run, started } = slowRepo('console.log("1 passed"); process.exit(0);\n');
    const r = await run(["test", "changed", "--run", "--foreground"]);
    expect(r.out).toContain("running: node suite.js");
    expect(started).toEqual([]);
  }, 30_000);
});

describe("parallel workers", () => {
  const busyMachine = (busy: number) => () => ({ cores: 8, busy, freeBytes: 8 * 1024 ** 3 });

  it("pytest -n only with pytest-xdist in the project's .venv; never more than cores - 1, fewer when the machine is busy", () => {
    const { dir } = makeRepo();
    const cmd = "python -m pytest tests/unit/test_a.py";
    expect(parallelPlan(dir, [cmd], 200_000, busyMachine(0)).run).toEqual([cmd]); // no xdist
    mkdirSync(join(dir, ".venv", "Lib", "site-packages", "xdist"), { recursive: true });
    expect(parallelPlan(dir, [cmd], 200_000, busyMachine(0))).toEqual({ run: ["python -m pytest -n 7 tests/unit/test_a.py"], workers: 7, venv: true });
    expect(parallelPlan(dir, [cmd], 200_000, busyMachine(0.6)).workers).toBe(2);
    expect(parallelPlan(dir, [cmd], 5_000, busyMachine(0)).run).toEqual([cmd]); // a short run gains nothing
    expect(parallelPlan(dir, ["python -m pytest -n 2 tests/a.py"], 200_000, busyMachine(0)).run).toEqual(["python -m pytest -n 2 tests/a.py"]);
  });

  it("a parallel run counts its time times its workers: the next run is parallel again, not ten times slower", () => {
    const { dir } = makeRepo();
    recordLocalRun(dir, { command: "python -m pytest tests/a.py", exit: 0, durationMs: 12_000, workers: 11, at: "2026-12-01T10:00:00.000Z", head: "0000000", branch: "feature/1-a", files: [] });
    expect(expectedMs(dir, ["python -m pytest tests/a.py"])).toBe(132_000);
  });

  it("vitest and jest with their own workers", () => {
    const { dir } = makeRepo();
    expect(parallelPlan(dir, ["npx vitest run web/a.test.ts"], 60_000, busyMachine(0)).run).toEqual(["npx vitest run --maxWorkers=7 web/a.test.ts"]);
    expect(parallelPlan(dir, ["npx jest web/a.test.ts"], 60_000, busyMachine(0.5)).run).toEqual(["npx jest --maxWorkers=3 web/a.test.ts"]);
  });
});
