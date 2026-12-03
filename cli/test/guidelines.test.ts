import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { commands, main } from "../src/router.js";
import { addedLines, applyToOf, codeRulesSettings, collectGuidelines, formatGuidelines, globMatches, guidelinesSettings, lintGuidelines, parseLinterOutput, RULES_BUDGET_CHARS, rulesOf } from "../src/lib/guidelines.js";
import { ctxFor, fakeFetch, makeRepo, sh, tmp, write } from "./helpers.js";

vi.setConfig({ testTimeout: 30_000 });

/** A repository with rules in every place an agent reads them. */
function world() {
  const { dir } = makeRepo();
  for (const [k, v] of [["user.name", "Test"], ["user.email", "test@example.com"], ["commit.gpgsign", "false"], ["core.autocrlf", "false"]]) sh(dir, ["config", k, v]);
  write(dir, "AGENTS.md", "# Repository rules\n\n- Write docstrings in English.\n- Never log secrets.\n\n```\n- not a rule (code)\n```\n");
  write(dir, "src/etl/AGENTS.md", "# ETL rules\n\n- Use snake_case for column names.\n- Never log secrets.\n");
  write(dir, "CLAUDE.md", "- Keep functions under 40 lines.\n");
  write(dir, ".github/copilot-instructions.md", "Prefer small pull requests.\n");
  write(dir, ".github/instructions/sql.instructions.md", '---\napplyTo: "**/*.sql"\n---\n- Uppercase SQL keywords.\n');
  write(dir, ".github/instructions/python.instructions.md", '---\napplyTo: "**/*.py,scripts/**"\n---\n- Type hints on public functions.\n');
  write(dir, "docs/team-guide.md", "# Team guide\n\n1. Name tests test_<what>.\n");
  write(dir, ".agents/skills/_shared/references/team.yaml", "guidelines:\n  - docs/team-guide.md\n");
  write(dir, "src/etl/orders.py", "def export():\n    return 1\n");
  write(dir, "src/etl/orders.sql", "select 1\n");
  sh(dir, ["add", "."]);
  sh(dir, ["commit", "-q", "-m", "rules"]);
  sh(dir, ["push", "-q", "origin", "main"]);
  sh(dir, ["fetch", "-q", "origin"]);
  return dir;
}

