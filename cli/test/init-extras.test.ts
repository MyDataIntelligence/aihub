import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { detectAreas } from "../src/lib/initExtras.js";
import { collectGuidelines, formatGuidelines, lintGuidelines } from "../src/lib/guidelines.js";
import { main } from "../src/router.js";
import { ctxFor, fakeFetch, makeRepo, sh, write } from "./helpers.js";

function repo(files: Record<string, string> = {}) {
  const r = makeRepo();
  sh(r.dir, ["config", "user.name", "Test"]);
  sh(r.dir, ["config", "user.email", "test@example.com"]);
  sh(r.dir, ["config", "commit.gpgsign", "false"]);
  for (const [p, c] of Object.entries(files)) write(r.dir, p, c);
  if (Object.keys(files).length) {
    sh(r.dir, ["add", "."]);
    sh(r.dir, ["commit", "-m", "files"]);
    sh(r.dir, ["push", "origin", "main"]);
  }
  return r.dir;
}

async function init(dir: string, args: string[] = []) {
  const { ctx, lines, errs } = ctxFor(dir, fakeFetch([]).fn);
  const code = await main(["init", "--no-pr", ...(args.includes("--language") ? [] : ["--language", "en"]), ...args], ctx);
  return { code, out: lines.join("\n"), errs };
}

const read = (dir: string, p: string) => readFileSync(join(dir, p), "utf8");

describe("detectAreas", () => {
  it("picks up to three file types that really occur (at least 2 files), most files first; general when none", () => {
    expect(detectAreas(["a.py", "b.py", "c.py", "m.sql", "n.sql", "x.ts", "README.md"]).map((a) => a.key)).toEqual(["python", "sql"]);
    expect(detectAreas(["a.py", "b.py", "c.sql", "d.sql", "e.tf", "f.tf", "g.ts", "h.ts", "i.ts"]).map((a) => a.key)).toEqual(["typescript", "python", "sql"]);
    expect(detectAreas(["README.md", "one.py"]).map((a) => a.key)).toEqual(["general"]);
  });
});

