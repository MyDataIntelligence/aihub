import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { main } from "../src/router.js";
import { importGuidelines, personalSettings, readZip } from "../src/lib/personalGuidelines.js";
import { collectGuidelines, formatGuidelines } from "../src/lib/guidelines.js";
import { ctxFor, fakeFetch, makeRepo, sh, tmp, write } from "./helpers.js";

vi.setConfig({ testTimeout: 30_000 });

/** A minimal zip writer (deflated entries) for the import test. */
function zipOf(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = deflateRawSync(Buffer.from(text, "utf8"));
    const n = Buffer.from(name, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(Buffer.byteLength(text), 22);
    local.writeUInt16LE(n.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(Buffer.byteLength(text), 24);
    central.writeUInt16LE(n.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, n, data);
    centrals.push(central, n);
    offset += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

const PY_RULES = '# Python\n\n## Rules\n\n- Parse JSON with decode_json, never json.loads. <!-- check: forbid "json\\.loads\\(" in scripts/**/*.py except scripts/helpers.py -->\n- Raise the team error for a failure the user can fix.\n';
const PY_INSTR = '---\napplyTo: "scripts/*.py,scripts/**/*.py"\n---\n\nRead and follow [Python guidelines](../guidelines/python.md).\n';

/** The revised package as it ships: per repository under bestanden/<repo>/.github/... */
const PACKAGE: Record<string, string> = {
  "guidelines-herzien/LEESMIJ.md": "read me",
  "guidelines-herzien/bestanden/test-repo/.github/guidelines/python.md": PY_RULES,
  "guidelines-herzien/bestanden/test-repo/.github/instructions/python.instructions.md": PY_INSTR,
  "guidelines-herzien/bestanden/test-repo/AGENTS.md": "- not imported: the repository's own AGENTS.md stays the repository's",
  "guidelines-herzien/bestanden/other-repo/.github/guidelines/yaml.md": "## Rules\n\n- Keys in snake_case.\n",
  "guidelines-herzien/bestanden/other-repo/.github/instructions/yaml.instructions.md": '---\napplyTo: "**/*.yml"\n---\n\nRead and follow [YAML](../guidelines/yaml.md).\n',
  "guidelines-herzien/hulpmiddelen/ruff-personal.toml": 'extend = "pyproject.toml"\n',
};

function repoWithoutGuidance() {
  const { dir } = makeRepo();
  for (const [k, v] of [["user.name", "Test"], ["user.email", "test@example.com"], ["commit.gpgsign", "false"], ["core.autocrlf", "false"]]) sh(dir, ["config", k, v]);
  write(dir, "scripts/load.py", "def load():\n    return 1\n");
  write(dir, "scripts/helpers.py", "import json\n\ndef decode_json(raw):\n    return json.loads(raw)\n");
  sh(dir, ["add", "."]);
  sh(dir, ["commit", "-q", "-m", "code"]);
  sh(dir, ["push", "-q", "origin", "main"]);
  sh(dir, ["fetch", "-q", "origin"]);
  return dir;
}

describe("personal guidelines: a folder outside the repository, from the user's settings", () => {
  it("import takes a package (zip or folder) into the personal folder per repository, sets the folder in the settings, keeps the user's own edits", async () => {
    const dir = repoWithoutGuidance();
    const src = join(tmp(), "guidelines-herzien.zip");
    writeFileSync(src, zipOf(PACKAGE));
    expect([...readZip(readFileSync(src)).keys()]).toContain("guidelines-herzien/bestanden/test-repo/.github/guidelines/python.md");
    const personal = join(tmp(), "my-guidelines");
    const { ctx, lines } = ctxFor(dir, fakeFetch([]).fn);
    expect(await main(["guidelines", "import", src, "--to", personal], ctx)).toBe(0);
    const out = lines.join("\n");
    expect(out).toContain("imported 4 file(s)");
    expect(out).toContain("(per repository: test-repo, other-repo)");
    expect(existsSync(join(personal, "test-repo/.github/guidelines/python.md"))).toBe(true);
    expect(existsSync(join(personal, "test-repo/AGENTS.md"))).toBe(false);
    expect(existsSync(join(personal, "ruff-personal.toml"))).toBe(false); // a Ruff config is made per repository with gen_ruff_fragment --standalone
    expect(personalSettings(ctx.env)?.dir.replace(/\\/g, "/")).toBe(personal.replace(/\\/g, "/"));
    // the user's own edit stays; --force overwrites
    writeFileSync(join(personal, "test-repo/.github/guidelines/python.md"), "## Rules\n\n- my own rule\n");
    const again = importGuidelines(src, personal);
    expect(again.skipped.map((s) => s.path)).toContain("test-repo/.github/guidelines/python.md");
    expect(readFileSync(join(personal, "test-repo/.github/guidelines/python.md"), "utf8")).toContain("my own rule");
    // a folder works the same
    const folder = join(tmp(), "pkg");
    for (const [n, t] of Object.entries(PACKAGE)) {
      mkdirSync(join(folder, n, ".."), { recursive: true });
      writeFileSync(join(folder, n), t);
    }
    expect(importGuidelines(folder, join(tmp(), "p2")).repos).toEqual(expect.arrayContaining(["test-repo", "other-repo"]));
  });

  it("show and check use the personal rules of this repository (its subfolder) and the general ones; the check markers work; another repository's set stays out", async () => {
    const dir = repoWithoutGuidance();
    const personal = join(tmp(), "mine");
    const zip = join(tmp(), "pkg.zip");
    writeFileSync(zip, zipOf(PACKAGE));
    importGuidelines(zip, personal);
    write(personal, "guidelines/general.md", "## Rules\n\n- Every rule here applies to every repository.\n");
    write(personal, "instructions/general.instructions.md", '---\napplyTo: "**"\n---\n\nRead [general](../guidelines/general.md).\n');
    const p = { dir: personal, linters: [] };
    const text = formatGuidelines(collectGuidelines(dir, ["scripts/load.py"], {}, p));
    expect(text).toContain("[personal:test-repo/.github/guidelines/python.md] (via personal:test-repo/.github/instructions/python.instructions.md)");
    expect(text).toContain("- Parse JSON with decode_json, never json.loads.");
    expect(text).toContain("[personal/guidelines/general.md]");
    expect(text).not.toContain("snake_case");
    // check: through the settings of the command, the marker of the personal rule notes the changed line
    const { ctx, lines } = ctxFor(dir, fakeFetch([]).fn);
    write(ctx.env.AIHUB_CONFIG_HOME!, "settings.json", JSON.stringify({ personalGuidelines: { dir: personal } }));
    sh(dir, ["switch", "-q", "-c", "feature/1-json"]);
    write(dir, "scripts/load.py", "import json\n\ndef load(raw):\n    return json.loads(raw)\n");
    expect(await main(["guidelines", "check", "--base", "main", "--json"], ctx)).toBe(0);
    const notes = JSON.parse(lines[0]).notes.filter((n: { source: string }) => n.source === "guideline");
    expect(notes).toEqual([{ source: "guideline", file: "scripts/load.py", line: 4, message: "Parse JSON with decode_json, never json.loads. (personal:test-repo/.github/guidelines/python.md:5)" }]);
  });

  it("the repository wins over a personal guideline with the same name, and says so", () => {
    const dir = repoWithoutGuidance();
    write(dir, ".github/instructions/python.instructions.md", PY_INSTR);
    write(dir, ".github/guidelines/python.md", "## Rules\n\n- The repository's own Python rule.\n");
    const personal = join(tmp(), "mine");
    write(personal, "test-repo/.github/instructions/python.instructions.md", PY_INSTR);
    write(personal, "test-repo/.github/guidelines/python.md", PY_RULES);
    const text = formatGuidelines(collectGuidelines(dir, ["scripts/load.py"], {}, { dir: personal, linters: [] }));
    expect(text).toContain("The repository's own Python rule.");
    expect(text).not.toContain("decode_json");
    expect(text).toContain("(personal:test-repo/.github/guidelines/python.md left out: the repository has its own .github/guidelines/python.md, which wins)");
  });

  it("personal linters run in check with {dir} for the personal folder; lint checks the personal files too", async () => {
    const dir = repoWithoutGuidance();
    const personal = join(tmp(), "mine");

    write(personal, "stub.js", "const fs=require('fs');for(const f of process.argv.slice(2)){fs.readFileSync(f,'utf8').split(/\\r?\\n/).forEach((l,i)=>{if(l.includes('TODO'))console.log(f+':'+(i+1)+': TODO left')})}");
    write(personal, "test-repo/.github/instructions/sql.instructions.md", '---\napplyTo: "models/**/*.sql"\n---\n\nRead [SQL](../guidelines/sql.md) and [gone](../guidelines/gone.md).\n');
    write(personal, "test-repo/.github/guidelines/sql.md", "# SQL\n\n- no rules section\n");
    const { ctx, lines, errs } = ctxFor(dir, fakeFetch([]).fn);
    write(ctx.env.AIHUB_CONFIG_HOME!, "settings.json", JSON.stringify({ personalGuidelines: { dir: personal, linters: [{ name: "todo-stub", command: 'node "{dir}/stub.js" {files}', files: ["**/*.py"] }] } }));
    expect(personalSettings(ctx.env)!.linters[0].command).toBe(`node "${personal.replace(/\\/g, "/")}/stub.js" {files}`);
    sh(dir, ["switch", "-q", "-c", "feature/2-todo"]);
    write(dir, "scripts/load.py", "def load():\n    return 2  # TODO later\n");
    expect(await main(["guidelines", "check", "--base", "main"], ctx)).toBe(1);
    expect(lines.join("\n")).toContain("- todo-stub: scripts/load.py:2: TODO left");
    expect(errs.join("\n")).toContain("guideline violations on the changed lines");
    lines.length = 0;
    expect(await main(["guidelines", "lint"], ctx)).toBe(1);
    const out = lines.join("\n");
    expect(out).toContain("personal:test-repo/.github/instructions/sql.instructions.md: applyTo models/**/*.sql fits no file in this repository");
    expect(out).toContain("personal:test-repo/.github/instructions/sql.instructions.md: the link to .github/guidelines/gone.md goes nowhere");
    expect(out).toContain("personal:test-repo/.github/guidelines/sql.md: no ## Rules section");
  });
});
