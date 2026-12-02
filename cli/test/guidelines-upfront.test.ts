import { describe, expect, it, vi } from "vitest";
import { commands, main } from "../src/router.js";
import { ctxFor, fakeFetch, sh, tmp, write, type Route } from "./helpers.js";
import { makeNamedRepo, newParent, storyRoutes } from "./parity-helpers.js";

vi.setConfig({ testTimeout: 30_000 });

/** A team rule with a machine check: function names start with a verb. */
const TEAM_RULES = '# Python\n\n## Rules\n- Function names start with a verb (get_, make_, load_, save_, export_). <!-- check: forbid "^def (?!(get|make|load|save|export)_)" in **/*.py -->\n';

function teamRepo() {
  const parent = newParent();
  const { dir } = makeNamedRepo(parent, "test-repo");
  for (const [k, v] of [["user.name", "Test"], ["user.email", "test@example.invalid"], ["commit.gpgsign", "false"]]) sh(dir, ["config", k, v]);
  write(dir, ".github/guidelines/python.md", TEAM_RULES);
  write(dir, ".agents/skills/_shared/references/team.yaml", "guidelines:\n  files:\n    - path: .github/guidelines/python.md\n      applyTo: ['**/*.py']\n");
  sh(dir, ["add", "."]);
  sh(dir, ["commit", "-q", "-m", "team rules"]);
  sh(dir, ["push", "-q", "origin", "main"]);
  return dir;
}

const configHome = tmp("aihub-cfg-");
const run = async (dir: string, argv: string[], routes: Route[] = [], env: Record<string, string> = {}) => {
  const { ctx, lines, errs } = ctxFor(dir, fakeFetch(routes).fn);
  ctx.env = { ...ctx.env, AIHUB_CONFIG_HOME: configHome, ...env };
  const code = await main(argv, ctx, commands);
  return { code, out: lines.join("\n"), err: errs.join("\n") };
};

describe("guidelines before writing, commit as the safety net", () => {
  it("story start and todo start carry the rules for the planned files; the same files again give one short line", async () => {
    const dir = teamRepo();
    const started = await run(dir, ["story", "start", "--id", "55", "--paths", "src/orders/export.py"], storyRoutes(55, { title: "Orders exporteren" }, []));
    expect(started.code, started.err).toBe(0);
    expect(started.out).toContain("feature/55-orders-exporteren");
    expect(started.out).toContain("Function names start with a verb");

    // a chat with a to-do list (the user asked for one): starting a point with its files gives the rules too
    const chat = { OPENCODE_SESSION_ID: "ses_list" };
    const todo = await run(dir, ["todo", "add", "export the orders"], [], chat);
    expect(todo.code, todo.err).toBe(0);
    const go = await run(dir, ["todo", "start", "1", "--paths", "src/orders/export.py,src/orders/report.sql"], [], chat);
    expect(go.code, go.err).toBe(0);
    expect(go.out).toContain("Function names start with a verb");
    expect(go.out).toContain("now 1, the user's words: export the orders");

    const again = await run(dir, ["guidelines", "show", "--paths", "src/orders/export.py,src/orders/report.sql"], [], chat);
    expect(again.out.split("\n")).toHaveLength(1);
    expect(again.out).toMatch(/^Same \d+ rule\(s\) as before for src\/orders\/export\.py, src\/orders\/report\.sql/);
    expect((await run(dir, ["guidelines", "show", "--paths", "src/orders/export.py,src/orders/report.sql", "--full"])).out).toContain("Function names start with a verb");
    // another chat in the same folder has not seen them: it gets them in full
    expect((await run(dir, ["guidelines", "show", "--paths", "src/orders/export.py,src/orders/report.sql"], [], { OPENCODE_SESSION_ID: "ses_other" })).out).toContain("Function names start with a verb");
  });

  it("commit stops on a violation on its own lines, commits after the fix, and an old violation is not the commit's", async () => {
    const dir = teamRepo();
    write(dir, "src/orders/old.py", "def orders():\n    return 1\n"); // an old breach, already on main
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-q", "-m", "old"]);
    sh(dir, ["switch", "-q", "-c", "feature/56-export"]);

    write(dir, "src/orders/export.py", "def orders_to_csv(rows):\n    return rows\n");
    const stopped = await run(dir, ["commit", "--type", "feat", "--subject", "export orders"]);
    expect(stopped.code).not.toBe(0);
    expect(stopped.err).toContain("not committed: 1 guideline violation(s) on the lines of this commit");
    expect(stopped.err).toContain("src/orders/export.py:1: Function names start with a verb");
    expect(stopped.err).toContain("--skip-hooks guidelines");
    expect(sh(dir, ["log", "-1", "--format=%s"])).toBe("old");

    write(dir, "src/orders/export.py", "def export_orders(rows):\n    return rows\n");
    write(dir, "src/orders/old.py", "def orders():\n    return 2\n"); // the old name stays: not a line of this commit
    const ok = await run(dir, ["commit", "--type", "feat", "--subject", "export orders"]);
    expect(ok.code, ok.err).toBe(0);
    expect(ok.out).toMatch(/committed [0-9a-f]+ on feature\/56-export/);

    write(dir, "src/orders/more.py", "def orders_more():\n    return 3\n");
    const skipped = await run(dir, ["commit", "--type", "feat", "--subject", "more", "--skip-hooks", "guidelines"]);
    expect(skipped.code, skipped.err).toBe(0);
  });
});