describe("aihub guidelines show: the rules for the files you are about to change", () => {
  it("nested AGENTS.md first, the higher ones add, CLAUDE.md, copilot instructions, applyTo globs and team.yaml files; de-duplicated with the source", () => {
    const dir = world();
    const r = collectGuidelines(dir, ["src/etl/orders.py"]);
    expect(r.sources.map((s) => s.path)).toEqual([
      "src/etl/AGENTS.md",
      "AGENTS.md",
      "CLAUDE.md",
      ".github/copilot-instructions.md",
      ".github/instructions/python.instructions.md",
      "docs/team-guide.md",
    ]);
    const texts = r.rules.map((x) => x.text);
    expect(texts).toEqual([
      "Use snake_case for column names.",
      "Never log secrets.",
      "Write docstrings in English.",
      "Keep functions under 40 lines.",
      "Prefer small pull requests.",
      "Type hints on public functions.",
      "Name tests test_<what>.",
    ]);
    // the duplicate keeps the nearest source; code blocks are no rules
    expect(r.rules.find((x) => x.text === "Never log secrets.")?.source).toBe("src/etl/AGENTS.md:4");
    expect(texts).not.toContain("not a rule (code)");
    expect(texts).not.toContain("Uppercase SQL keywords.");
  });

  it("the SQL file gets the SQL instructions and not the Python ones; a root file gets only the root AGENTS.md", () => {
    const dir = world();
    const sql = collectGuidelines(dir, ["src/etl/orders.sql"]).rules.map((x) => x.text);
    expect(sql).toContain("Uppercase SQL keywords.");
    expect(sql).not.toContain("Type hints on public functions.");
    const top = collectGuidelines(dir, ["README.md"]).sources.map((s) => s.path);
    expect(top).not.toContain("src/etl/AGENTS.md");
    expect(top[0]).toBe("AGENTS.md");
  });

  it("the command: compact text with the source per rule, and --json", async () => {
    const dir = world();
    const { ctx, lines } = ctxFor(dir, fakeFetch([]).fn);
    expect(await main(["guidelines", "show", "--paths", "src/etl/orders.py,src/etl/orders.sql"], ctx, commands)).toBe(0);
    const out = lines.join("\n");
    expect(out).toMatch(/^Guidelines for 2 file\(s\); on a conflict the nearest AGENTS.md wins\./);
    expect(out).toContain("[src/etl/AGENTS.md]");
    expect(out).toContain("- Use snake_case for column names. (3)");
    expect(out).toContain("[.github/instructions/sql.instructions.md] (for src/etl/orders.sql)");
    const [files, code] = out.split("[error handling, logging and reuse]");
    expect(files.length).toBeLessThan(1200);
    expect(code.length).toBeLessThan(850);
    lines.length = 0;
    expect(await main(["guidelines", "show", "--paths", "src/etl/orders.py", "--json"], ctx, commands)).toBe(0);
    const j = JSON.parse(lines[0]);
    expect(j.paths).toEqual(["src/etl/orders.py"]);
    expect(j.rules[0]).toEqual({ text: "Use snake_case for column names.", source: "src/etl/AGENTS.md:3" });
  });

  it("small parts: applyTo, list items and plain lines, the settings in both forms", () => {
    expect(applyToOf('---\napplyTo: "**/*.py, **/*.ipynb"\n---\n')).toEqual(["**/*.py", "**/*.ipynb"]);
    expect(applyToOf("- no front matter")).toEqual([]);
    expect(rulesOf("# t\n\n* one\n2) two\nplain\n", "x.md").map((r) => r.text)).toEqual(["one", "two"]);
    expect(rulesOf("# t\nonly prose here\n", "x.md")).toEqual([{ text: "only prose here", source: "x.md:2" }]);
    expect(guidelinesSettings({ guidelines: ["a.md"] } as never)).toEqual({ files: [{ path: "a.md", applyTo: [] }], linters: [] });
    expect(guidelinesSettings({ guidelines: { files: [{ path: "py.md", applyTo: "**/*.py, scripts/**" }] } } as never).files).toEqual([{ path: "py.md", applyTo: ["**/*.py", "scripts/**"] }]);
    const s = guidelinesSettings({ guidelines: { files: ["a.md"], linters: ["ruff", { name: "stub", command: "node s.js {files}", files: ["**/*.txt"] }] } } as never);
    expect(s.linters.map((l) => l.name)).toEqual(["ruff", "stub"]);
    expect(s.linters[0].files).toEqual(["**/*.py"]);
    expect(() => guidelinesSettings({ guidelines: { linters: ["eslintish"] } } as never)).toThrow(/not a known linter/);
  });
});

