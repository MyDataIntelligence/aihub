import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { commands, main } from "../src/router.js";
import { addedLines, applyToOf, codeRulesSettings, collectGuidelines, formatGuidelines, guidelinesSettings, parseLinterOutput, rulesOf } from "../src/lib/guidelines.js";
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
    expect(guidelinesSettings({ guidelines: ["a.md"] } as never)).toEqual({ files: ["a.md"], linters: [] });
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
    const r = collectGuidelines(dir, ["scripts/load_orders.py"], {});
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
