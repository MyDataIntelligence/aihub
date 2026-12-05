import { mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { describe, expect, it } from "vitest";
import { hookEnv, projectVenv, testEnv } from "../src/lib/commit.js";
import { venvWithXdist } from "../src/lib/testBackground.js";
import { testChanged } from "../src/lib/testChanged.js";
import { ctxFor, fakeFetch, makeRepo, sh, tmp, write } from "./helpers.js";

const bin = process.platform === "win32" ? "Scripts" : "bin";

/** A main checkout and a linked worktree of it, as git leaves them on disk (only the files aihub reads). */
function checkoutWithWorktree() {
  const base = tmp("aihub-venv-");
  const main = join(base, "main");
  const wt = join(base, "wt");
  mkdirSync(join(main, ".git", "worktrees", "wt"), { recursive: true });
  writeFileSync(join(main, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(main, ".git", "worktrees", "wt", "commondir"), "../..\n");
  mkdirSync(wt, { recursive: true });
  writeFileSync(join(wt, ".git"), `gitdir: ${join(main, ".git", "worktrees", "wt")}\n`);
  return { main, wt };
}

const venv = (dir: string, name = ".venv") => {
  mkdirSync(join(dir, name, bin), { recursive: true });
  return join(dir, name);
};

describe("the project's virtual environment (analysis 4-12: every test run needed `$env:PATH = .venv\\Scripts;...` first)", () => {
  it("the folder's own .venv or venv; a linked worktree without one borrows the main checkout's; nothing: undefined", () => {
    const { main, wt } = checkoutWithWorktree();
    expect(projectVenv(main)).toBeUndefined();
    expect(projectVenv(wt)).toBeUndefined();
    const theirs = venv(main);
    expect(projectVenv(main)).toEqual({ venv: theirs });
    expect(projectVenv(wt)).toEqual({ venv: theirs, borrowedFrom: main });
    // its own comes first
    const own = venv(wt, "venv");
    expect(projectVenv(wt)).toEqual({ venv: own });
  });

  it("hooks get it first on PATH; a test run with a borrowed one also gets this worktree's code first on PYTHONPATH, and says so", () => {
    const { main, wt } = checkoutWithWorktree();
    const theirs = venv(main);
    mkdirSync(join(wt, "src"));
    const env = { PATH: "/usr/bin", PYTHONPATH: "/extra" };
    expect(hookEnv(wt, { SKIP: "ruff" }, env)).toEqual({ SKIP: "ruff", VIRTUAL_ENV: theirs, PATH: [join(theirs, bin), "/usr/bin"].join(delimiter) });
    const t = testEnv(wt, env)!;
    expect(t.env.PATH).toBe([join(theirs, bin), "/usr/bin"].join(delimiter));
    // an editable install of the main checkout in that environment must not be what the tests import
    expect(t.env.PYTHONPATH).toBe([wt, join(wt, "src"), "/extra"].join(delimiter));
    expect(t.note).toBe(`python: the virtual environment of ${main} (this worktree has none); this worktree's code comes first`);

    // the folder's own environment: no PYTHONPATH, no note
    const own = testEnv(main, env)!;
    expect(own.env.PYTHONPATH).toBeUndefined();
    expect(own.note).toBeUndefined();
    expect(testEnv(tmp("aihub-novenv-"), env)).toBeUndefined();
  });

  it("pytest-xdist is looked for in the environment the tests run in", () => {
    const { main, wt } = checkoutWithWorktree();
    const theirs = venv(main);
    expect(venvWithXdist(wt)).toBe(false);
    mkdirSync(join(theirs, "Lib", "site-packages", "xdist"), { recursive: true });
    expect(venvWithXdist(wt)).toBe(true);
  });

  it("aihub test changed --run: every run gets the project's .venv first on PATH, not only a parallel one", () => {
    const { dir } = makeRepo();
    write(dir, ".gitignore", ".venv/\n");
    write(dir, "src/orders/discount.py", "def d(): return 1\n");
    write(dir, "tests/unit/test_discount.py", "from src.orders import discount\n");
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-m", "base"]);
    sh(dir, ["push", "origin", "main"]);
    sh(dir, ["checkout", "-b", "feature/5-x"]);
    write(dir, "src/orders/discount.py", "def d(): return 2\n");
    sh(dir, ["commit", "-am", "feat: change discount"]);
    const mine = venv(dir);
    const { ctx } = ctxFor(dir, fakeFetch([]).fn);
    const seen: (NodeJS.ProcessEnv | undefined)[] = [];
    testChanged(ctx, { base: "main", run: true }, (_c, _cwd, env) => (seen.push(env), { code: 0, output: "===== 1 passed in 0.10s =====" }));
    expect(seen).toHaveLength(1);
    const key = Object.keys(seen[0]!).find((k) => k.toUpperCase() === "PATH")!;
    expect(seen[0]![key]!.split(delimiter)[0]).toBe(join(mine, bin));
    expect(seen[0]!.VIRTUAL_ENV).toBe(mine);
  });
});
