import { describe, expect, it } from "vitest";
import { commands, main } from "../src/router.js";
import { provenLine } from "../src/lib/e2e/prSection.js";
import { countsOf, localRuns, localTestsTable, recordLocalRun } from "../src/lib/localTests.js";
import { withLocalRuns } from "../src/lib/prDescription.js";
import { testChanged } from "../src/lib/testChanged.js";
import { ctxFor, fakeFetch, makeRepo, sh, write, type Route } from "./helpers.js";

const DEFAULT = "## Summary\n\n## Changes\n\n## Tests\n";
const BRANCH_BLOCK = "## Release metadata\n- Release: \n- Rollback plan: \n";
const PR_BASE = "/ferron-org/test-project/_apis/git/repositories/test-repo/pullrequests";

function setup() {
  const { dir } = makeRepo();
  write(dir, ".azuredevops/pull_request_template.md", DEFAULT);
  write(dir, ".azuredevops/pull_request_template/branches/staging.md", BRANCH_BLOCK);
  write(dir, "tests/test_export.py", "def test_x():\n    assert True\n");
  sh(dir, ["add", "."]);
  sh(dir, ["commit", "-m", "chore: templates"]);
  sh(dir, ["push", "origin", "main"]);
  sh(dir, ["branch", "staging"]);
  sh(dir, ["push", "origin", "staging"]);
  sh(dir, ["checkout", "-b", "feature/export"]);
  write(dir, "export.py", "print('x')\n");
  sh(dir, ["add", "."]);
  sh(dir, ["commit", "-m", "feat: export"]);
  return dir;
}

const routes = (posted: any[]): Route[] => [
  { match: new RegExp(PR_BASE + "\\?.*searchCriteria"), respond: () => ({ body: { value: [] } }) },
  { method: "POST", match: new RegExp(PR_BASE + "\\?"), respond: (c) => (posted.push(c.body), { body: { pullRequestId: 7 } }) },
];

