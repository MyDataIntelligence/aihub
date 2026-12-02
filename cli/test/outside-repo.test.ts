import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { writeLookIn } from "../src/lib/machineScan.js";
import { main } from "../src/router.js";
import { ctxFor, fakeFetch, tmp } from "./helpers.js";

/** A clone as git leaves it on disk (only the files aihub reads: HEAD and the origin url). */
function clone(dir: string, project: string) {
  mkdirSync(join(dir, ".git"), { recursive: true });
  writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(dir, ".git", "config"), `[remote "origin"]\n\turl = https://dev.azure.com/ferron-test/${project}/_git/${project}\n`);
  return dir;
}

describe("reads started outside a repository (analysis 2-12: 5 of 7 chats start in the home folder)", () => {
  it("run in the clone of the only project on this PC, or of the project the link names; several projects and no link: one line with what to pass", async () => {
    const base = tmp("aihub-outside-");
    const home = join(base, "home");
    mkdirSync(home, { recursive: true });
    const mine = clone(join(base, "repos", "test-project"), "test-project");
    const { ctx, errs } = ctxFor(home, fakeFetch([]).fn);
    writeLookIn(ctx.env, [join(base, "repos")]);

    await main(["pipeline", "logs", "--run", "812"], ctx);
    expect(errs[0]).toBe(`note: not in a repository: ran in ${mine} (project test-project)`);
    expect(errs.join("\n")).not.toMatch(/not a git repository/);

    // a second project on this PC: the number does not say which one
    const other = clone(join(base, "repos", "test-consumer"), "test-consumer");
    writeLookIn(ctx.env, [join(base, "repos")]);
    errs.length = 0;
    expect(await main(["pr", "explain", "--pr", "12"], ctx)).toBe(1);
    expect(errs).toHaveLength(1);
    expect(errs[0]).toMatch(/^aihub: aihub pr explain needs a repository of the project and this folder is none; the clones on this PC are in 2 projects \((test-consumer, test-project|test-project, test-consumer)\): pass the link \(it names the project\), or cd into a clone of the project first$/);
    // the link names it
    errs.length = 0;
    await main(["pr", "explain", "--pr", "https://dev.azure.com/ferron-test/test-consumer/_git/test-consumer/pullrequest/12"], ctx);
    expect(errs[0]).toBe(`note: not in a repository: ran in ${other} (project test-consumer)`);
  });

  it("no clone on this PC: one line instead of 'not a git repository'; worktree list shows what is on this PC; research save keeps the report in the aihub folder", async () => {
    const home = tmp("aihub-outside-home-");
    const { ctx, errs, lines } = ctxFor(home, fakeFetch([]).fn);
    writeLookIn(ctx.env, [home]);
    expect(await main(["story", "recall", "--id", "12"], ctx)).toBe(1);
    expect(errs).toEqual(["aihub: aihub story recall needs a repository of the project and this folder is none: pass the link (it names the project), or cd into a clone of the project first"]);

    expect(await main(["worktree", "list"], ctx)).toBe(0);
    expect(lines[0]).toBe("not in a repository: the sets and clones on this PC (aihub worktree list --all)");

    lines.length = 0;
    expect(await main(["research", "template"], ctx)).toBe(0);
    const report = join(home, "report.md");
    writeFileSync(report, lines.join("\n"));
    lines.length = 0;
    expect(await main(["research", "save", "--file", report], ctx)).toBe(0);
    const saved = /^saved (.*)$/.exec(lines[0])![1];
    expect(saved.startsWith(join(ctx.env.AIHUB_CONFIG_HOME!, "research"))).toBe(true);
    expect(existsSync(saved)).toBe(true);
  });
});
