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

  it("in a set: jobs start also prints the short folder for shell commands (no workdir, cd <short> &&)", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const c = ctxFor(tmp(), fakeFetch([]).fn);
    c.ctx.env = { ...c.ctx.env, AIHUB_CONFIG_HOME: tmp("aihub-cfg-") };
    const set = tmp("aihub-set-");
    writeFileSync(join(set, ".aihub-set.json"), JSON.stringify({ story: 9, branch: "feature/9-x", repos: [] }));
    const repo = join(set, "test-developers");
    mkdirSync(repo);
    await main(["jobs", "add", "--board", "g4", "--task", "developers", "--agent", "aihub-repo", "--folder", repo], c.ctx);
    c.lines.length = 0;
    await main(["jobs", "start", "--board", "g4", "--job", "T1"], c.ctx);
    expect(c.lines.join("\n")).toContain("shell: no workdir; start each command with: cd test-developers; <command>   (cmd.exe: cd /d test-developers & <command>)");
  });
});