describe("persona round 3: the PR says what really happened", () => {
  it("1) the block of a branch template keeps its own lines when nobody fills them", async () => {
    const dir = setup();
    const posted: any[] = [];
    const { ctx, lines } = ctxFor(dir, fakeFetch(routes(posted)).fn);
    expect(await main(["pr", "create", "--target", "staging", "--summary-text", "Adds the export."], ctx, commands)).toBe(0);
    const d: string = posted[0].description;
    expect(d).toMatch(/## Release metadata\n\n(<!--[^>]*-->\n)?- Release:\s*\n- Rollback plan:/);
    expect(d.trimEnd().endsWith("- Rollback plan:")).toBe(true);
    // the PR is not reported as ready while the block is empty: the answer names it with the command that fills it
    // (fields without a value to derive, "Release" and "Rollback plan", stay empty: aihub pr fill with --set, or prose with pr update)
    expect(lines.join("\n")).toContain('required and empty: Release metadata (fill with: aihub pr fill --section "Release metadata"; a value: --set "<field>=<value>"; prose: aihub pr update --section "Release metadata" --replace-file <file>)');
  });

  it("1b) an empty section marked optional / optioneel is never reported as required and empty (live check 2.0.5)", async () => {
    const dir = setup();
    // the template is read from the target branch
    sh(dir, ["checkout", "main"]);
    write(dir, ".azuredevops/pull_request_template.md", "## Summary\n\n## Changes\n\n## Tests\n\n## Afspraken met de klant\n\n## Migratie (optioneel)\n\n## Notes (optional)\n");
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-m", "chore: optional sections"]);
    sh(dir, ["push", "origin", "main"]);
    sh(dir, ["checkout", "feature/export"]);
    const { ctx, lines } = ctxFor(dir, fakeFetch(routes([])).fn);
    expect(await main(["pr", "create", "--target", "main", "--summary-text", "Adds the export.", "--dry-run", "--json"], ctx, commands)).toBe(0);
    const out = JSON.parse(lines.find((l) => l.startsWith("{")) ?? "{}");
    expect(out.requiredEmpty).toEqual(["Afspraken met de klant"]);
  });

  it("2) a local run of aihub test changed --run is kept for aihub, but never lands in the PR: the test table holds only functional tests (work laptop, 2026-11-30)", async () => {
    const dir = setup();
    const { ctx } = ctxFor(dir, fakeFetch(routes([])).fn);
    // the runner prints a pytest summary; the counts are read from it
    testChanged(ctx, { base: "main", run: true }, () => ({ code: 0, output: "tests/test_export.py ...\n===== 3 passed in 0.12s =====" }));
    const runs = localRuns(dir, "feature/export");
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ exit: 0, passed: 3, branch: "feature/export" });
    const posted: any[] = [];
    const { ctx: c2 } = ctxFor(dir, fakeFetch(routes(posted)).fn);
    expect(await main(["pr", "create", "--target", "staging", "--summary-text", "Adds the export."], c2, commands)).toBe(0);
    const d: string = posted[0].description;
    expect(d).not.toMatch(/pytest|3 passed|local, `/);
    expect(d).toMatch(/Not run yet/);
  });

  it("2) a local run that names a criterion proves it in the criteria table (labelled local)", () => {
    const st = { id: 1, total: 2, proven: 0, stateFile: "", criteria: [{ n: 1, text: "Export per dag", result: "notrun" }, { n: 2, text: "Retry", result: "notrun" }] } as never;
    const out = withLocalRuns(st, [{ command: "pytest tests/test_export.py", exit: 0, passed: 3, durationMs: 1200, at: "2026-11-29T10:00:00Z", head: "abcdef1234", branch: "f", files: ["export.py"], criterion: 1 }], true);
    expect(out.proven).toBe(1);
    expect((out as any).criteria[0].evidence).toMatch(/^lokaal, `pytest tests\/test_export.py`, .*commit abcdef1, 1s: 3 geslaagd$/);
  });

  it("2) counts from pytest, vitest and dbt; the table without runs is nothing", () => {
    expect(countsOf("=== 3 passed, 1 failed, 2 skipped in 0.4s ===")).toEqual({ passed: 3, failed: 1, skipped: 2 });
    expect(countsOf(" Tests  12 passed (12)\n Duration 1s")).toMatchObject({ passed: 12 });
    expect(countsOf("Done. PASS=5 WARN=0 ERROR=1 SKIP=0 TOTAL=6")).toEqual({ passed: 5, failed: 1, skipped: 0 });
    expect(localTestsTable([], true)).toBeUndefined();
  });

  it("3) --anyway: the line above the criteria says the PR is not a draft at the user's request; a draft says it stays one", () => {
    const st = { id: 1, total: 2, proven: 1, stateFile: "", criteria: [{ n: 1, text: "a", result: "pass" }, { n: 2, text: "b", result: "notrun" }] } as never;
    expect(provenLine(st, "en", { anyway: true })).toMatch(/made anyway at the user's request, not as a draft\.$/);
    expect(provenLine(st, "nl", { anyway: true })).toMatch(/op verzoek van de gebruiker toch gemaakt, niet als concept\.$/);
    expect(provenLine(st, "en", { draft: true })).toMatch(/stays a draft until that is proven\.$/);
  });

  it("the store is per branch and a new run of a command replaces the older one", () => {
    const dir = setup();
    const base = { exit: 0, durationMs: 1, at: "2026-11-29T10:00:00Z", head: "a", branch: "b", files: [] };
    recordLocalRun(dir, { ...base, command: "pytest", passed: 1 });
    recordLocalRun(dir, { ...base, command: "pytest", passed: 2 });
    recordLocalRun(dir, { ...base, command: "dbt build", passed: 4 });
    expect(localRuns(dir, "b").map((r) => [r.command, r.passed])).toEqual([["pytest", 2], ["dbt build", 4]]);
    expect(localRuns(dir, "other")).toEqual([]);
  });
});
