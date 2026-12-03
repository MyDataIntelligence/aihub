import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/router.js";
import { autopilotOn } from "../src/lib/goal.js";
import { observeSpawns } from "../src/lib/proc.js";
import { ctxFor, fakeFetch, makeRepo, sh, tmp, write } from "./helpers.js";

/** A free task's set (no story): the set file names the task. */
function taskSet() {
  const set = join(tmp("aihub-sets-"), "task-integratie-van-zip-bestand");
  mkdirSync(set, { recursive: true });
  writeFileSync(join(set, ".aihub-set.json"), JSON.stringify({ story: 0, branch: "feature/zip", task: { id: "task-integratie-van-zip-bestand", title: "Integratie van zip-bestand" }, repos: [] }));
  const c = ctxFor(set, fakeFetch([]).fn);
  c.ctx.env = { ...c.ctx.env, AIHUB_AUTOPILOT: "" };
  return { set, ...c };
}

describe("a goal without a story (a free task)", () => {
  it("goal set without --id: the task's id; criteria from the command or a file; check never fails for want of a story", async () => {
    const t = taskSet();
    const crit = join(tmp(), "TASK.md");
    writeFileSync(crit, "# Zip\n\n- [ ] the zip is read\n- [ ] the import table is filled\n");
    expect(await main(["goal", "set", "--text", "Integratie van zip-bestand", "--criteria-file", crit], t.ctx)).toBe(0);
    expect(t.lines[0]).toContain("task task-integratie-van-zip-bestand goal (active): Integratie van zip-bestand");
    expect(autopilotOn(t.ctx)).toBe(true);
    t.lines.length = 0;
    expect(await main(["goal", "check", "--json"], t.ctx)).toBe(0);
    const c1 = JSON.parse(t.lines[0]);
    expect(c1).toMatchObject({ id: "task-integratie-van-zip-bestand", reached: false, state: "active" });
    expect(c1.missing).toEqual(["criterion 1 not proven: the zip is read", "criterion 2 not proven: the import table is filled"]);
    // the criteria are recorded with goal criterion (or criteria record --id task-…)
    expect(await main(["goal", "criterion", "--n", "1", "--result", "pass", "--evidence", "test_read_zip"], t.ctx)).toBe(0);
    expect(await main(["criteria", "record", "--id", "task-integratie-van-zip-bestand", "--criterion", "2", "--result", "pass", "--evidence", "test_import"], t.ctx)).toBe(0);
    t.lines.length = 0;
    expect(await main(["goal", "check", "--json"], t.ctx)).toBe(0);
    expect(JSON.parse(t.lines[0])).toMatchObject({ reached: true, state: "done", by: "2/2 criteria passed" });
    expect(autopilotOn(t.ctx)).toBe(false);
  });

  it("no criteria: not reached, with the fact what to do; goal done without --id works on this folder's goal", async () => {
    const t = taskSet();
    await main(["goal", "set", "--text", "Integratie van zip-bestand"], t.ctx);
    t.lines.length = 0;
    expect(await main(["goal", "check"], t.ctx)).toBe(0);
    expect(t.lines[0]).toContain("goal not reached: Integratie van zip-bestand\nnote: the goal has no criteria of its own: when it is done, run aihub goal done");
    expect(await main(["goal", "done"], t.ctx)).toBe(0);
    t.lines.length = 0;
    await main(["goal", "check", "--json"], t.ctx);
    expect(JSON.parse(t.lines[0])).toMatchObject({ reached: true, state: "done" });
  });

  it("in a plain clone without a set: the task id from the text; unpushed commits and changes are what is missing", async () => {
    const { dir } = makeRepo();
    const c = ctxFor(dir, fakeFetch([]).fn);
    c.ctx.env = { ...c.ctx.env, AIHUB_AUTOPILOT: "" };
    await main(["goal", "set", "--text", "Fix the CSV export", "--criterion", "the export has a header"], c.ctx);
    expect(c.lines[0]).toContain("task task-fix-the-csv-export goal (active)");
    expect(JSON.parse(readFileSync(join(dir, ".git", "aihub", "run-task-fix-the-csv-export.json"), "utf8")).goal.criteria).toEqual([{ text: "the export has a header" }]);
    write(dir, "a.txt", "x\n");
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-m", "local"]);
    write(dir, "b.txt", "y\n");
    await main(["goal", "criterion", "--n", "1", "--result", "pass", "--evidence", "test_header"], c.ctx);
    c.lines.length = 0;
    await main(["goal", "check", "--json"], c.ctx);
    const r = JSON.parse(c.lines[0]);
    expect(r.reached).toBe(false);
    expect(r.missing.join("; ")).toMatch(/1 commit\(s\) not pushed; .*uncommitted changes/);
  });
});

describe("goal check: the process budget per repository (audit 2026-12-03)", () => {
  it("one git status per repository; origin/<branch> only when the branch has no upstream", async () => {
    const { dir } = makeRepo();
    const c = ctxFor(dir, fakeFetch([]).fn);
    c.ctx.env = { ...c.ctx.env, AIHUB_AUTOPILOT: "" };
    await main(["goal", "set", "--text", "Fix the CSV export", "--criterion", "the export has a header"], c.ctx);
    await main(["goal", "criterion", "--n", "1", "--result", "pass", "--evidence", "test_header"], c.ctx);
    write(dir, "a.txt", "x\n");
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-m", "local"]);
    write(dir, "b.txt", "y\n");
    const check = async () => {
      const gits: string[] = [];
      c.lines.length = 0;
      observeSpawns((cmd, a) => void (/(^|[\\/])git(\.exe)?$/i.test(cmd) && gits.push(a.join(" "))));
      try {
        await main(["goal", "check", "--json"], c.ctx);
      } finally {
        observeSpawns(undefined);
      }
      return { r: JSON.parse(c.lines[0]), gits: gits.filter((g) => /^(status|rev-list|branch)\b/.test(g)) };
    };
    const noUpstream = await check();
    expect(noUpstream.r.missing.join("; ")).toMatch(/1 commit\(s\) not pushed; .*uncommitted changes/);
    expect(noUpstream.gits).toEqual(["status --porcelain=v2 --branch", "rev-list --count origin/main..HEAD"]);
    sh(dir, ["branch", "-u", "origin/main"]);
    const withUpstream = await check();
    expect(withUpstream.r.missing.join("; ")).toMatch(/1 commit\(s\) not pushed; .*uncommitted changes/);
    expect(withUpstream.gits).toEqual(["status --porcelain=v2 --branch"]);
  });
});
