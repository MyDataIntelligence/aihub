import { describe, expect, it } from "vitest";
import { commands, main } from "../src/router.js";
import { ctxFor, fakeFetch, tmp } from "./helpers.js";

/** What agents typed on 2-12 and got refused (analysis a-5): files after --paths, --reason, todo show. */
describe("aihub todo takes what an agent types", () => {
  it("start 2 --paths a b: b is a file, not a point; wait --reason works as --why; show is list; a wrong number says which", async () => {
    const dir = tmp("aihub-todo-args-");
    const { ctx, lines, errs } = ctxFor(dir, fakeFetch([]).fn);
    ctx.env = { ...ctx.env, OPENCODE_SESSION_ID: "ses_args" };
    const run = (argv: string[]) => main(["todo", ...argv], ctx, commands);
    expect(await run(["add", "eerste ding", "tweede ding", "derde ding"])).toBe(0);

    errs.length = 0;
    expect(await run(["start", "2", "--paths", "src/a.py", "src/b.py"]), errs.join("\n")).toBe(0);
    expect(lines.join("\n")).toContain("now 2, the user's words: tweede ding");

    expect(await run(["wait", "3", "--reason", "run 812"])).toBe(0);
    expect(lines.at(-1)).toContain("3 derde ding - waits: run 812");

    lines.length = 0;
    expect(await run(["show"])).toBe(0);
    expect(lines.join("\n")).toContain("[>] 2 tweede ding");

    errs.length = 0;
    expect(await run(["done", "2", "src/b.py"])).toBe(1);
    expect(errs[0]).toBe("aihub: 'src/b.py' is no point number: aihub todo done <n> [<n> ...] takes the numbers of aihub todo list");
  });
});
