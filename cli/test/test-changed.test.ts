import { chmodSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { main } from "../src/router.js";
import { commandsFor, missingModuleErrors, planTests, testChanged } from "../src/lib/testChanged.js";
import { skipFor } from "../src/lib/testSkipHere.js";
import { ctxFor, fakeFetch, makeRepo, sh, write } from "./helpers.js";

const ALL = [
  "src/orders/discount.py",
  "src/orders/export.py",
  "src/orders/__init__.py",
  "src/billing/tax.py",
  "tests/unit/orders/test_discount.py",
  "tests/unit/test_export_flow.py",
  "tests/unit/billing/tax_test.py",
  "tests/robot/orders.robot",
  "web/src/cart.ts",
  "web/src/cart.test.ts",
  "web/src/price.ts",
  "web/tests/checkout.spec.ts",
  "README.md",
];
const CONTENT: Record<string, string> = {
  "tests/unit/test_export_flow.py": "from orders import export\n\ndef test_flow():\n    assert export\n",
  "web/tests/checkout.spec.ts": "import { price } from '../src/price';\n",
};
const read = (rel: string) => CONTENT[rel] ?? "";

describe("planTests heuristics", () => {
  it("Python: test_<module>.py, <module>_test.py and tests that import the module", () => {
    const p = planTests(".", ["src/orders/discount.py", "src/orders/export.py", "src/billing/tax.py"], ALL, {}, read);
    expect(p.tests.map((t) => t.file)).toEqual(["tests/unit/billing/tax_test.py", "tests/unit/orders/test_discount.py", "tests/unit/test_export_flow.py"]);
    expect(p.tests.find((t) => t.file.endsWith("test_export_flow.py"))!.for).toEqual(["src/orders/export.py"]);
    expect(p.commands).toEqual(["python -m pytest tests/unit/billing/tax_test.py tests/unit/orders/test_discount.py tests/unit/test_export_flow.py"]);
    expect(p.unmapped).toEqual([]);
  });

  it("JS/TS: <name>.test.ts next to the file, and specs that import it", () => {
    const p = planTests(".", ["web/src/cart.ts", "web/src/price.ts"], ALL, {}, read);
    expect(p.tests.map((t) => t.file)).toEqual(["web/src/cart.test.ts", "web/tests/checkout.spec.ts"]);
    expect(p.commands).toEqual(["npx vitest run web/src/cart.test.ts web/tests/checkout.spec.ts"]);
  });

  it("a changed test file runs itself; Python code is never matched to JS tests", () => {
    const p = planTests(".", ["tests/unit/orders/test_discount.py", "src/orders/__init__.py"], ALL, {}, read);
    expect(p.tests.map((t) => t.file)).toEqual(["tests/unit/orders/test_discount.py", "tests/unit/test_export_flow.py"]);
  });

  it("code without a test is reported, docs and config are ignored, nothing falls back to the whole suite", () => {
    const all = [...ALL, "src/orders/new_thing.py"];
    const p = planTests(".", ["src/orders/new_thing.py", "README.md"], all, {}, read);
    expect(p.tests).toEqual([]);
    expect(p.unmapped).toEqual(["src/orders/new_thing.py"]);
    expect(p.commands).toEqual([]);
  });

  it("a changed YAML, JSON or SQL file runs the tests that name it (its validator test); one nobody names runs nothing", () => {
    const all = [...ALL, "jobs/orders.yaml", "jobs/billing.yaml", "tests/unit/test_jobs_yaml.py"];
    const rd = (rel: string) => (rel === "tests/unit/test_jobs_yaml.py" ? 'load("jobs/orders.yaml")\n' : read(rel));
    const p = planTests(".", ["jobs/orders.yaml", "jobs/billing.yaml"], all, {}, rd);
    expect(p.tests).toEqual([{ file: "tests/unit/test_jobs_yaml.py", for: ["jobs/orders.yaml"] }]);
    expect(p.unmapped).toEqual([]);
    // a shared file named by more than 3 test files: none chosen locally (the pipeline runs them), said once
    const many = ["a", "b", "c", "d"].map((n) => `tests/unit/test_${n}.py`);
    const wide = planTests(".", ["pipelines/deploy.yml"], [...many, "pipelines/deploy.yml"], {}, () => 'PIPELINE = "pipelines/deploy.yml"\n');
    expect(wide.tests).toEqual([]);
    expect(wide.wide).toEqual([{ file: "pipelines/deploy.yml", tests: 4 }]);
    // the path wins over the bare name: one test loads jobs/orders.yaml, another only a different orders.yaml
    const texts: Record<string, string> = { "tests/unit/test_jobs.py": 'load("jobs/orders.yaml")\n', "tests/unit/test_other.py": 'load("other/orders.yaml")\n' };
    const byPath = planTests(".", ["jobs/orders.yaml"], [...Object.keys(texts), "jobs/orders.yaml"], {}, (rel) => texts[rel] ?? "");
    expect(byPath.tests.map((t) => t.file)).toEqual(["tests/unit/test_jobs.py"]);
  });

  it("a package's __init__.py runs only the tests that import the package itself; a test folder's __init__.py runs nothing", () => {
    const all = ["scripts/__init__.py", "scripts/functions/a.py", "tests/__init__.py", "tests/unit/__init__.py", "tests/unit/test_a.py", "tests/test_pkg.py"];
    const texts: Record<string, string> = { "tests/unit/test_a.py": "from scripts.functions.a import x\n", "tests/test_pkg.py": "from scripts import settings\n" };
    const p = planTests(".", ["scripts/__init__.py", "tests/__init__.py", "tests/unit/__init__.py"], all, {}, (rel) => texts[rel] ?? "");
    expect(p.tests).toEqual([{ file: "tests/test_pkg.py", for: ["scripts/__init__.py"] }]);
    expect(p.unmapped).toEqual([]);
  });

  it("team.yaml tests.map and tests.command win: a Robot suite for a flow, a custom command", () => {
    const p = planTests(".", ["src/orders/new_thing.py"], [...ALL, "src/orders/new_thing.py"], { command: "python -m pytest -q {tests}", map: [{ source: "src/orders/**", tests: ["tests/robot/*.robot"] }] }, read);
    expect(p.tests.map((t) => t.file)).toEqual(["tests/robot/orders.robot"]);
    expect(p.commands).toEqual(["python -m pytest -q tests/robot/orders.robot"]);
  });

  it("quotes paths with spaces", () => {
    expect(commandsFor(["tests/my tests/test_a.py"])).toEqual(['python -m pytest "tests/my tests/test_a.py"']);
    expect(commandsFor([])).toEqual([]);
  });
});

function repo(team = "repositories:\n  - name: test-repo\n    defaultTarget: main\n") {
  const { dir } = makeRepo();
  write(dir, ".agents/skills/_shared/references/team.yaml", team);
  write(dir, "src/orders/discount.py", "def d(): return 1\n");
  write(dir, "src/orders/other.py", "def o(): return 1\n");
  write(dir, "tests/unit/test_discount.py", "from src.orders import discount\n");
  write(dir, "tests/unit/test_other.py", "from src.orders import other\n");
  sh(dir, ["add", "."]);
  sh(dir, ["commit", "-m", "base"]);
  sh(dir, ["push", "origin", "main"]);
  sh(dir, ["checkout", "-b", "feature/5-x"]);
  return dir;
}

async function run(dir: string, args: string[]) {
  const { ctx, lines, errs } = ctxFor(dir, fakeFetch([]).fn);
  const code = await main(["test", ...args], ctx);
  return { code, out: lines.join("\n"), errs };
}

describe("a test file that needs a package this PC does not have", () => {
  const COLLECT = "ERROR tests/unit/test_discount.py - ModuleNotFoundError: No module named 'fabric_cicd'\n!!! Interrupted: 1 error during collection !!!\n";
  it("is named and left out; the other tests run and pass; any other failure stays a failure", () => {
    expect(missingModuleErrors(COLLECT)).toEqual({ files: ["tests/unit/test_discount.py"], modules: ["fabric_cicd"] });
    expect(missingModuleErrors(`${COLLECT}FAILED tests/unit/test_other.py::test_x - assert 1 == 2\n`)).toBeUndefined();
    expect(missingModuleErrors("ERROR tests/unit/test_a.py - fixture 'db' not found\nNo module named 'fabric_cicd'\n")).toBeUndefined();
    expect(missingModuleErrors("FAILED tests/x.py::t - AssertionError")).toBeUndefined();

    const dir = repo();
    write(dir, "src/orders/discount.py", "def d(): return 2\n");
    sh(dir, ["commit", "-am", "feat: change discount"]);
    const { ctx } = ctxFor(dir, fakeFetch([]).fn);
    const ran: string[] = [];
    const out = testChanged(ctx, { base: "main", run: true }, (c) => {
      ran.push(c);
      return c.includes("--continue-on-collection-errors")
        ? { code: 1, output: `${COLLECT.replace("!!! Interrupted: 1 error during collection !!!\n", "")}===== 4 passed, 1 error in 0.30s =====\n` }
        : { code: 2, output: COLLECT };
    });
    expect(ran[1]).toContain("--continue-on-collection-errors");
    expect(out).toContain("not run here: tests/unit/test_discount.py: module fabric_cicd is not installed on this PC (pip install fabric-cicd to run it; it cannot be installed here, another Python: aihub test skip-here add fabric_cicd --reason \"<why>\"); the other tests ran");
    expect(out).toContain("changed tests passed");
  });
});

describe("aihub test skip-here: tests that cannot run on this PC", () => {
  it("a module the test imports, or a path, is left out of the local run with one line; the rest runs; remove brings it back", async () => {
    const dir = repo();
    write(dir, "tests/unit/test_discount.py", "from fabric_cicd import publish_all_items\nfrom src.orders import discount\n");
    write(dir, "tests/unit/test_discount_more.py", "from src.orders import discount\n");
    write(dir, "src/orders/discount.py", "def d(): return 2\n");
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-m", "feat: change discount"]);
    const { ctx, lines } = ctxFor(dir, fakeFetch([]).fn);
    expect(await main(["test", "skip-here", "add", "fabric_cicd", "--reason", "fabric_cicd needs another Python here"], ctx)).toBe(0);
    expect(lines.at(-1)).toContain("fabric_cicd  (fabric_cicd needs another Python here)");
    lines.length = 0;
    expect(await main(["test", "changed"], ctx)).toBe(0);
    const out = lines.join("\n");
    expect(out).toContain("skipped on this PC (aihub test skip-here; the pipeline runs them): tests/unit/test_discount.py (fabric_cicd needs another Python here)");
    expect(out).toContain("command: python -m pytest tests/unit/test_discount_more.py");
    expect(out).not.toMatch(/command: .*tests\/unit\/test_discount\.py/);
    lines.length = 0;
    expect(await main(["test", "skip-here", "remove", "fabric_cicd"], ctx)).toBe(0);
    expect(lines.at(-1)).toBe("nothing is skipped on this PC");
  });

  it("a path or glob matches test files; a module matches only real imports", () => {
    const rules = [{ pattern: "tests/unit/test_deploy*.py", reason: "" }, { pattern: "fabric_cicd", reason: "py" }];
    expect(skipFor("tests/unit/test_deploy_all.py", "", rules)?.pattern).toBe("tests/unit/test_deploy*.py");
    expect(skipFor("tests/unit/test_x.py", "import fabric_cicd.constants\n", rules)?.pattern).toBe("fabric_cicd");
    expect(skipFor("tests/unit/test_x.py", "# no fabric_cicd here\nimport os\n", rules)).toBeUndefined();
  });
});

describe("aihub test changed", () => {
  it("lists the tests of what the branch changed (committed, uncommitted and untracked) and not the rest", async () => {
    const dir = repo();
    write(dir, "src/orders/discount.py", "def d(): return 2\n");
    sh(dir, ["commit", "-am", "feat: change discount"]);
    write(dir, "src/orders/brand_new.py", "x = 1\n");
    const r = await run(dir, ["changed"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("changed vs main");
    expect(r.out).toContain("tests/unit/test_discount.py  (for src/orders/discount.py)");
    expect(r.out).not.toContain("test_other.py");
    expect(r.out).toContain("command: python -m pytest tests/unit/test_discount.py");
    expect(r.out).toContain("no test found for: src/orders/brand_new.py");
  });

  it("without a target in team.yaml the base is the branch point (staging), not main: only this branch's own change", async () => {
    const dir = repo("repositories:\n  - name: test-repo\n");
    sh(dir, ["checkout", "-b", "staging", "main"]);
    write(dir, "src/orders/other.py", "def o(): return 2\n");
    sh(dir, ["commit", "-am", "feat: other on staging"]);
    sh(dir, ["push", "origin", "staging"]);
    sh(dir, ["checkout", "-b", "feature/6-y", "origin/staging"]);
    write(dir, "src/orders/discount.py", "def d(): return 3\n");
    sh(dir, ["commit", "-am", "feat: change discount"]);
    const r = await run(dir, ["changed", "--json"]);
    const j = JSON.parse(r.out);
    expect(j.baseRef).toBe("staging");
    expect(j.tests.map((t: any) => t.file)).toEqual(["tests/unit/test_discount.py"]);
  });

  it("a branch cut from another feature branch: one note with the facts (its commits, the base it looks like), the plan still runs", async () => {
    const dir = repo();
    sh(dir, ["checkout", "-b", "feature/7-other", "main"]);
    for (const n of [1, 2, 3, 4]) {
      write(dir, "src/orders/other.py", `def o(): return ${n + 10}\n`);
      sh(dir, ["commit", "-am", `feat: other ${n}`]);
    }
    sh(dir, ["push", "origin", "feature/7-other"]);
    sh(dir, ["checkout", "-b", "feature/8-mine"]);
    write(dir, "src/orders/discount.py", "def d(): return 4\n");
    sh(dir, ["commit", "-am", "feat: change discount"]);
    const r = await run(dir, ["changed"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("note: 4 of the 5 commits on this branch come from origin/feature/7-other, not from this work; the base looks like feature/7-other instead of main");
    expect(r.out).toContain("tests/unit/test_discount.py");
    // only this work's own change chooses the tests: the other feature's module is not tested here
    expect(r.out).toContain("tests chosen for this work only: the 1 file(s) changed since origin/feature/7-other");
    expect(r.out).not.toContain("tests/unit/test_other.py");
  });

  it("--json and --base", async () => {
    const dir = repo();
    write(dir, "src/orders/other.py", "def o(): return 3\n");
    const r = await run(dir, ["changed", "--json", "--base", "main"]);
    const j = JSON.parse(r.out);
    expect(j.tests.map((t: any) => t.file)).toEqual(["tests/unit/test_other.py"]);
    expect(j.ran).toBe(false);
  });

  it("--run executes only the mapped command and fails when it fails", async () => {
    const dir = repo("repositories:\n  - name: test-repo\n    defaultTarget: main\ntests:\n  command: \"node check.js {tests}\"\n");
    write(dir, "check.js", "process.exit(process.argv.length > 2 ? 3 : 0);\n");
    write(dir, "src/orders/other.py", "def o(): return 3\n");
    const { ctx, lines } = ctxFor(dir, fakeFetch([]).fn);
    await expect(main(["test", "changed", "--run"], ctx)).resolves.toBe(1);
    expect(lines.join("\n")).toContain("running: node check.js tests/unit/test_other.py");
  });

  it("nothing mapped: prints that nothing runs locally and --run runs nothing", async () => {
    const dir = repo();
    write(dir, "README.md", "# docs\n");
    const r = await run(dir, ["changed", "--run"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("no test belongs to these 1 changed file(s): run no tests now, and never the whole suite (the pipeline runs it)");
  });

  it("one changed module runs only its own tests, never the whole suite; a pre-commit hook that runs tests is named", async () => {
    const dir = repo();
    write(dir, ".pre-commit-config.yaml", "repos:\n  - repo: local\n    hooks:\n      - id: tests\n        entry: python -m pytest -q\n");
    write(dir, "src/orders/discount.py", "def d(): return 5\n");
    const r = await run(dir, ["changed"]);
    expect(r.out).toContain("command: python -m pytest tests/unit/test_discount.py");
    expect(r.out).not.toMatch(/whole suite/);
    expect(r.out).toContain("note: the repository's pre-commit hook runs tests itself (.pre-commit-config.yaml)");
  });

  it("team.yaml tests.wholeSuite: the whole suite once per commit, only before a PR to a branch in beforePrTo", async () => {
    const team = 'repositories:\n  - name: test-repo\n    defaultTarget: main\ntests:\n  command: "node ok.js {tests}"\n  wholeSuite:\n    command: "node ok.js all"\n    beforePrTo: [main]\n';
    const dir = repo(team);
    write(dir, "ok.js", "process.exit(0);\n");
    write(dir, "src/orders/other.py", "def o(): return 4\n");
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-m", "feat: other"]);
    const first = await run(dir, ["changed", "--run"]);
    expect(first.code).toBe(0);
    expect(first.out).toContain("whole suite (team.yaml tests.wholeSuite, before a PR to main): once on this commit: node ok.js all");
    expect(first.out).toContain("running: node ok.js all");
    const again = await run(dir, ["changed", "--run"]);
    expect(again.out).toContain("already passed on this commit, not again");
    expect(again.out).not.toContain("running: node ok.js all");
    // work that targets another branch: no whole suite
    const other = await run(dir, ["changed", "--base", "feature/5-x"]);
    expect(other.out).not.toMatch(/whole suite \(team/);
  });

  it("after a change to docs only (markdown) the tests that passed are not run again; a code change runs them; --branch takes the whole branch", async () => {
    const team = 'repositories:\n  - name: test-repo\n    defaultTarget: main\ntests:\n  command: "node ok.js {tests}"\n';
    const dir = repo(team);
    write(dir, "ok.js", "process.exit(0);\n");
    write(dir, "src/orders/other.py", "def o(): return 4\n");
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-m", "feat: other"]);
    expect((await run(dir, ["changed", "--run"])).out).toContain("running: node ok.js tests/unit/test_other.py");
    write(dir, "README.md", "# Orders\n\nHow to run.\n");
    write(dir, "docs/handleiding.md", "Stap 1\n");
    const docs = await run(dir, ["changed", "--run"]);
    // only what changed since the green run counts: two docs, no test belongs to them
    expect(docs.out).toMatch(/only what changed since the last green run here \(\d\d:\d\d UTC, \w{7}\): 2 file\(s\); the whole branch: --branch/);
    expect(docs.out).toContain("no test belongs to these 2 changed file(s)");
    expect(docs.out).not.toContain("running:");
    // the whole branch: the same tests, and they passed on this work already (only docs changed since)
    expect((await run(dir, ["changed", "--run", "--branch"])).out).toMatch(/not run again: since these tests passed \(\w{7}\) only docs changed \(README\.md, docs\/handleiding\.md\)/);
    write(dir, "src/orders/other.py", "def o(): return 5\n");
    expect((await run(dir, ["changed", "--run"])).out).toContain("running: node ok.js tests/unit/test_other.py");
  });

  it("the same work that passed is not run again; the plan is printed before the run", async () => {
    const dir = repo('repositories:\n  - name: test-repo\n    defaultTarget: main\ntests:\n  command: "node ok.js {tests}"\n');
    write(dir, "ok.js", "process.exit(0);\n");
    write(dir, "src/orders/other.py", "def o(): return 6\n");
    const { ctx, lines } = ctxFor(dir, fakeFetch([]).fn);
    expect(await main(["test", "changed", "--run"], ctx)).toBe(0);
    expect(lines.findIndex((l) => l.startsWith("tests to run (1):"))).toBeLessThan(lines.findIndex((l) => l.startsWith("running:")));
    const again = await run(dir, ["changed", "--run"]);
    expect(again.out).toMatch(/not run again: nothing changed since these tests passed \(\d\d:\d\d UTC\)/);
    expect(again.out).not.toContain("running:");
    write(dir, "src/orders/other.py", "def o(): return 7\n");
    expect((await run(dir, ["changed", "--run"])).out).toContain("running: node ok.js tests/unit/test_other.py");
  });

  it("a selection of more than half of the suite does not run without --all", async () => {
    const dir = repo('repositories:\n  - name: test-repo\n    defaultTarget: main\ntests:\n  command: "node ok.js {tests}"\n');
    write(dir, "ok.js", "process.exit(0);\n");
    write(dir, "src/orders/shared.py", "X = 1\n");
    for (let i = 0; i < 20; i++) write(dir, `tests/unit/test_flow${i}.py`, "from src.orders import shared\n");
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-m", "feat: flows"]);
    sh(dir, ["push", "origin", "HEAD:main"]);
    write(dir, "src/orders/shared.py", "X = 2\n");
    const r = await run(dir, ["changed", "--run"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("not run: 20 of the 22 test files (more than half of the suite) belong to these changes; the pipeline runs them. Only when the user asks: --all");
    expect(r.out).not.toContain("running:");
    expect((await run(dir, ["changed", "--run", "--all"])).out).toContain("running: node ok.js");
  });

  it("aihub commit --push skips the test hook of the push when exactly this work passed aihub test changed", async () => {
    const dir = repo('repositories:\n  - name: test-repo\n    defaultTarget: main\ntests:\n  command: "node ok.js {tests}"\n');
    sh(dir, ["config", "user.name", "Test"]);
    sh(dir, ["config", "user.email", "test@example.invalid"]);
    write(dir, "ok.js", "process.exit(0);\n");
    write(dir, ".pre-commit-config.yaml", "repos:\n  - repo: local\n    hooks:\n      - id: pytest-push\n        name: tests\n        entry: python -m pytest\n        language: system\n        stages: [pre-push]\n");
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-m", "chore: tools"]);
    // the push hook passes only when pre-commit's SKIP holds its test id
    write(dir, ".git/hooks/pre-push", '#!/bin/sh\ncase ",$SKIP," in *,pytest-push,*) exit 0;; esac\necho "pytest: 1 failed" >&2\nexit 1\n');
    chmodSync(join(dir, ".git", "hooks", "pre-push"), 0o755);
    write(dir, "src/orders/other.py", "def o(): return 8\n");
    expect((await run(dir, ["changed", "--run"])).code).toBe(0);
    const { ctx, lines, errs } = ctxFor(dir, fakeFetch([]).fn);
    expect(await main(["commit", "--subject", "other", "--push"], ctx)).toBe(0);
    expect(errs).toEqual([]);
    expect(lines.join("\n")).toMatch(/before the push: the tests of the changed files passed already on this work \(\d\d:\d\d UTC\); push hook tests skipped \(pytest-push\)/);
    // other work: aihub runs its tests first, then the push skips the hook's suite
    write(dir, "src/orders/other.py", "def o(): return 9\n");
    const b = ctxFor(dir, fakeFetch([]).fn);
    expect(await main(["commit", "--subject", "more", "--push"], b.ctx)).toBe(0);
    expect(b.lines.join("\n")).toContain("before the push: 1 test file(s) of the changed files passed");
    // the tests of the changed files fail: not pushed, the push hook is not started
    write(dir, "ok.js", "process.exit(1);\n");
    write(dir, "src/orders/other.py", "def o(): return 10\n");
    const c = ctxFor(dir, fakeFetch([]).fn);
    expect(await main(["commit", "--subject", "broken", "--push"], c.ctx)).toBe(1);
    expect(c.errs.join("\n")).toContain("not pushed: the tests of the changed files failed before the push");
  });

  it("aihub commit --push: the raw test output stays out of the answer; a failure shows only the failing tests and a short tail", async () => {
    const dir = repo('repositories:\n  - name: test-repo\n    defaultTarget: main\ntests:\n  command: "node t.js {tests}"\n');
    sh(dir, ["config", "user.name", "Test"]);
    sh(dir, ["config", "user.email", "test@example.invalid"]);
    write(dir, "t.js", "console.log('RAW collected 3 items'); console.log('RAW tests/unit/test_other.py ...'); console.log('RAW 3 passed in 0.1s');\n");
    write(dir, ".pre-commit-config.yaml", "repos:\n  - repo: local\n    hooks:\n      - id: pytest-push\n        name: tests\n        entry: python -m pytest\n        language: system\n        stages: [pre-push]\n");
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-m", "chore: tools"]);
    write(dir, ".git/hooks/pre-push", '#!/bin/sh\nexit 0\n');
    chmodSync(join(dir, ".git", "hooks", "pre-push"), 0o755);
    const written: string[] = [];
    const out = vi.spyOn(process.stdout, "write").mockImplementation((s: any) => (written.push(String(s)), true));
    const err = vi.spyOn(process.stderr, "write").mockImplementation((s: any) => (written.push(String(s)), true));
    try {
      write(dir, "src/orders/other.py", "def o(): return 11\n");
      const a = ctxFor(dir, fakeFetch([]).fn);
      expect(await main(["commit", "--subject", "other", "--push"], a.ctx)).toBe(0);
      expect([...written, ...a.lines, ...a.errs].join("\n")).not.toContain("RAW");
      expect(a.lines.join("\n")).toContain("before the push: 1 test file(s) of the changed files passed");
      // failing: the failing test and the last lines, not the whole run
      const noise = Array.from({ length: 30 }, (_, i) => `console.log('RAW line ${i}');`).join(" ");
      write(dir, "t.js", `${noise} console.log('FAILED tests/unit/test_other.py::test_o - assert 11 == 12'); console.log('== 1 failed in 0.2s =='); process.exit(1);\n`);
      write(dir, "src/orders/other.py", "def o(): return 12\n");
      const b = ctxFor(dir, fakeFetch([]).fn);
      expect(await main(["commit", "--subject", "broken", "--push"], b.ctx)).toBe(1);
      const said = b.errs.join("\n");
      expect(said).toContain("failing tests:\n  FAILED tests/unit/test_other.py::test_o - assert 11 == 12");
      expect(said).toContain("== 1 failed in 0.2s ==");
      expect(said).toContain("not pushed: the tests of the changed files failed before the push");
      expect(said).not.toContain("RAW line 0");
      expect(written.join("")).not.toContain("RAW");
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });

  it("aihub commit --push: only the tests of the changed files run, the lint hook of the push still runs, the suite hook is skipped", async () => {
    const dir = repo('repositories:\n  - name: test-repo\n    defaultTarget: main\ntests:\n  command: "node rec.js {tests}"\n');
    sh(dir, ["config", "user.name", "Test"]);
    sh(dir, ["config", "user.email", "test@example.invalid"]);
    write(dir, "rec.js", "require('fs').appendFileSync('.git/ran-tests.txt', process.argv.slice(2).join(' ') + '\\n');\n");
    write(dir, ".pre-commit-config.yaml", "repos:\n  - repo: local\n    hooks:\n      - id: lint-check\n        name: lint\n        entry: ruff check\n        language: system\n        stages: [pre-push]\n      - id: pytest-all\n        name: whole suite\n        entry: python -m pytest tests\n        language: system\n        pass_filenames: false\n        stages: [pre-push]\n");
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-m", "chore: tools"]);
    // stands in for pre-commit: each hook id runs unless SKIP holds it
    write(dir, ".git/hooks/pre-push", '#!/bin/sh\nfor id in lint-check pytest-all; do\n  case ",$SKIP," in *,$id,*) continue;; esac\n  echo $id >> .git/ran-hooks.txt\ndone\nexit 0\n');
    chmodSync(join(dir, ".git", "hooks", "pre-push"), 0o755);
    write(dir, "src/orders/other.py", "def o(): return 10\n");
    const { ctx, lines, errs } = ctxFor(dir, fakeFetch([]).fn);
    expect(await main(["commit", "--subject", "other", "--push"], ctx)).toBe(0);
    expect(errs).toEqual([]);
    expect(lines.join("\n")).toContain("before the push: 1 test file(s) of the changed files passed");
    expect(lines.join("\n")).toContain("push hook tests skipped (pytest-all), the other hooks run; the whole suite runs in CI");
    expect(readFileSync(join(dir, ".git", "ran-tests.txt"), "utf8").trim()).toBe("tests/unit/test_other.py");
    expect(readFileSync(join(dir, ".git", "ran-hooks.txt"), "utf8").trim()).toBe("lint-check");
  });

  it("only the test functions that touch the change: a fix in one function, a changed test, a changed fixture; a same-named module elsewhere is no match", async () => {
    const dir = repo();
    write(dir, "src/orders/discount.py", "def big(total):\n    return total * 0.9\n\n\ndef small(total):\n    return total\n");
    write(dir, "tests/unit/test_discount.py", "from src.orders.discount import big, small\n\n\ndef test_big():\n    assert big(200) == 180\n\n\ndef test_small():\n    assert small(50) == 50\n\n\nclass TestBoth:\n    def test_both(self, amount):\n        assert big(amount) > small(1)\n");
    write(dir, "tests/unit/test_uses_small.py", "from src.orders.discount import small\n\n\ndef test_small_only():\n    assert small(1) == 1\n");
    write(dir, "tests/conftest.py", "import pytest\n\n\n@pytest.fixture\ndef amount():\n    return 200\n");
    write(dir, "src/billing/discount.py", "def other():\n    return 1\n");
    write(dir, "tests/unit/test_billing.py", "from src.billing.discount import other\n\n\ndef test_other():\n    assert other() == 1\n");
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-m", "more"]);
    sh(dir, ["push", "origin", "HEAD:main"]);
    const plan = async () => JSON.parse((await run(dir, ["changed", "--json", "--base", "main"])).out) as { tests: { file: string; only?: string[] }[]; commands: string[]; unmapped: string[] };

    write(dir, "src/orders/discount.py", "def big(total):\n    return round(total * 0.9, 2)\n\n\ndef small(total):\n    return total\n");
    let p = await plan();
    expect(p.tests).toEqual([{ file: "tests/unit/test_discount.py", for: ["src/orders/discount.py"], only: ["tests/unit/test_discount.py::TestBoth::test_both", "tests/unit/test_discount.py::test_big"] }]);
    expect(p.commands).toEqual(["python -m pytest tests/unit/test_discount.py::TestBoth::test_both tests/unit/test_discount.py::test_big"]);
    expect((await run(dir, ["changed", "--base", "main"])).out).toContain("tests to run (1 file(s), 2 test(s) picked by the changed functions):\n  tests/unit/test_discount.py -> TestBoth::test_both, test_big");
    sh(dir, ["checkout", "--", "."]);

    write(dir, "tests/unit/test_uses_small.py", "from src.orders.discount import small\n\n\ndef test_small_only():\n    assert small(2) == 2\n");
    expect((await plan()).tests).toEqual([{ file: "tests/unit/test_uses_small.py", for: ["tests/unit/test_uses_small.py"], only: ["tests/unit/test_uses_small.py::test_small_only"] }]);
    sh(dir, ["checkout", "--", "."]);

    write(dir, "tests/conftest.py", "import pytest\n\n\n@pytest.fixture\ndef amount():\n    return 300\n");
    expect((await plan()).tests).toEqual([{ file: "tests/unit/test_discount.py", for: ["tests/conftest.py"], only: ["tests/unit/test_discount.py::TestBoth::test_both"] }]);
    sh(dir, ["checkout", "--", "."]);

    // src/billing/discount.py: test_discount.py has its name but tests src/orders/discount.py; nothing names `other` there
    write(dir, "src/billing/discount.py", "def other():\n    return 2\n");
    p = await plan();
    expect(p.tests).toEqual([{ file: "tests/unit/test_billing.py", for: ["src/billing/discount.py"], only: ["tests/unit/test_billing.py::test_other"] }]);
    sh(dir, ["checkout", "--", "."]);

    // --wide: whole test files
    write(dir, "src/orders/discount.py", "def big(total):\n    return round(total * 0.9, 2)\n\n\ndef small(total):\n    return total\n");
    expect(JSON.parse((await run(dir, ["changed", "--json", "--base", "main", "--wide"])).out).tests).toEqual([{ file: "tests/unit/test_discount.py", for: ["src/orders/discount.py"] }, { file: "tests/unit/test_uses_small.py", for: ["src/orders/discount.py"] }]);
    sh(dir, ["checkout", "--", "."]);

    // a change at module level (an import) may touch every user: the whole file, never narrowed
    write(dir, "src/orders/discount.py", "import math\n\n\ndef big(total):\n    return total * 0.9\n\n\ndef small(total):\n    return total\n");
    p = await plan();
    expect(p.tests.map((t) => [t.file, t.only])).toEqual([["tests/unit/test_discount.py", undefined], ["tests/unit/test_uses_small.py", undefined]]);
  });

  it("a test hook named as one (unit-tests: make test) on the commit is skipped after aihub ran only the changed tests", async () => {
    const dir = repo('repositories:\n  - name: test-repo\n    defaultTarget: main\ntests:\n  command: "node rec.js {tests}"\n');
    sh(dir, ["config", "user.name", "Test"]);
    sh(dir, ["config", "user.email", "test@example.invalid"]);
    write(dir, "rec.js", "require('fs').appendFileSync('.git/ran-tests.txt', process.argv.slice(2).join(' ') + '\\n');\n");
    write(dir, ".pre-commit-config.yaml", "repos:\n  - repo: local\n    hooks:\n      - id: ruff\n        entry: ruff check\n        language: system\n      - id: unit-tests\n        name: unit tests\n        entry: make test\n        language: system\n        pass_filenames: false\n");
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-m", "chore: tools"]);
    write(dir, ".git/hooks/pre-commit", '#!/bin/sh\nfor id in ruff unit-tests; do\n  case ",$SKIP," in *,$id,*) continue;; esac\n  echo $id >> .git/ran-hooks.txt\ndone\nexit 0\n');
    chmodSync(join(dir, ".git", "hooks", "pre-commit"), 0o755);
    write(dir, "src/orders/other.py", "def o(): return 10\n");
    const { ctx, lines, errs } = ctxFor(dir, fakeFetch([]).fn);
    expect(await main(["commit", "--subject", "other"], ctx)).toBe(0);
    expect(errs).toEqual([]);
    expect(lines.join("\n")).toContain("before the commit: 1 test file(s) of the changed files passed");
    expect(lines.join("\n")).toContain("commit hook tests skipped (unit-tests), the other hooks run; the whole suite runs in CI");
    expect(readFileSync(join(dir, ".git", "ran-tests.txt"), "utf8").trim()).toBe("tests/unit/test_other.py");
    expect(readFileSync(join(dir, ".git", "ran-hooks.txt"), "utf8").trim()).toBe("ruff");
  });

  it("usage", async () => {
    const dir = repo();
    expect((await run(dir, ["--help"])).out).toContain("aihub test changed");
    expect((await run(dir, ["nope"])).code).toBe(1);
  });
});