describe("aihub guidelines check: the changed lines of the branch, the team's linters, exit 1 on a violation", () => {
  /** a linter stub: every line with TODO is a finding "file:line: TODO left" */
  function withStub(dir: string) {
    const stub = join(tmp("aihub-lint-"), "stub.js");
    writeFileSync(
      stub,
      "const fs=require('fs');for(const f of process.argv.slice(2)){fs.readFileSync(f,'utf8').split(/\\r?\\n/).forEach((l,i)=>{if(l.includes('TODO'))console.log(f+':'+(i+1)+': TODO left')})}",
    );
    write(
      dir,
      ".agents/skills/_shared/references/team.yaml",
      `guidelines:\n  files:\n    - docs/team-guide.md\n  linters:\n    - name: todo-stub\n      command: node "${stub.replace(/\\/g, "/")}" {files}\n      files: ["**/*.py"]\n    - name: missing-linter\n      command: definitely-not-a-linter-xyz {files}\n      files: ["**/*.py"]\n`,
    );
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-q", "-m", "team linters"]);
    sh(dir, ["push", "-q", "origin", "main"]);
    sh(dir, ["fetch", "-q", "origin"]);
  }

  it("only findings on changed lines (an old TODO is not the agent's), new untracked files count; the rules for the changed files come along", async () => {
    const dir = world();
    write(dir, "src/etl/orders.py", "def export():\n    # TODO old\n    return 1\n");
    sh(dir, ["commit", "-qam", "old todo"]);
    sh(dir, ["push", "-q", "origin", "main"]);
    withStub(dir);
    sh(dir, ["switch", "-q", "-c", "feature/4711-orderexport"]);
    write(dir, "src/etl/orders.py", "def export():\n    # TODO old\n    return 2  # TODO new\n");
    write(dir, "src/etl/new_step.py", "x = 1\n# TODO also new\n");
    const { ctx, lines, errs } = ctxFor(dir, fakeFetch([]).fn);
    expect(await main(["guidelines", "check"], ctx, commands)).toBe(1);
    const out = lines.join("\n");
    expect(out).toContain("2 changed file(s) against main");
    expect(out).toContain("- todo-stub: src/etl/orders.py:3: TODO left");
    expect(out).toContain("- todo-stub: src/etl/new_step.py:2: TODO left");
    expect(out).not.toContain("orders.py:2");
    expect(out).toMatch(/skipped missing-linter/);
    expect(out).toContain("Check the changed lines against these rules yourself:");
    expect(out).toContain("Use snake_case for column names. (src/etl/AGENTS.md:3)");
    expect(errs.join("\n")).toContain("guideline violations on the changed lines");
  });

  it("small output: the rules in full once, then one line (--full prints them again); a test switched off on staging is not this branch's", async () => {
    const dir = world();
    withStub(dir);
    sh(dir, ["switch", "-q", "-c", "staging"]);
    write(dir, "tests/test_orders.py", "import pytest\n\n@pytest.mark.skip\ndef test_x():\n    assert True\n");
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-qm", "skip on staging"]);
    sh(dir, ["push", "-q", "origin", "staging"]);
    sh(dir, ["switch", "-q", "-c", "feature/4713-orderexport", "origin/staging"]);
    write(dir, "src/etl/orders.py", "def export():\n    return 4\n");
    const { ctx, lines } = ctxFor(dir, fakeFetch([]).fn);
    const check = async (...extra: string[]) => {
      lines.length = 0;
      expect(await main(["guidelines", "check", ...extra], ctx, commands)).toBe(0);
      return lines.join("\n");
    };
    const first = await check();
    expect(first).toContain("against staging");
    expect(first).toContain("Use snake_case for column names. (src/etl/AGENTS.md:3)");
    expect(first).not.toContain("switch tests off");
    const second = await check();
    expect(second).not.toContain("Use snake_case for column names.");
    expect(second).toMatch(/against the same \d+ rules as before \(all of them again: aihub guidelines check --full\)/);
    expect(await check("--full")).toContain("Use snake_case for column names. (src/etl/AGENTS.md:3)");
  });

  it("clean changes: exit 0; --json carries the files, findings and rules", async () => {
    const dir = world();
    withStub(dir);
    sh(dir, ["switch", "-q", "-c", "feature/4712-orderexport"]);
    write(dir, "src/etl/orders.py", "def export():\n    return 3\n");
    const { ctx, lines } = ctxFor(dir, fakeFetch([]).fn);
    expect(await main(["guidelines", "check"], ctx, commands)).toBe(0);
    expect(lines.join("\n")).toContain("No linter violations on the changed lines.");
    lines.length = 0;
    expect(await main(["guidelines", "check", "--base", "main", "--json"], ctx, commands)).toBe(0);
    const j = JSON.parse(lines[0]);
    expect(j).toMatchObject({ base: "main", baseReason: "given with --base", files: ["src/etl/orders.py"], findings: [] });
    expect(j.rules.length).toBeGreaterThan(0);
  });

  it("linter output: ruff concise and sqlfluff, paths made repository-relative; added lines from a diff", () => {
    const root = "C:/repo";
    expect(parseLinterOutput("ruff", "src/a.py:3:5: F401 [*] `os` imported but unused\nFound 1 error.", root)).toEqual([{ source: "ruff", file: "src/a.py", line: 3, message: "F401 [*] `os` imported but unused" }]);
    expect(parseLinterOutput("sqlfluff", "== [models/b.sql] FAIL\nL:   2 | P:   1 | LT01 | Expected only single space.\nAll Finished!", root)).toEqual([
      { source: "sqlfluff", file: "models/b.sql", line: 2, message: "LT01 Expected only single space." },
    ]);
    const lines = addedLines("diff --git a/x.py b/x.py\n--- a/x.py\n+++ b/x.py\n@@ -2,0 +3,2 @@\n+a\n+b\n@@ -9 +11 @@\n-c\n+d\n");
    expect([...lines.get("x.py")!]).toEqual([3, 4, 11]);
  });
});

