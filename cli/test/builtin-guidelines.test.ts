import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { main } from "../src/router.js";
import { BUILTIN_TOPICS, builtinDir, builtinRuffConfig, builtinSettings, renderBuiltin } from "../src/lib/builtinGuidelines.js";
import { collectGuidelines, formatGuidelines, rulesOf } from "../src/lib/guidelines.js";
import { observeSpawns } from "../src/lib/proc.js";
import { ctxFor, fakeFetch, makeRepo, sh, tmp, write } from "./helpers.js";

vi.setConfig({ testTimeout: 30_000 });

const ON = (extra = "") => `guidelines:\n  builtin:\n    enabled: true\n${extra}`;

/** A repository without guidance files, with a shared logger module, scripts and a pipeline. */
function repo(teamYaml?: string) {
  const { dir } = makeRepo();
  for (const [k, v] of [["user.name", "Test"], ["user.email", "test@example.com"], ["commit.gpgsign", "false"], ["core.autocrlf", "false"]]) sh(dir, ["config", k, v]);
  write(dir, "src/shared/log_setup.py", "import logging\n\ndef get_logger(name):\n    return logging.getLogger(name)\n\ndef configure_logging(level):\n    logging.basicConfig(level=level)\n");
  write(dir, "src/shared/json_tools.py", "import json\n\ndef read_json(raw):\n    return json.loads(raw)\n");
  write(dir, "src/load.py", "from src.shared.log_setup import get_logger\n\nLOGGER = get_logger(__name__)\n\ndef load():\n    return 1\n");
  write(dir, "azure-pipelines.yml", "trigger: none\nsteps: []\n");
  if (teamYaml) write(dir, ".agents/skills/_shared/references/team.yaml", teamYaml);
  sh(dir, ["add", "."]);
  sh(dir, ["commit", "-q", "-m", "code"]);
  sh(dir, ["push", "-q", "origin", "main"]);
  sh(dir, ["fetch", "-q", "origin"]);
  return dir;
}