describe("aihub init: .github/instructions skeletons", () => {
  it("a file type with a starter guideline gets it (rules plus an instruction that links to it); the others an empty skeleton; plus a README", async () => {
    const dir = repo({ "models/a.sql": "select 1", "models/b.sql": "select 2", "src/x.py": "x=1", "src/y.py": "y=2", "src/z.py": "z=3" });
    const r = await init(dir);
    expect(r.code).toBe(0);
    expect(r.out).toContain("created  .github/instructions/python.instructions.md");
    expect(r.out).toContain("created  .github/guidelines/python.md");
    expect(r.out).toContain("created  .github/guidelines/logging.md");
    expect(r.out).toContain("created  .github/instructions/sql.instructions.md");
    const py = read(dir, ".github/instructions/python.instructions.md");
    expect(py).toBe('---\napplyTo: "**/*.py"\n---\n\nRead and follow the [Python guidelines](../guidelines/python.md).\n');
    expect(read(dir, ".github/guidelines/python.md")).toMatch(/^# Python guidelines\n[\s\S]*## Rules\n\n- Reuse first/);
    expect(read(dir, "AGENTS.md")).toContain("[pull request guidelines](.github/guidelines/pull-requests.md)");
    // no test files: no testing guideline; no pipeline YAML: no pipeline guideline
    expect(existsSync(join(dir, ".github/guidelines/testing.md"))).toBe(false);
    expect(existsSync(join(dir, ".github/guidelines/azure-pipelines-yaml.md"))).toBe(false);
    const sql = read(dir, ".github/instructions/sql.instructions.md");
    expect(sql).toContain("aihub does not invent rules");
    expect(sql).toMatch(/\n- \n- \n- \n$/); // a file type without a starter set: empty bullets, no invented rules
    expect(read(dir, ".github/instructions/sql.instructions.md")).toContain('applyTo: "**/*.sql"');
    expect(read(dir, ".github/instructions/README.md")).toContain("GitHub Copilot loads them automatically");
    expect(existsSync(join(dir, ".github/instructions/typescript.instructions.md"))).toBe(false);
  });

  it("a repository without known file types gets one general skeleton; Dutch team files are Dutch", async () => {
    const dir = repo();
    const r = await init(dir, ["--language", "nl"]);
    expect(r.out).toContain("created  .github/instructions/general.instructions.md");
    expect(read(dir, ".github/instructions/general.instructions.md")).toContain('applyTo: "**"');
    expect(read(dir, ".github/instructions/general.instructions.md")).toContain("# General-regels");
    expect(read(dir, ".github/instructions/README.md")).toContain("Instructies per bestandstype");
  });

  it("an existing instructions file is left untouched and reported as skipped", async () => {
    const mine = '---\napplyTo: "**/*.py"\n---\n# Our rules\n- use ruff\n';
    const dir = repo({ ".github/instructions/python.instructions.md": mine, "a.py": "1", "b.py": "2" });
    const r = await init(dir);
    expect(read(dir, ".github/instructions/python.instructions.md")).toBe(mine);
    expect(r.out).toContain("skipped  .github/instructions/python.instructions.md (exists)");
  });

  it("--no-instructions writes none", async () => {
    const dir = repo({ "a.py": "1", "b.py": "2" });
    await init(dir, ["--no-instructions"]);
    expect(existsSync(join(dir, ".github/instructions"))).toBe(false);
    expect(read(dir, "AGENTS.md")).not.toContain("instructions");
  });
});

describe("aihub init: AGENTS.md block", () => {
  it("creates AGENTS.md with the marked block (team file and PR template paths, English)", async () => {
    const dir = repo();
    const r = await init(dir);
    expect(r.out).toContain("created  AGENTS.md");
    const a = read(dir, "AGENTS.md");
    expect(a.startsWith("# AGENTS.md\n\n<!-- aihub:begin -->\n## Working with aihub\n")).toBe(true);
    expect(a).toContain("npm i -g @ferronhooi/aihub");
    expect(a).toContain("aihub skills install");
    expect(a).toContain(".agents/skills/_shared/references/team.yaml");
    expect(a).toContain(".azuredevops/pull_request_template.md");
    expect(a).toContain(".github/instructions/*.instructions.md");
    expect(a.trimEnd().endsWith("<!-- aihub:end -->")).toBe(true);
  });

  it("Dutch team: Dutch block", async () => {
    const dir = repo();
    await init(dir, ["--language", "nl"]);
    const a = read(dir, "AGENTS.md");
    expect(a).toContain("## Werken met aihub");
    expect(a).toContain("Teamkennis:");
  });

  it("an existing AGENTS.md without an aihub line gets the block appended, the rest untouched", async () => {
    const mine = "# Our rules\n\n- be kind\n";
    const dir = repo({ "AGENTS.md": mine });
    const r = await init(dir);
    expect(r.out).toContain("updated  AGENTS.md (aihub block appended)");
    const a = read(dir, "AGENTS.md");
    expect(a.startsWith(mine.trimEnd())).toBe(true);
    expect(a).toContain("<!-- aihub:begin -->");
    // the second run proposes nothing again
    const again = await init(dir);
    expect(again.out).toContain("skipped  AGENTS.md (it already mentions aihub)");
    expect(read(dir, "AGENTS.md")).toBe(a);
  });

  it("an AGENTS.md that already mentions aihub is not touched", async () => {
    const mine = "# Rules\n\nUse the aihub skills.\n";
    const dir = repo({ "AGENTS.md": mine });
    const r = await init(dir);
    expect(read(dir, "AGENTS.md")).toBe(mine);
    expect(r.out).toContain("skipped  AGENTS.md (it already mentions aihub)");
  });

  it("--no-agents-md leaves AGENTS.md alone; an existing PR template path is used in the block", async () => {
    const dir = repo({ ".azuredevops/pull_request_template.md": "## Samenvatting\n" });
    await init(dir, ["--no-agents-md"]);
    expect(existsSync(join(dir, "AGENTS.md"))).toBe(false);
    const dir2 = repo({ ".azuredevops/pull_request_template.md": "## Samenvatting\n" });
    await init(dir2);
    expect(read(dir2, "AGENTS.md")).toContain(".azuredevops/pull_request_template.md");
  });

  it("--dry-run shows what would be written and writes nothing", async () => {
    const dir = repo({ "a.py": "1", "b.py": "2" });
    const r = await init(dir, ["--dry-run"]);
    expect(r.out).toContain("would write");
    expect(r.out).toContain("AGENTS.md");
    expect(r.out).toContain(".github/instructions/python.instructions.md");
    expect(existsSync(join(dir, "AGENTS.md"))).toBe(false);
    expect(existsSync(join(dir, ".github/instructions"))).toBe(false);
  });
});

describe("aihub guidelines init: the generic starter set", () => {
  async function gInit(dir: string, args: string[]) {
    const { ctx, lines, errs } = ctxFor(dir, fakeFetch([]).fn);
    const code = await main(["guidelines", "init", "--no-pr", ...args], ctx);
    return { code, out: lines.join("\n"), errs: errs.join("\n") };
  }

  it("writes the topics the repository has, each guideline with an instruction; Dutch by default name, English with --language en; lint finds nothing; nothing names a team", async () => {
    const dir = repo({ "src/a.py": "1", "src/b.py": "2", "tests/test_a.py": "def test_a():\n    pass\n", "cicd/jobs/deploy.yml": "steps: []\n", "azure-pipelines.yml": "trigger: none\n" });
    const r = await gInit(dir, ["--language", "nl"]);
    expect(r.code).toBe(0);
    for (const t of ["maintaining-guidance", "python", "logging", "testing", "azure-pipelines-yaml", "pull-requests"]) {
      expect(r.out).toContain(`created  .github/guidelines/${t}.md`);
      if (t !== "pull-requests") expect(r.out).toContain(`created  .github/instructions/${t}.instructions.md`);
    }
    expect(r.out).toContain('add to AGENTS.md: "- Pull requests: [pull request guidelines](.github/guidelines/pull-requests.md)."');
    expect(read(dir, ".github/instructions/azure-pipelines-yaml.instructions.md")).toContain('applyTo: "cicd/**/*.yml,cicd/**/*.yaml,azure-pipelines.yml"');
    expect(read(dir, ".github/instructions/testing.instructions.md")).toContain("Lees en volg de [richtlijnen voor unittests](../guidelines/testing.md).");
    expect(read(dir, ".github/guidelines/python.md")).toContain("# Python-richtlijnen");
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-q", "-m", "starter"]);
    expect(lintGuidelines(dir, {})).toEqual([]);
    const show = formatGuidelines(collectGuidelines(dir, ["src/a.py"], {}));
    expect(show).toContain("[.github/guidelines/python.md] (via .github/instructions/python.instructions.md)");
    expect(show).toContain("[.github/guidelines/logging.md] (via .github/instructions/logging.instructions.md)");
    for (const f of readdirSync(join(dir, ".github/guidelines"))) expect(read(dir, `.github/guidelines/${f}`)).not.toMatch(/cdp|iqbs|ferron|contoso/i);
    // a second run creates nothing and touches nothing
    const again = await gInit(dir, ["--language", "nl"]);
    expect(again.out).toContain("skipped  .github/guidelines/python.md (exists)");
    expect(again.out).not.toContain("created");
  });

  it("--only picks topics, an unknown one names the topics; without a language it asks", async () => {
    const dir = repo({ "README.md": "x" });
    const a = await gInit(dir, ["--language", "en", "--only", "logging,testing"]);
    expect(a.out).toContain("created  .github/guidelines/logging.md");
    expect(read(dir, ".github/guidelines/logging.md")).toContain("# Logging and error messages");
    expect(a.out).not.toContain("python.md");
    const b = await gInit(dir, ["--language", "en", "--only", "cobol"]);
    expect(b.code).toBe(1);
    expect(b.errs).toContain("unknown guideline topic(s): cobol; the topics: maintaining-guidance, python, logging, testing, azure-pipelines-yaml, pull-requests");
    const c = await gInit(dir, []);
    expect(c.out).toContain("Language of the guidelines? nl | en");
  });
});