describe("error handling, logging and reuse: in guidelines show, and as notes in guidelines check", () => {
  /** a repository with its own shared logger module, used by one script */
  function loggerWorld(teamYaml?: string) {
    const { dir } = makeRepo();
    for (const [k, v] of [["user.name", "Test"], ["user.email", "test@example.com"], ["commit.gpgsign", "false"], ["core.autocrlf", "false"]]) sh(dir, ["config", k, v]);
    write(
      dir,
      "scripts/configs/logging_config.py",
      'import logging\nimport os\n\ndef get_logger(name: str = __name__):\n    return logging.getLogger(name)\n\ndef level_from_env(var: str = "APP_DEBUG") -> int:\n    return logging.DEBUG if os.environ.get(var) == "true" else logging.INFO\n\ndef log_debug_payload(logger, event, payload):\n    logger.debug("%s %s", event, payload)\n\ndef configure_logging(level: int):\n    logging.basicConfig(level=level)\n',
    );
    write(dir, "scripts/load_orders.py", "from scripts.configs.logging_config import get_logger\n\nLOGGER = get_logger(__name__)\n\ndef load(path):\n    LOGGER.info('loading %s', path)\n");
    write(dir, "scripts/validators.py", "def check_name(name):\n    return bool(name)\n");
    // two entrypoints import only the configure call: more often than get_logger, but a module needs the get_logger import
    for (const n of ["run_a", "run_b"]) write(dir, `scripts/${n}.py`, "from scripts.configs.logging_config import configure_logging\n\nif __name__ == \"__main__\":\n    configure_logging(20)\n");
    if (teamYaml) write(dir, ".agents/skills/_shared/references/team.yaml", teamYaml);
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-q", "-m", "logger"]);
    sh(dir, ["push", "-q", "origin", "main"]);
    sh(dir, ["fetch", "-q", "origin"]);
    return dir;
  }

  it("show without team.yaml: the repository's own logger and the import line the files use, the default levels and message style", () => {
    const dir = loggerWorld();
    const r = collectGuidelines(dir, ["scripts/load_orders.py"], { guidelines: { builtin: { enabled: false } } } as never); // the logger found without team.yaml; the builtin set (on without team.yaml) has its own tests
    expect(r.codeRules.logger).toEqual({
      module: "scripts/configs/logging_config.py",
      importLine: "from scripts.configs.logging_config import get_logger",
      from: "repository",
      offersLoggerFunction: true,
      functions: ["get_logger", "level_from_env", "log_debug_payload", "configure_logging"],
      getLoggerCall: "LOGGER = get_logger(__name__)",
      configureInEntrypoint: "configure_logging(...)",
      debugFlagEnvVar: "APP_DEBUG",
    });
    const text = formatGuidelines(r);
    expect(text).toContain("No guideline files found for scripts/load_orders.py.");
    expect(text).toContain("- Log through the team logger: `from scripts.configs.logging_config import get_logger` (scripts/configs/logging_config.py, offers get_logger, level_from_env, log_debug_payload, configure_logging, found in the repository)");
    expect(text).toContain(
      '- Logger setup: `LOGGER = get_logger(__name__)` per module (a logging.getLogger line you change becomes this); `configure_logging(...)` only in main() or if __name__ == "__main__", never at module level; debug on with APP_DEBUG=true, never a fixed level; big payloads only at debug (log_debug_payload).',
    );
    expect(text).toContain("error = failed; what went wrong and what to change");
    expect(text).toContain("what went wrong (with the value) and what to change");
    expect(text).toContain("- Reuse first:");
  });

  it("show with team.yaml: its logger, levels, message style and reuse switch win; a non-Python file gets the generic logging line", () => {
    const dir = loggerWorld(
      'guidelines:\n  logging:\n    sharedLoggerModule: common/log.py\n    sharedLoggerImport: "from common.log import get_logger"\n    levels:\n      info: "start and end of every step"\n  errors:\n    messageStyle: "what failed + which key in config.yaml to set"\n  reuse:\n    preferExistingFiles: false\n',
    );
    const team = {
      guidelines: {
        logging: {
          sharedLoggerModule: "common/log.py",
          sharedLoggerImport: "from common.log import get_logger",
          getLoggerCall: "log = get_logger(__name__)",
          configureInEntrypoint: "setup_logs(level_from_env())",
          debugFlagEnvVar: "PIPELINE_DEBUG",
          payloadsOnlyAtDebug: false,
          levels: { info: "start and end of every step" },
        },
        errors: { messageStyle: "what failed + which key in config.yaml to set" },
        reuse: { preferExistingFiles: false },
      },
    };
    const py = formatGuidelines(collectGuidelines(dir, ["scripts/load_orders.py"], team as never));
    expect(py).toContain("`from common.log import get_logger` (common/log.py, team.yaml)");
    expect(py).toContain('- Logger setup: `log = get_logger(__name__)` per module (a logging.getLogger line you change becomes this); `setup_logs(level_from_env())` only in main() or if __name__ == "__main__", never at module level; debug on with PIPELINE_DEBUG=true, never a fixed level.');
    expect(py).toContain("info = start and end of every step");
    expect(py).toContain("what failed + which key in config.yaml to set");
    expect(py).not.toContain("Reuse first");
    const sql = formatGuidelines(collectGuidelines(dir, ["models/orders.sql"], team as never));
    expect(sql).toContain("- Log through the logger the repository already uses");
  });

  it("check: notes for print, an own logging setup, getLogger beside the team logger, a bare raise, a message without what to do and a new file next to a fitting one; exit stays 0", async () => {
    const dir = loggerWorld();
    sh(dir, ["switch", "-q", "-c", "feature/4720-validation"]);
    write(
      dir,
      "scripts/load_orders.py",
      [
        "from scripts.configs.logging_config import get_logger",
        "",
        "LOGGER = get_logger(__name__)",
        "",
        "def load(path):",
        "    LOGGER.info('loading %s', path)",
        "    if not path:",
        "        raise ValueError(\"path is empty; pass --path with the CSV file, e.g. data/orders.csv\")",
        "    if path.startswith('_'):",
        "        raise ValueError(f\"path {path} is invalid\")",
        "    print('done')",
        "    raise KeyError('pipeline_name must not be empty')",
        "    configure_logging(20)",
        "",
      ].join("\n"),
    );
    write(dir, "scripts/validation.py", "import logging\nlogging.basicConfig(level=logging.INFO)\nlog = logging.getLogger('v')\n\ndef check(x):\n    if not x:\n        raise ValueError\n");
    write(dir, "tests/test_validation.py", "def test_x():\n    print('debug in a test is fine')\n");
    const { ctx, lines } = ctxFor(dir, fakeFetch([]).fn);
    expect(await main(["guidelines", "check", "--base", "main", "--json"], ctx, commands)).toBe(0);
    const j = JSON.parse(lines[0]);
    const notes = j.notes.map((n: { source: string; file: string; line?: number; message: string }) => `${n.source} ${n.file}:${n.line ?? ""} ${n.message}`);
    expect(notes).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^errors scripts\/load_orders.py:10 the message "path \{path\} is invalid" says what broke, not what to do/),
        expect.stringMatching(/^logging scripts\/load_orders.py:11 print\(\) on a changed line: log through `from scripts.configs.logging_config import get_logger`/),
        expect.stringMatching(/^errors scripts\/load_orders.py:12 the message "pipeline_name must not be empty" says what broke, not what to do/),
        expect.stringMatching(/^logging scripts\/validation.py:2 own logging setup/),
        expect.stringMatching(/^logging scripts\/validation.py:3 logging.getLogger beside the team logger/),
        expect.stringMatching(/^errors scripts\/validation.py:7 raise without a message/),
        expect.stringMatching(/^reuse scripts\/validation.py: new file while scripts\/validators.py already exists/),
        expect.stringMatching(/^logging scripts\/load_orders.py:13 configure_logging\(\) outside the entrypoint/),
      ]),
    );
    expect(notes.join("\n")).not.toMatch(/load_orders.py:8 |test_validation/);
    lines.length = 0;
    expect(await main(["guidelines", "check", "--base", "main"], ctx, commands)).toBe(0);
    expect(lines.join("\n")).toMatch(/\d+ note\(s\) on error handling, logging and reuse: the team rules for code you wrote\. Fix each one now/);
  });

  it("the team's choices: a print file keeps its style, a changed getLogger line becomes the team logger, configure only in the entrypoint, messages in the file's language", async () => {
    const dir = loggerWorld();
    write(dir, "scripts/report.py", "def report(rows):\n    print('rows', len(rows))\n    return rows\n");
    write(dir, "scripts/run_c.py", "import logging\nfrom scripts.configs.logging_config import configure_logging, get_logger\n\nLOGGER = logging.getLogger('c')\n\ndef main():\n    LOGGER.info('c')\n\nif __name__ == \"__main__\":\n    main()\n");
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-q", "-m", "more"]);
    sh(dir, ["push", "-q", "origin", "main"]);
    sh(dir, ["switch", "-q", "-c", "feature/4730-choices"]);
    write(dir, "scripts/report.py", "def report(rows):\n    print('rows', len(rows))\n    if not rows:\n        print('no rows; fill in rows')\n    return rows\n");
    write(
      dir,
      "scripts/run_c.py",
      "import logging\nfrom scripts.configs.logging_config import configure_logging, get_logger\n\nLOGGER = logging.getLogger('run_c')\nconfigure_logging(20)\n\ndef main():\n    LOGGER.info('c')\n\nif __name__ == \"__main__\":\n    configure_logging(20)\n    main()\n",
    );
    write(dir, "scripts/new_tool.py", "def main():\n    print('hello')\n");
    const { ctx, lines } = ctxFor(dir, fakeFetch([]).fn);
    expect(await main(["guidelines", "check", "--base", "main", "--json"], ctx, commands)).toBe(0);
    const notes = JSON.parse(lines[0]).notes.map((n: { source: string; file: string; line?: number; message: string }) => `${n.source} ${n.file}:${n.line ?? ""} ${n.message}`).join("\n");
    expect(notes).not.toMatch(/report\.py/);
    expect(notes).toMatch(/logging scripts\/run_c\.py:4 logging\.getLogger beside the team logger/);
    expect(notes).toMatch(/logging scripts\/run_c\.py:5 configure_logging\(\) at module level: call it once, in main\(\) or under if __name__ == "__main__"/);
    expect(notes).not.toMatch(/run_c\.py:11 /);
    expect(notes).toMatch(/logging scripts\/new_tool\.py:2 print\(\) on a changed line/);
    const show = formatGuidelines(collectGuidelines(dir, ["scripts/report.py"], {}));
    expect(show).toContain("(a file that already prints everywhere keeps its print style)");
    expect(show).toContain("in the language of the file. E.g.");
    expect(formatGuidelines(collectGuidelines(dir, ["scripts/report.py"], { guidelines: { errors: { messageLanguage: "nl" }, logging: { keepPrintStyleInPrintFiles: false } } } as never))).toMatch(/, in Dutch\. E\.g\.[\s\S]*/);
  });

  it("settings: defaults without team.yaml, a list form of guidelines keeps the defaults", () => {
    const d = codeRulesSettings({});
    expect(d).toMatchObject({ logger: { from: "none" }, preferExistingFiles: true });
    expect(Object.keys(d.levels)).toEqual(["debug", "info", "warning", "error"]);
    expect(codeRulesSettings({ guidelines: ["docs/x.md"] } as never).messageStyle).toBe(d.messageStyle);
  });
});

