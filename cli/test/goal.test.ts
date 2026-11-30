import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main, type CommandFn } from "../src/router.js";
import { CriteriaNotProven } from "../src/lib/e2e/prSection.js";
import { progress } from "../src/lib/e2e/run.js";
import { askExisting } from "../src/lib/existingWorktree.js";
import { missingSetting } from "../src/lib/team-guide.js";
import { autopilotOn } from "../src/lib/goal.js";
import { ctxFor, fakeFetch, makeRepo, sh, tmp } from "./helpers.js";

function inSet() {
  const set = join(tmp("aihub-sets-"), "101-export");
  mkdirSync(set, { recursive: true });
  writeFileSync(join(set, ".aihub-set.json"), JSON.stringify({ story: 101, branch: "feature/101-export", repos: [] }));
  const c = ctxFor(set, fakeFetch([]).fn);
  c.ctx.env = { ...c.ctx.env, AIHUB_AUTOPILOT: "" };
  return { set, ...c };
}
const runFile = (set: string) => JSON.parse(readFileSync(join(set, ".aihub-run-101.json"), "utf8"));

describe("aihub goal: the goal of a story run in its run state", () => {
  it("set, show, check, pause, resume, done and clear; an active goal is autopilot", async () => {
    const t = inSet();
    expect(await main(["goal", "set", "--id", "101", "--text", "PR with every criterion proven"], t.ctx)).toBe(0);
    expect(t.lines[0].split("\n")[0]).toBe("story 101 goal (active): PR with every criterion proven");
    expect(t.lines[0]).toContain("autopilot on");
    expect(runFile(t.set)).toMatchObject({ goal: { text: "PR with every criterion proven", state: "active", by: "user" }, autopilot: true });
    expect(autopilotOn(t.ctx)).toBe(true);
    t.lines.length = 0;
    expect(await main(["goal", "check", "--json"], t.ctx)).toBe(0); // the one run file of the set: no --id needed
    expect(JSON.parse(t.lines[0])).toEqual({ id: 101, reached: false, state: "active", openJobs: 0, goal: "PR with every criterion proven" });
    // open tasks on the job board keep the goal open
    mkdirSync(join(t.set, ".aihub-jobs-101"));
    writeFileSync(join(t.set, ".aihub-jobs-101", "1.json"), JSON.stringify({ state: "running" }));
    writeFileSync(join(t.set, ".aihub-jobs-101", "2.json"), JSON.stringify({ state: "done" }));
    t.lines.length = 0;
    await main(["goal", "check"], t.ctx);
    expect(t.lines[0]).toBe("goal not reached: 1 open task(s) on the board: PR with every criterion proven");
    await main(["goal", "pause"], t.ctx);
    expect(autopilotOn(t.ctx)).toBe(false);
    await main(["goal", "resume"], t.ctx);
    expect(autopilotOn(t.ctx)).toBe(true);
    t.lines.length = 0;
    await main(["goal", "done"], t.ctx);
    await main(["goal", "check", "--json"], t.ctx);
    expect(JSON.parse(t.lines[1])).toMatchObject({ reached: true, state: "done" });
    await main(["goal", "clear"], t.ctx);
    expect(runFile(t.set).goal).toBeUndefined();
    expect(autopilotOn(t.ctx)).toBe(false);
  });

  it("a plain clone (no set folder): the goal lives in .git/aihub and autopilot sees it", async () => {
    const { dir } = makeRepo();
    const c = ctxFor(dir, fakeFetch([]).fn);
    c.ctx.env = { ...c.ctx.env, AIHUB_AUTOPILOT: "" };
    expect(autopilotOn(c.ctx)).toBe(false);
    expect(await main(["goal", "set", "--id", "5", "--text", "PR"], c.ctx)).toBe(0);
    expect(autopilotOn(c.ctx)).toBe(true);
  });

  it("without --id the story of the branch; no aihub goal at all is a fact (exit 0) that leaves the chat's own goal in charge", async () => {
    const { dir } = makeRepo();
    const c = ctxFor(dir, fakeFetch([]).fn);
    c.ctx.env = { ...c.ctx.env, AIHUB_AUTOPILOT: "" };
    expect(await main(["goal", "show"], c.ctx)).toBe(0);
    expect(c.lines.at(-1)).toContain("a goal of the chat itself (opencode /goal) still applies");
    sh(dir, ["checkout", "-b", "feature/880013-export"]);
    expect(await main(["goal", "set", "--text", "PR with the export"], c.ctx)).toBe(0);
    expect(await main(["goal", "show"], c.ctx)).toBe(0);
    expect(c.lines.at(-1)).toBe("story 880013 goal (active): PR with the export");
  });

  it("Run End to End sets its own goal; Stop pauses it and a new start resumes it", () => {
    const t = inSet();
    progress(t.ctx, { id: 101, action: "story-run" });
    expect(runFile(t.set)).toMatchObject({ goal: { state: "active", by: "run" }, autopilot: true });
    expect(runFile(t.set).goal.text).toContain("every acceptance criterion proven");
    progress(t.ctx, { id: 101, stop: true });
    expect(runFile(t.set).goal.state).toBe("paused");
    expect(runFile(t.set).autopilot).toBeUndefined();
    progress(t.ctx, { id: 101, action: "story-run" });
    expect(runFile(t.set)).toMatchObject({ goal: { state: "active" }, autopilot: true });
  });
});

