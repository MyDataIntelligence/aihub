import { chmodSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/router.js";
import { digestHookOutput, filesNamedBy } from "../src/lib/hookDigest.js";
import { ctxFor, fakeFetch, makeRepo, sh, write } from "./helpers.js";

const TEAM = 'branches:\n  protected: [main]\ncommits:\n  format: "{type}({scope}): {subject} (AB#{storyId})"\n  types: [feat, fix, docs]\n';

function setup() {
  const { dir, bare } = makeRepo();
  sh(dir, ["config", "user.name", "Test"]);
  sh(dir, ["config", "user.email", "test@example.invalid"]);
  write(dir, ".agents/skills/_shared/references/team.yaml", TEAM);
  sh(dir, ["add", "."]);
  sh(dir, ["commit", "-m", "chore: team"]);
  sh(dir, ["push", "origin", "main"]);
  sh(dir, ["checkout", "-b", "feature/77-export"]);
  return { dir, bare };
}
// git only runs executable hooks (the mode matters on Linux)
const hook = (dir: string, name: string, body: string) => {
  write(dir, `.git/hooks/${name}`, `#!/bin/sh\n${body}\n`);
  chmodSync(join(dir, ".git", "hooks", name), 0o755);
};
const dots = ".".repeat(40);
const COMMIT = ["commit", "--type", "feat", "--subject", "a"];

describe("digestHookOutput", () => {
  it("reads the pre-commit table: the failed checks, their id, exit code and first lines", () => {
    const d = digestHookOutput(
      [`trim trailing whitespace${dots}Passed`, `ruff${dots}Failed`, "- hook id: ruff", "- exit code: 1", "", "src/a.py:3:1: F401 `os` imported but unused", "Found 1 error.", `mypy${dots}Skipped`].join("\n"),
    );
    expect(d.checks).toHaveLength(1);
    expect(d.checks[0]).toMatchObject({ name: "ruff", id: "ruff", exit: 1, modifiedFiles: false });
    expect(d.checks[0].lines[0]).toContain("F401");
    expect(d.onlyFixers).toBe(false);
  });
  it("knows a formatter that only changed files from a real failure", () => {
    const fixer = digestHookOutput([`ruff-format${dots}Failed`, "- hook id: ruff-format", "- files were modified by this hook", "", "1 file reformatted"].join("\n"));
    expect(fixer.onlyFixers).toBe(true);
    const mixed = digestHookOutput([`ruff-format${dots}Failed`, "- hook id: ruff-format", "- files were modified by this hook", "1 file reformatted", `ruff${dots}Failed`, "- hook id: ruff", "- exit code: 1", "src/a.py:1:1: E501 line too long"].join("\n"));
    expect(mixed.onlyFixers).toBe(false);
  });
  it("a line-ending fixer counts as a fixer even when pre-commit does not say it modified files; failing files are named", () => {
    const d = digestHookOutput([`mixed line ending${dots}Failed`, "- hook id: mixed-line-ending", "- exit code: 1", "", "src/a.py: fixed mixed line endings"].join("\n"));
    expect(d.onlyFixers).toBe(true);
    const t = digestHookOutput("FAILED tests/test_old.py::test_x - assert 1 == 2\nsrc\\legacy\\b.py:3:1: E501 line too long\n");
    expect(filesNamedBy(t).sort()).toEqual(["src/legacy/b.py", "tests/test_old.py"]);
  });
  it("falls back to the error lines of a hook without a table", () => {
    const d = digestHookOutput("running tests\nhusky - pre-commit script failed (code 1)\nsrc/a.py:3:1: E501 line too long\nall fine here\n");
    expect(d.checks).toHaveLength(0);
    expect(d.tail).toContain("src/a.py:3:1: E501 line too long");
    expect(d.tail.join("\n")).not.toContain("husky -");
  });
});

describe("aihub commit: the hooks run with the project's own virtual environment", () => {
  it("a .venv in the repository comes first on PATH (and VIRTUAL_ENV), so the hook runs the project's tools", async () => {
    const { dir } = setup();
    const bin = process.platform === "win32" ? "Scripts" : "bin";
    write(dir, `.venv/${bin}/probe-tool`, "#!/bin/sh\necho project-venv\n");
    chmodSync(join(dir, ".venv", bin, "probe-tool"), 0o755);
    hook(dir, "pre-commit", 'echo "$VIRTUAL_ENV" > .git/hook-env.txt; probe-tool >> .git/hook-env.txt');
    write(dir, "src/a.py", "x = 1\n");
    const { ctx } = ctxFor(dir, fakeFetch([]).fn);
    expect(await main(COMMIT, ctx)).toBe(0);
    const seen = readFileSync(join(dir, ".git", "hook-env.txt"), "utf8").trim().split(/\r?\n/);
    expect(seen[0]).toBe(join(dir, ".venv"));
    expect(seen[1]).toBe("project-venv");
    // the virtual environment itself is never committed
    expect(sh(dir, ["show", "--name-only", "--format=", "HEAD"])).not.toContain(".venv");
  });
});

describe("aihub commit: a hook that stops the commit or the push", () => {
  it("says which check failed, its lines and the three choices; nothing is committed", async () => {
    const { dir } = setup();
    hook(dir, "pre-commit", [`echo "ruff${dots}Failed"`, 'echo "- hook id: ruff"', 'echo "- exit code: 1"', 'echo ""', 'echo "src/a.py:1:1: F401 os imported but unused"', "exit 1"].join("\n"));
    write(dir, "src/a.py", "import os\n");
    const before = sh(dir, ["rev-parse", "HEAD"]);
    const { ctx, errs } = ctxFor(dir, fakeFetch([]).fn);
    expect(await main(COMMIT, ctx)).toBe(1);
    const text = errs.join("\n");
    expect(text).toMatch(/not committed: the pre-commit hook stopped it \(\d+\.\d s\)/);
    expect(text).toContain("failed: ruff (exit 1)");
    expect(text).toContain("ruff: src/a.py:1:1: F401 os imported but unused");
    expect(text).toContain('fix the lines above, then run again: aihub commit --type feat --subject "a"');
    expect(text).toContain('skip only this check: aihub commit --type feat --subject "a" --skip-hooks ruff');
    expect(text).toContain('skip all hooks this once: aihub commit --type feat --subject "a" --no-verify');
    expect(sh(dir, ["rev-parse", "HEAD"])).toBe(before);
    const file = /full output: (.+)$/m.exec(text)?.[1] ?? "";
    expect(existsSync(file) && readFileSync(file, "utf8")).toContain("- hook id: ruff");
  });

  it("a hook with git errors in a worktree: one line says git's GIT_DIR reaches the hook's tests", async () => {
    const { dir } = setup();
    const wt = `${dir}-wt`;
    sh(dir, ["worktree", "add", "-b", "feature/78-wt", wt]);
    hook(dir, "pre-commit", 'echo "tests/test_repo.py:9: fatal: not a git repository (or any of the parent directories): .git" >&2\nexit 1');
    write(wt, "src/a.py", "x = 1\n");
    const { ctx, errs } = ctxFor(wt, fakeFetch([]).fn);
    expect(await main(COMMIT, ctx)).toBe(1);
    expect(errs.join("\n")).toContain("note: this is a git worktree, and git gives its hooks GIT_DIR and GIT_INDEX_FILE");
    // the same failure in the main clone: no such note
    write(dir, "src/a.py", "x = 1\n");
    const main2 = ctxFor(dir, fakeFetch([]).fn);
    expect(await main(COMMIT, main2.ctx)).toBe(1);
    expect(main2.errs.join("\n")).not.toContain("git worktree");
  });

  it("a hook without a table: the error lines it printed", async () => {
    const { dir } = setup();
    hook(dir, "pre-commit", 'echo "collecting tests"\necho "tests/test_a.py:4: AssertionError: expected 2" >&2\nexit 1');
    write(dir, "src/a.py", "x = 1\n");
    const { ctx, errs } = ctxFor(dir, fakeFetch([]).fn);
    expect(await main(COMMIT, ctx)).toBe(1);
    const text = errs.join("\n");
    expect(text).toContain("what the hook said:");
    expect(text).toContain("tests/test_a.py:4: AssertionError: expected 2");
    expect(text).not.toContain("--skip-hooks");
  });

  it("hooks that only reformatted the files get one second try and the commit holds their version", async () => {
    const { dir } = setup();
    hook(
      dir,
      "pre-commit",
      ['if grep -q "x=1" src/a.py; then', '  printf "x = 1\\n" > src/a.py', `  echo "ruff-format${dots}Failed"`, '  echo "- hook id: ruff-format"', '  echo "- files were modified by this hook"', '  echo ""', '  echo "1 file reformatted"', "  exit 1", "fi", "exit 0"].join("\n"),
    );
    write(dir, "src/a.py", "x=1\n");
    const { ctx, lines, errs } = ctxFor(dir, fakeFetch([]).fn);
    expect(await main(COMMIT, ctx)).toBe(0);
    expect(errs).toHaveLength(0);
    expect(lines[lines.length - 1]).toContain("the hooks reformatted 1 file(s); committed on the second try");
    expect(sh(dir, ["show", "HEAD:src/a.py"])).toBe("x = 1");
    expect(sh(dir, ["status", "--porcelain"])).toBe("");
  });

  it("a line-ending fixer that git does not see as a change: staged again and committed in the same call", async () => {
    const { dir } = setup();
    hook(
      dir,
      "pre-commit",
      ["if [ ! -f .git/fixed-once ]; then", "  touch .git/fixed-once", `  echo "mixed line ending${dots}Failed"`, '  echo "- hook id: mixed-line-ending"', '  echo "- exit code: 1"', '  echo ""', '  echo "src/a.py: fixed mixed line endings"', "  exit 1", "fi", "exit 0"].join("\n"),
    );
    write(dir, "src/a.py", "x = 1\n");
    const { ctx, lines, errs } = ctxFor(dir, fakeFetch([]).fn);
    expect(await main(COMMIT, ctx)).toBe(0);
    expect(errs).toHaveLength(0);
    expect(lines[lines.length - 1]).toContain("committed on the second try");
    expect(sh(dir, ["log", "-1", "--format=%s"])).toBe("feat(src): a (AB#77)");
  });

  it("a pre-push hook that fails on files outside the change says so in one line, with push anyway", async () => {
    const { dir } = setup();
    hook(dir, "pre-push", 'echo "src/old.py:1:1: F401 os imported but unused" >&2\nexit 1');
    write(dir, "src/a.py", "x = 1\n");
    const a = ctxFor(dir, fakeFetch([]).fn);
    expect(await main([...COMMIT, "--push"], a.ctx)).toBe(1);
    expect(a.errs.join("\n")).toContain('the hook failed on files outside this change (src/old.py): it was failing before your commits; to push anyway: aihub commit --type feat --subject "a" --push --no-verify');
    // a failure in the changed file itself is not inherited
    hook(dir, "pre-push", 'echo "src/a.py:1:1: F401 os imported but unused" >&2\nexit 1');
    const b = ctxFor(dir, fakeFetch([]).fn);
    expect(await main([...COMMIT, "--push"], b.ctx)).toBe(1);
    expect(b.errs.join("\n")).not.toContain("outside this change");
  });

  it("--skip-hooks passes the ids to the hooks (SKIP) and says so", async () => {
    const { dir } = setup();
    hook(dir, "pre-commit", 'if [ "$SKIP" = "ruff,mypy" ]; then exit 0; fi\necho "ruff failed"\nexit 1');
    write(dir, "src/a.py", "x = 1\n");
    const { ctx, lines } = ctxFor(dir, fakeFetch([]).fn);
    expect(await main([...COMMIT, "--skip-hooks", "ruff,mypy"], ctx)).toBe(0);
    // who asked is not the CLI's to say: it names what was skipped and that the user must hear it
    expect(lines[lines.length - 1]).toContain("(skipped: ruff, mypy: tell the user; only theirs to ask for)");
    expect(lines.join("\n")).not.toContain("at the user's request");
  });

  it("a pre-push hook: the commit stays, the message says so, and the same command again only pushes", async () => {
    const { dir, bare } = setup();
    hook(dir, "pre-push", 'echo "pytest: 2 failed, 40 passed" >&2\nexit 1');
    write(dir, "src/a.py", "x = 1\n");
    const a = ctxFor(dir, fakeFetch([]).fn);
    expect(await main([...COMMIT, "--push"], a.ctx)).toBe(1);
    const text = a.errs.join("\n");
    expect(text).toMatch(/^aihub: committed \w+ on feature\/77-export; not pushed: the pre-push hook stopped it/);
    expect(text).toContain("pytest: 2 failed, 40 passed");
    expect(text).toContain('run again: aihub commit --type feat --subject "a" --push');
    expect(sh(dir, ["log", "-1", "--format=%s"])).toBe("feat(src): a (AB#77)");
    expect(sh(bare, ["branch", "--list", "feature/77-export"])).toBe("");
    // fixed (here: the hook passes now): the same command pushes the commit that is already there
    hook(dir, "pre-push", "exit 0");
    const b = ctxFor(dir, fakeFetch([]).fn);
    expect(await main([...COMMIT, "--push"], b.ctx)).toBe(0);
    expect(b.lines[b.lines.length - 1]).toMatch(/^pushed \w+ on feature\/77-export \(nothing new to commit\)/);
    expect(sh(bare, ["branch", "--list", "feature/77-export"])).toContain("feature/77-export");
  });

  it("--no-verify after a failed push pushes the existing commit without the hook", async () => {
    const { dir, bare } = setup();
    hook(dir, "pre-push", "exit 1");
    write(dir, "src/a.py", "x = 1\n");
    expect(await main([...COMMIT, "--push"], ctxFor(dir, fakeFetch([]).fn).ctx)).toBe(1);
    const b = ctxFor(dir, fakeFetch([]).fn);
    expect(await main([...COMMIT, "--push", "--no-verify"], b.ctx)).toBe(0);
    expect(b.lines[b.lines.length - 1]).toContain("(all hooks skipped with --no-verify: tell the user; only theirs to ask for)");
    expect(sh(bare, ["branch", "--list", "feature/77-export"])).toContain("feature/77-export");
  });
});

describe("aihub commit: Ruff on only the changed Python files, before the commit", () => {
  // a stand-in for ruff in the project's .venv: format rewrites "x=1", check reports a line with BAD
  const stubRuff = (dir: string) => {
    write(dir, ".venv/ruff.js", [
      "const fs = require('fs');",
      "const [cmd, ...rest] = process.argv.slice(2);",
      "const files = rest.filter((a) => a.endsWith('.py'));",
      "fs.appendFileSync('.git/ruff-calls.txt', cmd + ' ' + files.join(' ') + '\\n');",
      "if (cmd === 'format') { let n = 0; for (const f of files) { const t = fs.readFileSync(f, 'utf8'); const u = t.replace(/x=1/g, 'x = 1'); if (u !== t) { fs.writeFileSync(f, u); n++; } } console.log(n + ' files reformatted'); process.exit(0); }",
      "const bad = files.filter((f) => fs.readFileSync(f, 'utf8').includes('BAD'));",
      "for (const f of bad) console.log(f + ':1:1: E999 something ruff cannot fix');",
      "process.exit(bad.length ? 1 : 0);",
    ].join("\n"));
    write(dir, ".venv/bin/ruff", '#!/bin/sh\nexec node "$(dirname "$0")/../ruff.js" "$@"\n');
    chmodSync(join(dir, ".venv", "bin", "ruff"), 0o755);
    write(dir, ".venv/Scripts/ruff.cmd", '@node "%~dp0../ruff.js" %*\n');
  };
  const calls = (dir: string) => (existsSync(join(dir, ".git", "ruff-calls.txt")) ? readFileSync(join(dir, ".git", "ruff-calls.txt"), "utf8").trim().split(/\r?\n/) : []);

  it("formats and fixes only the changed files, stages them again in the same round; what it cannot fix stops the commit", async () => {
    const { dir } = setup();
    stubRuff(dir);
    write(dir, "pyproject.toml", "[tool.ruff]\nline-length = 120\n");
    write(dir, ".pre-commit-config.yaml", "repos:\n  - repo: https://github.com/astral-sh/ruff-pre-commit\n    hooks:\n      - id: ruff\n      - id: ruff-format\n");
    write(dir, "src/untouched.py", "y=2\n");
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-m", "chore: ruff settings"]);
    write(dir, "src/a.py", "x=1\n");
    const a = ctxFor(dir, fakeFetch([]).fn);
    expect(await main(COMMIT, a.ctx)).toBe(0);
    expect(a.lines.join("\n")).toContain("ruff on 1 changed Python file(s) (check and format): 1 reformatted, clean; 1 file(s) staged again");
    expect(calls(dir)).toEqual(["format src/a.py", "check src/a.py"]);
    expect(sh(dir, ["show", "HEAD:src/a.py"]).trim()).toBe("x = 1");
    expect(sh(dir, ["status", "--porcelain"]).trim()).toBe("");

    write(dir, "src/b.py", "BAD = 1\n");
    const before = sh(dir, ["rev-parse", "HEAD"]);
    const b = ctxFor(dir, fakeFetch([]).fn);
    expect(await main(COMMIT, b.ctx)).toBe(1);
    const said = b.errs.join("\n");
    expect(said).toContain("not committed: ruff found 1 problem(s) it cannot fix in the changed Python files");
    expect(said).toContain("- src/b.py:1:1: E999 something ruff cannot fix");
    expect(said).toContain('--skip-hooks ruff');
    expect(sh(dir, ["rev-parse", "HEAD"])).toBe(before);
    // the user's choice: commit anyway
    const c = ctxFor(dir, fakeFetch([]).fn);
    expect(await main([...COMMIT, "--skip-hooks", "ruff"], c.ctx)).toBe(0);
  });

  it("a repository that does not use Ruff: not run; one with Ruff settings: check and format, like the pipeline step", async () => {
    const { dir } = setup();
    stubRuff(dir);
    write(dir, "src/a.py", "x=1\n");
    expect(await main(COMMIT, ctxFor(dir, fakeFetch([]).fn).ctx)).toBe(0);
    expect(calls(dir)).toEqual([]);
    write(dir, "ruff.toml", "line-length = 120\n");
    write(dir, "src/a.py", "x=1\nz=3\n");
    const r = ctxFor(dir, fakeFetch([]).fn);
    expect(await main(COMMIT, r.ctx)).toBe(0);
    expect(calls(dir)).toEqual(["format src/a.py", "check src/a.py"]);
    expect(sh(dir, ["show", "HEAD:src/a.py"])).toContain("x = 1");
  });
});