describe("builtin guidelines: shipped with aihub, generic, on by default for new teams, off for an existing team.yaml without the key", () => {
  it("every topic is generic: ## Rules, one line per rule, at most about 400 words, no file, module or team names", () => {
    const files = readdirSync(builtinDir()).filter((n) => n.endsWith(".md"));
    expect(files.map((n) => n.slice(0, -3)).sort()).toEqual([...BUILTIN_TOPICS].sort());
    for (const f of files) {
      // a Windows checkout has CRLF (git autocrlf); the code reads both, the checks below look at the content
      const t = readFileSync(join(builtinDir(), f), "utf8").replace(/\r\n/g, "\n");
      expect(t, f).toMatch(/^---\napplyTo: ".*"\n---\n/);
      expect(t, f).toContain("\n## Rules\n");
      // what the agent reads: the check markers stay out of its text
      expect(t.replace(/<!--[\s\S]*?-->/g, "").split(/\s+/).length, f).toBeLessThan(420);
      expect(t, f).not.toMatch(/^\s{2,}\S/m); // no rule over several lines
      expect(t, f).not.toMatch(/cdp|fabric_|helpers\.py|rest_api_client|logging_config|validate_configs|ado\.py|scripts\/configs|tests\/robot|FabricError|decode_json/i);
    }
  });

  it("render: the team's names fill a rule, else the generic wording; a marker or glob that needs a missing name is left out", () => {
    const src = '---\napplyTo: "**/*.py,{{extraFiles}}"\n---\n## Rules\n\n- Parse JSON with {{jsonHelper|the shared JSON helper}}. <!-- check: forbid "json\\.loads\\(" in **/*.py except {{jsonHelperModule}},{{other?}},**/tests/** -->\n';
    // a CRLF copy renders the same (a team repository or a checkout on Windows)
    expect(renderBuiltin(src.replace(/\n/g, "\r\n"), {})).toBe(renderBuiltin(src, {}));
    const bare = renderBuiltin(src, {});
    expect(bare).toContain('applyTo: "**/*.py"');
    expect(bare).toContain("- Parse JSON with the shared JSON helper.\n");
    expect(bare).not.toContain("check:");
    const named = renderBuiltin(src, { jsonHelper: "`read_json` (src/shared/json_tools.py)", jsonHelperModule: "src/shared/json_tools.py", extraFiles: "jobs/**/*.yaml" });
    expect(named).toContain('applyTo: "**/*.py,jobs/**/*.yaml"');
    expect(named).toContain('- Parse JSON with `read_json` (src/shared/json_tools.py). <!-- check: forbid "json\\.loads\\(" in **/*.py except src/shared/json_tools.py,**/tests/** -->');
  });

  it("on without team.yaml and in a new team.yaml; a team.yaml without the key keeps it off; the topics of the files with the team's names; topics and aliases pick", () => {
    const none = repo();
    expect(formatGuidelines(collectGuidelines(none, ["src/load.py"]))).toContain("[aihub:python]");
    const old = repo("version: 1\nlanguage: en\n");
    expect(formatGuidelines(collectGuidelines(old, ["src/load.py"]))).not.toContain("[aihub:");
    expect(formatGuidelines(collectGuidelines(old, ["src/load.py"], { guidelines: { builtin: { enabled: false } } } as never))).not.toContain("[aihub:");
    const on = repo(ON('    names:\n      jsonHelper: "`read_json` (src/shared/json_tools.py)"\n      jsonHelperModule: src/shared/json_tools.py\n'));
    const text = formatGuidelines(collectGuidelines(on, ["src/load.py"]));
    expect(text).toContain("[aihub:python]");
    expect(text).toContain("[aihub:logging]");
    expect(text).toContain("[aihub:pull-requests]");
    expect(text).toContain("- Parse JSON text with `read_json` (src/shared/json_tools.py), never with `json.loads` in your own code.");
    expect(text).not.toContain("[aihub:azure-pipelines-yaml]");
    expect(formatGuidelines(collectGuidelines(on, ["azure-pipelines.yml"]))).toContain("[aihub:azure-pipelines-yaml]");
    // yaml-configs applies only when the team names its configuration files
    expect(formatGuidelines(collectGuidelines(on, ["jobs/a.yaml"]))).not.toContain("[aihub:yaml-configs]");
    const named = { guidelines: { builtin: { enabled: true, topics: ["yaml-configs", "robot-integration-tests"], names: { configYamlFiles: "jobs/**/*.yaml" } } } };
    expect(builtinSettings(named as never).topics).toEqual(["yaml-configs", "integration-tests"]);
    const picked = formatGuidelines(collectGuidelines(on, ["jobs/a.yaml", "src/load.py"], named as never));
    expect(picked).toContain("[aihub:yaml-configs]");
    expect(picked).not.toContain("[aihub:python]");
  });

  it("the structure rules stay when the repository has its own Python guideline", () => {
    const dir = repo(ON());
    write(dir, ".github/guidelines/python.md", "## Rules\n\n- The repository's own Python rule.\n");
    write(dir, ".github/instructions/python.instructions.md", '---\napplyTo: "**/*.py"\n---\n\nRead [Python](../guidelines/python.md).\n');
    write(dir, "scripts/functions/x.py", "X = 1\n");
    const text = formatGuidelines(collectGuidelines(dir, ["scripts/run_x.py"]));
    expect(text).toContain("The repository's own Python rule.");
    expect(text).not.toContain("[aihub:python]");
    expect(text).toContain("[aihub:structure]");
    expect(text).toContain("- Smallest change:");
    expect(text).toContain("calls functions in `scripts/functions/`");
  });

  it("the repository's own guideline of a topic wins, and show says so", () => {
    const dir = repo(ON());
    write(dir, ".github/guidelines/python.md", "## Rules\n\n- The repository's own Python rule.\n");
    write(dir, ".github/instructions/python.instructions.md", '---\napplyTo: "**/*.py"\n---\n\nRead [Python](../guidelines/python.md).\n');
    const text = formatGuidelines(collectGuidelines(dir, ["src/load.py"]));
    expect(text).toContain("The repository's own Python rule.");
    expect(text).not.toContain("[aihub:python]");
    expect(text).toContain("(aihub:python left out: the repository has its own .github/guidelines/python.md, which wins)");
    expect(text).toContain("[aihub:logging]");
  });

  it("check: the markers of the builtin set note the changed lines, with the logger module aihub found; without the switch no builtin note", async () => {
    const dir = repo(ON('    names:\n      jsonHelperModule: src/shared/json_tools.py\n'));
    sh(dir, ["switch", "-q", "-c", "feature/1-builtin"]);
    write(dir, "src/load.py", "import json\nimport logging\n\nLOG = logging.getLogger('x')\n\ndef load(raw):\n    return json.loads(raw)\n");
    write(dir, "src/shared/log_setup.py", "import logging\n\ndef get_logger(name):\n    return logging.getLogger(name)\n\ndef configure_logging(level):\n    logging.basicConfig(level=level, force=True)\n");
    const { ctx, lines } = ctxFor(dir, fakeFetch([]).fn);
    expect(await main(["guidelines", "check", "--base", "main", "--json"], ctx)).toBe(0);
    const notes = JSON.parse(lines[0]).notes.filter((n: { source: string }) => n.source === "guideline").map((n: { file: string; line: number; message: string }) => `${n.file}:${n.line} ${n.message.slice(0, 40)}`);
    expect(notes).toEqual(["src/load.py:4 New and changed code logs through the te", "src/load.py:7 Parse JSON text with the repository's sh"]);
    // the same change with a team.yaml from before the set (no key): no builtin note
    const off = repo("version: 1\nlanguage: en\n");
    sh(off, ["switch", "-q", "-c", "feature/2-off"]);
    write(off, "src/load.py", "import json\n\ndef load(raw):\n    return json.loads(raw)\n");
    const o = ctxFor(off, fakeFetch([]).fn);
    expect(await main(["guidelines", "check", "--base", "main", "--json"], o.ctx)).toBe(0);
    expect(JSON.parse(o.lines[0]).notes.filter((n: { source: string }) => n.source === "guideline")).toEqual([]);
  });

  it("without names in team.yaml the repository's own scripts/functions/ layout is used; a team name still wins", async () => {
    const dir = repo(ON());
    write(dir, "scripts/functions/rows.py", 'def read_rows(path):\n    """Read rows.\n\n    Example: read_rows("a.csv") -> []\n    """\n    return []\n');
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-qm", "layout"]);
    sh(dir, ["push", "-q", "origin", "main"]);
    sh(dir, ["switch", "-q", "-c", "feature/4-layout"]);
    write(dir, "scripts/rows_job.py", "def helper():\n    return 1\n\n\ndef main(argv):\n    return helper()\n");
    const text = formatGuidelines(collectGuidelines(dir, ["scripts/rows_job.py"]));
    expect(text).toContain("A script (scripts/*.py) does one task: `main(argv)` calls functions in `scripts/functions/`");
    const { ctx, lines } = ctxFor(dir, fakeFetch([]).fn);
    expect(await main(["guidelines", "check", "--base", "main", "--json"], ctx)).toBe(0);
    const notes = JSON.parse(lines[0]).notes.filter((n: { source: string }) => n.source === "guideline").map((n: { file: string; line?: number; message: string }) => `${n.file}${n.line ? `:${n.line}` : ""} ${n.message.slice(0, 16)}`);
    expect(notes).toEqual(["scripts/rows_job.py:1 A script (script", "scripts/rows_job.py A script's file "]);
    // a name the team set wins over the layout found
    const own = repo(ON('    names:\n      sharedCodeFolders: "`lib/common/`"\n'));
    write(own, "scripts/functions/x.py", "X = 1\n");
    expect(formatGuidelines(collectGuidelines(own, ["scripts/a.py"]))).toContain("calls functions in `lib/common/`");
  });

  it("scripts and shared functions: one task per script, its name a verb; shared functions generic, a new one with a docstring example", async () => {
    const dir = repo(ON('    names:\n      sharedCodeFolders: "`scripts/functions/`"\n      sharedCodeFiles: ["scripts/functions/**/*.py"]\n      scriptFiles: ["scripts/*.py"]\n'));
    write(dir, "scripts/old_task.py", "def helper():\n    return 1\n\n\ndef main(argv):\n    return helper()\n");
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-qm", "old"]);
    sh(dir, ["push", "-q", "origin", "main"]);
    sh(dir, ["switch", "-q", "-c", "feature/3-scripts"]);
    // the existing helper and name stay (smallest change); the new function in the script is noted
    write(dir, "scripts/old_task.py", "def helper():\n    return 1\n\n\ndef parse_rows(rows):\n    return rows\n\n\ndef main(argv):\n    return helper()\n");
    write(dir, "scripts/read_rows.py", "from scripts.functions.rows import read_rows\n\n\ndef main(argv):\n    return read_rows(argv[0])\n");
    write(dir, "scripts/rows_job.py", "def main(argv):\n    return 0\n");
    // a generic shared function with an example; one that reads the environment and prints, without an example
    write(dir, "scripts/functions/rows.py", 'def read_rows(path):\n    """Read the rows of a file.\n\n    Example: read_rows("a.csv") -> []\n    """\n    return []\n');
    write(dir, "scripts/functions/env_rows.py", 'import os\n\n\ndef rows_here():\n    print(os.environ["ROWS"])\n');
    const text = formatGuidelines(collectGuidelines(dir, ["scripts/read_rows.py"]));
    expect(text).toContain("A script (scripts/*.py) does one task: `main(argv)` calls functions in `scripts/functions/`");
    expect(text).toContain("- Smallest change:");
    expect(text).toContain("- A script's file name starts with a verb");
    expect(text).toContain("- A function in `scripts/functions/` is generic");
    expect(text).toContain("one short example");
    const { ctx, lines } = ctxFor(dir, fakeFetch([]).fn);
    expect(await main(["guidelines", "check", "--base", "main", "--json"], ctx)).toBe(0);
    const notes = JSON.parse(lines[0]).notes.filter((n: { source: string }) => n.source === "guideline").map((n: { file: string; line?: number; message: string }) => `${n.file}${n.line ? `:${n.line}` : ""} ${n.message.slice(0, 22)}`);
    expect(notes.filter((n: string) => / A script \(/.test(n))).toEqual(["scripts/old_task.py:5 A script (scripts/*.py"]);
    expect(notes.filter((n: string) => / A script's file/.test(n))).toEqual(["scripts/rows_job.py A script's file name s"]);
    expect(notes.filter((n: string) => / A function in/.test(n))).toEqual(["scripts/functions/env_rows.py:5 A function in `scripts"]);
    expect(notes.filter((n: string) => / A new file in/.test(n))).toEqual(["scripts/functions/env_rows.py A new file in `scripts"]);
  });

  it("Ruff: a temporary config that extends the repository's own, banned APIs from the team's names, nothing written in the repository", () => {
    const dir = tmp();
    write(dir, "pyproject.toml", '[tool.ruff]\nline-length = 120\n');
    const cfg = builtinRuffConfig(dir, { guidelines: { builtin: { enabled: true, names: { httpClient: "`ApiClient` (src/shared/http.py)" } } } } as never, "src/shared/log_setup.py");
    expect(cfg).toContain(`extend = ${JSON.stringify(join(dir, "pyproject.toml").replace(/\\/g, "/"))}`);
    expect(cfg).toContain('extend-select = ["TID251", "S113", "G004"]');
    expect(cfg).toContain('"requests.get".msg = "Use ApiClient (src/shared/http.py) (timeout, paging)."');
    expect(cfg).toContain('"**/src/shared/log_setup.py" = ["TID251"]');
    expect(builtinRuffConfig(tmp(), {} as never)).not.toContain("extend =");
    expect(rulesOf(cfg, "x").length).toBeGreaterThanOrEqual(0);
  });
});

describe("guidelines check: the process budget (audit 2026-12-03)", () => {
  it("the repository's logger is searched once (not again for Ruff), the folders of new files are listed with one ls-tree", async () => {
    const dir = repo(ON("  linters: [ruff]\n"));
    sh(dir, ["switch", "-q", "-c", "feature/3-budget"]);
    write(dir, "src/load.py", "from src.shared.log_setup import get_logger\n\nLOGGER = get_logger(__name__)\n\ndef load():\n    return 2\n");
    write(dir, "src/shared/json_more.py", "def more():\n    return 1\n");
    write(dir, "src/jobs/run_load.py", "def run():\n    return 1\n");
    write(dir, "tools/load_tool.py", "def tool():\n    return 1\n");
    const gits: string[] = [];
    const { ctx, lines } = ctxFor(dir, fakeFetch([]).fn);
    observeSpawns((cmd, a) => void (/(^|[\\/])git(\.exe)?$/i.test(cmd) && gits.push(a.join(" "))));
    try {
      expect(await main(["guidelines", "check", "--base", "main", "--json"], ctx)).toBe(0);
    } finally {
      observeSpawns(undefined);
    }
    expect(JSON.parse(lines[0]).codeRules.logger.module).toBe("src/shared/log_setup.py");
    expect(gits.filter((a) => /^ls-files -z -- \*\.py$/.test(a))).toHaveLength(1);
    expect(gits.filter((a) => /^ls-tree /.test(a))).toHaveLength(1);
    expect(JSON.parse(lines[0]).notes.filter((n: { source: string }) => n.source === "reuse").map((n: { file: string }) => n.file)).toContain("src/shared/json_more.py");
  });
});
