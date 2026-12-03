import { describe, expect, it } from "vitest";
import { commands, main } from "../src/router.js";
import { progress, timesView } from "../src/lib/e2e/run.js";
import { ctxFor, fakeFetch, sh, tmp } from "./helpers.js";
import { makeNamedRepo, newParent } from "./parity-helpers.js";

const run = async (cwd: string, argv: string[]) => {
  const { ctx, lines, errs } = ctxFor(cwd, fakeFetch([]).fn);
  const code = await main(argv, ctx, commands);
  return { code, out: lines.join("\n"), err: errs.join("\n") };
};

describe("a story starts with what is slow", { timeout: 60_000 }, () => {
  it("worktree open pushes a new story branch at once (the CD builds its workspace meanwhile); a branch without a story stays local", async () => {
    const parent = newParent();
    const a = makeNamedRepo(parent, "repo-a").dir;
    const story = JSON.parse((await run(a, ["worktree", "open", "--repos", "repo-a", "--branch", "feature/7-x", "--story", "7", "--from", "main", "--window", "none", "--json"])).out);
    expect(story.repos[0].note).toContain("(pushed)");
    expect(sh(a, ["ls-remote", "--heads", "origin", "feature/7-x"])).toContain("refs/heads/feature/7-x");
    const free = JSON.parse((await run(a, ["worktree", "open", "--repos", "repo-a", "--branch", "spike/try", "--new-set", "--title", "Try", "--from", "main", "--window", "none", "--json"])).out);
    expect(free.repos[0].note).toContain("local; pushed with your first push");
    expect(sh(a, ["ls-remote", "--heads", "origin", "spike/try"])).toBe("");
  });

  it("the run keeps the time per step and how long it waited for the user", () => {
    const cfg = tmp("aihub-times-cfg-");
    const cwd = tmp("aihub-times-cwd-");
    let now = Date.parse("2026-12-03T10:00:00Z");
    const ctx = { cwd, env: { AIHUB_CONFIG_HOME: cfg, AIHUB_COMMON_ROOTS: "" }, now: () => now } as unknown as Parameters<typeof progress>[0];
    progress(ctx, { id: 9, action: "story-run" });
    progress(ctx, { id: 9, step: 1, label: "Read" });
    now += 60_000;
    progress(ctx, { id: 9, step: 2, label: "Build" });
    now += 5 * 60_000;
    progress(ctx, { id: 9, waiting: "input" });
    now += 10 * 60_000;
    progress(ctx, { id: 9, resume: true });
    now += 5 * 60_000;
    const r = progress(ctx, { id: 9, done: true });
    const v = timesView(r, now);
    expect(v.rows).toEqual([
      { step: 1, label: "Read", ms: 60_000, waitedMs: 0 },
      { step: 2, label: "Build", ms: 20 * 60_000, waitedMs: 10 * 60_000 },
    ]);
    expect(v.text).toBe("1 Read 60s; 2 Build 20m (10m waiting for you)");
  });
});
