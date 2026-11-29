import { describe, expect, it } from "vitest";
import { main } from "../src/router.js";
import { ctxFor, fakeFetch, tmp } from "./helpers.js";

describe("a job's folder: checked once, printed by jobs start, never typed by the subagent", () => {
  it("a folder that does not exist is refused when the job is added; jobs start prints the real one", async () => {
    const c = ctxFor(tmp(), fakeFetch([]).fn);
    c.ctx.env = { ...c.ctx.env, AIHUB_CONFIG_HOME: tmp("aihub-cfg-") };
    const repo = tmp("aihub-repo-");
    expect(await main(["jobs", "add", "--board", "g3", "--task", "repo a: module", "--agent", "aihub-repo", "--folder", `${repo}-garbled`], c.ctx)).toBe(1);
    expect(c.errs.join("\n")).toContain("does not exist; give the repository folder of the set");
    expect(await main(["jobs", "add", "--board", "g3", "--task", "repo a: module", "--agent", "aihub-repo", "--folder", repo], c.ctx)).toBe(0);
    c.lines.length = 0;
    expect(await main(["jobs", "start", "--board", "g3", "--job", "T1"], c.ctx)).toBe(0);
    expect(c.lines.join("\n")).toContain(`work in: ${repo} (use this path as it is; never type it yourself)`);
  });
});