describe("autopilot: a stop with a reversible default is answered with it, with a chose: line", () => {
  const notProven = () => new CriteriaNotProven("2 of 4 acceptance criteria of story 101 are not proven: 3. a; 4. b. Nothing was written. Choose: ...", 2, 4);

  it("pr create, criteria not all proven: a draft PR instead of exit 5", async () => {
    const t = inSet();
    t.ctx.env.AIHUB_AUTOPILOT = "1";
    const seen: string[][] = [];
    const pr: CommandFn = async (args, ctx) => {
      seen.push(args);
      if (!args.includes("--draft")) throw notProven();
      ctx.out("PR !7 created (draft)");
    };
    expect(await main(["pr", "create", "--work-item", "101"], t.ctx, { pr })).toBe(0);
    expect(seen).toEqual([["create", "--work-item", "101"], ["create", "--work-item", "101", "--draft"]]);
    expect(t.lines[0]).toBe('chose: --draft (a draft pull request: 2 of 4 criteria proven; the open criteria say "not yet run")');
  });

  it("an existing worktree is reused; an unclear base branch is not guessed without a default; a team setting still stops", async () => {
    const t = inSet();
    t.ctx.env.AIHUB_AUTOPILOT = "1";
    const seen: string[][] = [];
    const story: CommandFn = async (args, ctx) => {
      seen.push(args);
      if (!args.includes("--existing")) throw askExisting([{ repo: "repo-a", branch: "feature/101-export", path: "C:/x", target: "C:/y", state: "clean", dirty: false, ignored: false } as never], "aihub story start --id 101");
      ctx.out("started");
    };
    expect(await main(["story", "start", "--id", "101"], t.ctx, { story })).toBe(0);
    expect(seen[1]).toEqual(["start", "--id", "101", "--existing", "reuse"]);
    expect(t.lines[0]).toMatch(/^chose: --existing reuse/);
    const team: CommandFn = async () => {
      throw missingSetting("workItems.storyType");
    };
    expect(await main(["team", "x"], t.ctx, { team })).toBe(3);
  });

  it("without a goal or AIHUB_AUTOPILOT the stop stays a question (exit 5)", async () => {
    const t = inSet();
    const pr: CommandFn = async () => {
      throw notProven();
    };
    expect(await main(["pr", "create"], t.ctx, { pr })).toBe(5);
    expect(t.lines.filter((l) => l.startsWith("chose:"))).toEqual([]);
  });
});