describe("repository guidelines reach the agent: links followed, globs as in VS Code, only the rules, lint", () => {
  /** an .instructions.md that only links to a guideline file, the way Copilot reads them */
  function linkWorld() {
    const { dir } = makeRepo();
    for (const [k, v] of [["user.name", "Test"], ["user.email", "test@example.com"], ["commit.gpgsign", "false"], ["core.autocrlf", "false"]]) sh(dir, ["config", k, v]);
    write(dir, ".github/instructions/python.instructions.md", '---\napplyTo: "scripts/**/*.py"\n---\n- For Python code, read and follow [Python guidelines](../guidelines/python.md).\n');
    write(
      dir,
      ".github/guidelines/python.md",
      [
        "# Python",
        "",
        "Why we write it this way, with an example:",
        "",
        "- an example item that is no rule",
        "",
        "## Rules",
        "",
        "- Reuse a helper before you write a new one.",
        "- Nothing runs at import time: no network, no environment reads",
        "  outside main().",
        '- Never write ##vso lines yourself; use the ado helper. <!-- check: forbid "##vso\\[" in scripts/**/*.py except scripts/ado.py -->',
        "",
        "## Examples",
        "",
        "- also not a rule",
      ].join("\n"),
    );
    write(dir, "AGENTS.md", "# Repo\n\n- Keep changes small.\n- Pipelines: [pipeline rules](.github/guidelines/pipelines.md) and [the readme](README.md).\n");
    write(dir, ".github/guidelines/pipelines.md", "## Rules\n\n- Pin task versions.\n");
    write(dir, "scripts/x.py", "def main():\n    return 1\n");
    write(dir, "scripts/ado.py", "def log(m):\n    print('##vso[task.logissue]' + m)\n");
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-q", "-m", "guidance"]);
    sh(dir, ["push", "-q", "origin", "main"]);
    sh(dir, ["fetch", "-q", "origin"]);
    return dir;
  }

  it("globs: ** spans zero or more folders and {a,b} works, like VS Code", () => {
    expect(globMatches("scripts/**/*.py", "scripts/x.py")).toBe(true);
    expect(globMatches("scripts/**/*.py", "scripts/a/b/x.py")).toBe(true);
    expect(globMatches("scripts/**/*.py", "other/x.py")).toBe(false);
    expect(globMatches("**/*.py", "x.py")).toBe(true);
    expect(globMatches("scripts/*.py", "scripts/a/x.py")).toBe(false);
    expect(globMatches("**/*.{yml,yaml}", "cicd/a.yaml")).toBe(true);
    expect(globMatches("{src,lib}/**", "lib/a/b.ts")).toBe(true);
    expect(globMatches("tests/**", "tests/a.py")).toBe(true);
  });

  it("show follows the link of a matching .instructions.md (and an AGENTS.md link into .github/guidelines), only the ## Rules section, a rule over two lines as one", () => {
    const dir = linkWorld();
    const r = collectGuidelines(dir, ["scripts/x.py"], {});
    const text = formatGuidelines(r);
    expect(text).toContain("[.github/guidelines/python.md] (via .github/instructions/python.instructions.md)");
    expect(text).toContain("- Reuse a helper before you write a new one. (9)");
    expect(text).toContain("- Nothing runs at import time: no network, no environment reads outside main(). (10)");
    expect(text).toContain("- Never write ##vso lines yourself; use the ado helper. (12)");
    expect(text).not.toContain("an example item");
    expect(text).not.toContain("also not a rule");
    expect(text).toContain("[.github/guidelines/pipelines.md] (via AGENTS.md)");
    expect(text).not.toContain("README.md]");
    expect(r.rules.find((x) => x.text.startsWith("Never write"))!.check).toEqual({ mode: "forbid", pattern: "##vso\\[", in: ["scripts/**/*.py"], except: ["scripts/ado.py"] });
    // a file the instructions do not apply to does not get the Python guideline
    expect(formatGuidelines(collectGuidelines(dir, ["docs/a.md"], {}))).not.toContain("python.md");
  });

  it("the budget: every source keeps its first rules and names how many more are in the file", () => {
    const dir = linkWorld();
    write(dir, ".github/guidelines/python.md", `## Rules\n\n${Array.from({ length: 200 }, (_, i) => `- Rule number ${i} says something long enough to count against the budget of the call.`).join("\n")}\n`);
    const r = collectGuidelines(dir, ["scripts/x.py"], {});
    const text = formatGuidelines(r).split("[error handling")[0];
    expect(text.length).toBeLessThan(RULES_BUDGET_CHARS + 1500);
    expect(r.more[0].path).toBe(".github/guidelines/python.md");
    expect(text).toMatch(/- … \d+ more rule\(s\) in \.github\/guidelines\/python\.md: read them there/);
  });

  it("team.yaml files with applyTo count only for their files", () => {
    const dir = linkWorld();
    write(dir, "docs/sql.md", "- Uppercase SQL keywords.\n");
    const team = { guidelines: { files: [{ path: "docs/sql.md", applyTo: "**/*.sql" }] } };
    expect(formatGuidelines(collectGuidelines(dir, ["models/a.sql"], team as never))).toContain("Uppercase SQL keywords");
    expect(formatGuidelines(collectGuidelines(dir, ["scripts/x.py"], team as never))).not.toContain("Uppercase SQL keywords");
  });

  it("check: a guideline's forbid marker notes the changed lines (the except file stays out); the same rules as show", async () => {
    const dir = linkWorld();
    sh(dir, ["switch", "-q", "-c", "feature/4740-vso"]);
    write(dir, "scripts/x.py", "def main():\n    print('##vso[task.setvariable variable=a]1')\n    return 1\n");
    write(dir, "scripts/ado.py", "def log(m):\n    print('##vso[task.logissue]' + m)\n    print('##vso[task.complete]')\n");
    const { ctx, lines } = ctxFor(dir, fakeFetch([]).fn);
    expect(await main(["guidelines", "check", "--base", "main", "--json"], ctx, commands)).toBe(0);
    const j = JSON.parse(lines[0]);
    const g = j.notes.filter((n: { source: string }) => n.source === "guideline");
    expect(g).toEqual([{ source: "guideline", file: "scripts/x.py", line: 2, message: "Never write ##vso lines yourself; use the ado helper. (.github/guidelines/python.md:12)" }]);
    expect(j.rules.map((r: { text: string }) => r.text)).toContain("Reuse a helper before you write a new one.");
  });

  it("lint: applyTo that fits no file, a dead link, no ## Rules, a rule over several lines, rules in a table, too many words", async () => {
    const dir = linkWorld();
    write(dir, ".github/instructions/sql.instructions.md", '---\napplyTo: "models/**/*.sql"\n---\n- Read [SQL](../guidelines/sql.md) and [gone](../guidelines/gone.md).\n');
    write(dir, ".github/guidelines/sql.md", `# SQL\n\n| rule | why |\n|---|---|\n| upper case | readable |\n\n${"word ".repeat(650)}\n`);
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-q", "-m", "more guidance"]);
    const found = lintGuidelines(dir, {}).map((f) => `${f.file}${f.line ? `:${f.line}` : ""} ${f.message}`);
    expect(found).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^\.github\/instructions\/sql\.instructions\.md applyTo models\/\*\*\/\*\.sql fits no file/),
        expect.stringMatching(/^\.github\/instructions\/sql\.instructions\.md the link to \.github\/guidelines\/gone\.md goes nowhere/),
        expect.stringMatching(/^\.github\/guidelines\/sql\.md no ## Rules section/),
        expect.stringMatching(/^\.github\/guidelines\/sql\.md \d+ words/),
        expect.stringMatching(/^\.github\/guidelines\/python\.md:11 a rule over several lines/),
      ]),
    );
    write(dir, ".github/guidelines/pipelines.md", "## Rules\n\n| rule |\n|---|\n| Pin task versions. |\n");
    expect(lintGuidelines(dir, {}).some((f) => f.file === ".github/guidelines/pipelines.md" && /in a table/.test(f.message))).toBe(true);
    const { ctx, lines, errs } = ctxFor(dir, fakeFetch([]).fn);
    expect(await main(["guidelines", "lint"], ctx, commands)).toBe(1);
    expect(lines.join("\n")).toMatch(/^\d+ problem\(s\) in the guidance files:/);
    expect(errs.join("\n")).toContain("run aihub guidelines lint again");
  });
});

describe("guidelines show: which paths are in the repository (audit 2026-12-03)", () => {
  it("a folder whose name starts with two dots is inside; a path above the repository is not", async () => {
    const dir = world();
    write(dir, "..notes/a.py", "x = 1\n");
    const { ctx, lines, errs } = ctxFor(dir, fakeFetch([]).fn);
    expect(await main(["guidelines", "show", "--paths", "..notes/a.py", "--json"], ctx, commands)).toBe(0);
    expect(JSON.parse(lines[0]).paths).toEqual(["..notes/a.py"]);
    expect(await main(["guidelines", "show", "--paths", "../a.py"], ctx, commands)).toBe(1);
    expect(errs.join("\n")).toContain("is not inside the repository");
  });
});
