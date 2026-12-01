import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { noisyLines } from "../src/lib/prNoise.js";
import { devOnlyUserActions, isDevOnlyFile, userActionValues } from "../src/lib/prUserActions.js";
import { commands, main } from "../src/router.js";
import { ctxFor, fakeFetch, makeRepo, sh, tmp, write, type Route } from "./helpers.js";

// A PR is described functionally: the goal, what changes for the user, the functional tests really done. Technical detail
// (test/lint counts, Ruff, guidelines notes, numbers of files, refs, exit codes) never goes in, also not via Context or branch notes.
const TEMPLATE = "## Samenvatting\n\n## Context\n\n## Tests\n\n## Gerelateerd\n";
const TEAM = `language: nl
repositories:
  - name: test-repo
    defaultTarget: main
robot:
  pipeline: synth-robot
  integrationBranch: integration
  suites:
    - name: bestellingen
      paths: ["src/flows/bestellingen/**"]
`;
const PR_BASE = "/ferron-org/test-project/_apis/git/repositories/test-repo/pullrequests";

// synthetic, in the shape of the real case: counts and tooling in a Context section
const TECHNICAL = [
  "Gerichte checks 318 passed, 4 reeds bestaande skips.",
  "Volledige suite: 512 passed, 4 bestaande skips; Ruff schoon.",
  "12 samenhangende bestanden tegenover origin/staging, totale PR 21 bestanden.",
  "Guidelines-notities: twee foutpositieven op de eerste regel; guidelines check exit 0.",
  "lint, format check en diff-check zonder bevindingen.",
];
const FUNCTIONAL = [
  "Een bestelling zonder afleveradres wordt nu geweigerd met de melding welk veld ontbreekt.",
  "Voorheen ging zo'n bestelling stil door en faalde de verzending een dag later.",
  "| Bestelling zonder adres | Robot-suite bestellingen | Geslaagd | run 4521 |",
  "Run 4521 passed on the integration branch.",
  "Nog niet uitgevoerd: de Robot-integratietest bestellingen (pipeline synth-robot) voor deze branch.",
];

function setup(flowChange: boolean | string = true) {
  const { dir } = makeRepo();
  write(dir, ".azuredevops/pull_request_template.md", TEMPLATE);
  write(dir, ".agents/skills/_shared/references/team.yaml", TEAM);
  sh(dir, ["add", "."]);
  sh(dir, ["commit", "-m", "chore: templates"]);
  sh(dir, ["push", "origin", "main"]);
  sh(dir, ["checkout", "-b", "feature/adrescheck"]);
  for (const f of typeof flowChange === "string" ? flowChange.split(",") : [flowChange ? "src/flows/bestellingen/check.py" : "docs/uitleg.md"]) write(dir, f, "x = 1\n");
  sh(dir, ["add", "."]);
  sh(dir, ["commit", "-m", "feat: adrescheck"]);
  return dir;
}

const routes = (posted: any[]): Route[] => [
  { match: new RegExp(PR_BASE + "\\?.*searchCriteria"), respond: () => ({ body: { value: [] } }) },
  { method: "POST", match: new RegExp(PR_BASE + "\\?"), respond: (c) => (posted.push(c.body), { body: { pullRequestId: 7 } }) },
];

const file = (text: string) => {
  const f = join(tmp(), "body.md");
  writeFileSync(f, text, "utf8");
  return f;
};

describe("technical noise lint (the counts and tooling of a real case, synthetic)", () => {
  it("catches test counts with skips, Ruff, lint/format/diff checks, guidelines notes, exit codes, file counts and refs", () => {
    for (const l of TECHNICAL) expect(noisyLines(`## Context\n${l}\n`), l).toHaveLength(1);
  });

  it("lets a functional description, a test row with a run id and the named not-run line through", () => {
    expect(noisyLines(`## Samenvatting\n${FUNCTIONAL.slice(0, 2).join("\n")}\n\n## Tests\n${FUNCTIONAL.slice(2).join("\n")}\n`)).toEqual([]);
  });
});

describe("pr create describes functionally", { timeout: 60_000 }, () => {
  it("refuses a Context full of counts and tooling; nothing is sent", async () => {
    const dir = setup();
    const posted: any[] = [];
    const { ctx, errs } = ctxFor(dir, fakeFetch(routes(posted)).fn);
    const code = await main(["pr", "create", "--body-file", file(`## Samenvatting\n${FUNCTIONAL[0]}\n\n## Context\n${TECHNICAL.join("\n")}\n`)], ctx, commands);
    expect(code).toBe(4);
    expect(errs.join("\n")).toContain("process noise");
    expect(errs.join("\n")).toContain("Ruff");
    expect(posted).toEqual([]);
  });

  it("a functional text goes through; the empty test section names the Robot suite this branch needs, and how to start it", async () => {
    const dir = setup();
    const posted: any[] = [];
    const { ctx, lines } = ctxFor(dir, fakeFetch(routes(posted)).fn);
    expect(await main(["pr", "create", "--body-file", file(`## Samenvatting\n${FUNCTIONAL[0]}\n\n## Context\n${FUNCTIONAL[1]}\n`)], ctx, commands)).toBe(0);
    const d: string = posted[0].description;
    expect(d).toContain(FUNCTIONAL[0]);
    expect(d).toContain("## Tests\n\nNog niet uitgevoerd: de Robot-integratietest bestellingen (pipeline synth-robot) voor deze branch.");
    expect(d).not.toMatch(/files? changed/);
    expect(lines.join("\n")).toContain("start it: aihub robot run --suite bestellingen");
    expect(noisyLines(d)).toEqual([]);
  });

  it("no Robot flow touched: the plain not-run line, no hint", async () => {
    const dir = setup(false);
    const posted: any[] = [];
    const { ctx, lines } = ctxFor(dir, fakeFetch(routes(posted)).fn);
    expect(await main(["pr", "create", "--summary-text", FUNCTIONAL[0]], ctx, commands)).toBe(0);
    expect(posted[0].description).toContain("## Tests\n\nNog niet uitgevoerd.");
    expect(lines.join("\n")).not.toContain("tests: not run yet");
  });

  it("branch notes go into Context without their technical lines; the answer says lines were left out", async () => {
    const dir = setup();
    const posted: any[] = [];
    const { ctx, lines } = ctxFor(dir, fakeFetch(routes(posted)).fn);
    expect(await main(["note", "add", `${FUNCTIONAL[1]}\n${TECHNICAL[0]}\n${TECHNICAL[2]}`], ctx, commands)).toBe(0);
    expect(await main(["pr", "create", "--summary-text", FUNCTIONAL[0]], ctx, commands)).toBe(0);
    const d: string = posted[0].description;
    expect(d).toContain(`## Context\n\n${FUNCTIONAL[1]}`);
    expect(d).not.toContain("318 passed");
    expect(d).not.toContain("origin/staging");
    expect(lines.join("\n")).toContain("left out of the branch notes (technical detail, not for the reviewer): 2 line(s)");
  });
});

describe("pr update says what technical detail is still in the PR", { timeout: 60_000 }, () => {
  const pr = (description: string) => ({ pullRequestId: 42, title: "t", status: "active", description, sourceRefName: "refs/heads/feature/adrescheck", targetRefName: "refs/heads/main" });
  const upd = (existing: any, patched: any[]): Route[] => [
    { match: new RegExp(PR_BASE + "/42\\?"), respond: () => ({ body: existing }) },
    { method: "PATCH", match: new RegExp(PR_BASE + "/42\\?"), respond: (c) => (patched.push(c.body), { body: {} }) },
    { match: /policy\/evaluations/, respond: () => ({ body: { value: [] } }) },
  ];

  it("an older Context with counts: updated, plus one line with the section, the lines and the command that rewrites it", async () => {
    const dir = setup();
    const patched: any[] = [];
    const existing = pr(`## Samenvatting\n\n${FUNCTIONAL[0]}\n\n## Context\n\n${TECHNICAL.join("\n")}\n\n## Tests\n\nNog niet uitgevoerd.\n`);
    const { ctx, lines } = ctxFor(dir, fakeFetch(upd(existing, patched)).fn);
    expect(await main(["pr", "update", "--pr", "42", "--section", "Samenvatting", "--append-text", FUNCTIONAL[1]], ctx, commands)).toBe(0);
    expect(patched).toHaveLength(1);
    const out = lines.join("\n");
    expect(out).toContain("technical detail still in the PR (5 line(s)");
    expect(out).toContain('--section "Context" --replace-file');
    expect(out).toContain("tests: not run yet: de Robot-integratietest bestellingen");
  });

  it("a functional PR with a real test row: no noise line, no tests hint", async () => {
    const dir = setup();
    const patched: any[] = [];
    const existing = pr(`## Samenvatting\n\n${FUNCTIONAL[0]}\n\n## Context\n\n${FUNCTIONAL[1]}\n\n## Tests\n\n| Test | Wat is getest | Resultaat | Bewijs |\n|---|---|---|---|\n${FUNCTIONAL[2]}\n`);
    const { ctx, lines } = ctxFor(dir, fakeFetch(upd(existing, patched)).fn);
    expect(await main(["pr", "update", "--pr", "42", "--section", "Context", "--append-text", "De melding staat in de taal van de klant."], ctx, commands)).toBe(0);
    const out = lines.join("\n");
    expect(out).not.toContain("technical detail");
    expect(out).not.toContain("tests: not run yet");
  });
});

// The user's own pair (shape only, synthetic content): a technical change to CI and integration tests, first described with
// noise and user actions meant for developers, then rewritten the way the user called "a well filled template".
const BEFORE = `## Summary
Integratietests draaien per branch op het juiste doel.

## Context
Raakt 8 samenhangende bestanden tegenover origin/staging; gerichte checks 196 passed, 2 reeds bestaande skips; Ruff schoon.

## Tests
Not run yet.

## Release metadata
- Change type: Fix
- Release summary: integratietests per branch.
- Required user actions: draai lokaal eerst de nieuwe testrunner en werk je pipeline-variabelen bij.
`;
const AFTER = `## Summary
Elke branch wordt nu op het juiste doel getest en de nieuwste run wint. Identieke code wordt niet opnieuw volledig getest, zodat tests elkaar niet meer in de weg zitten.

## Context
Start een tweede run op dezelfde branch terwijl de eerste nog loopt, dan stopt de oudere en telt alleen de nieuwste.

Is de code gelijk aan een run die al groen was op \`integration\`, dan wordt de volledige test overgeslagen; na een wijziging in de code draait hij juist wel.

Lokaal ziet een developer dezelfde keuze in de uitvoer van de testpipeline \`int-tests\`.

## Tests
Nog niet uitgevoerd: integratietest-run op de feature-branch met twee gelijktijdige runs.

## Release metadata
- Change type: Fix
- Release summary: integratietests kiezen per branch het juiste doel en de nieuwste run.
- Impact: dubbele en verouderde testruns verdwijnen; het gedrag voor gebruikers blijft gelijk.
- Required user actions: None
`;
const CI_ONLY = ["azure-pipelines-int.yml", "tests/integration/test_select.py", "ci/select_target.ps1"];

describe("the user's pair: before (noise, developer steps as user actions) and after (a well filled template)", () => {
  it("before: the lint finds the noise and the user-actions field is said for a CI/test-only change", () => {
    expect(noisyLines(BEFORE).length).toBeGreaterThanOrEqual(1);
    expect(devOnlyUserActions(BEFORE, CI_ONLY)).toContain('Required user actions: "draai lokaal eerst de nieuwe testrunner');
  });

  it("after: nothing to say (branch and pipeline names in code are fine; 'None' is the right user actions)", () => {
    expect(noisyLines(AFTER)).toEqual([]);
    expect(noisyLines("## Context\nDe run op `origin/feature/orders` gaat voor; pipeline `int-tests` op `integration` start daarna.\n")).toEqual([]);
    expect(noisyLines("## Context\nVergeleken met origin/staging blijft het gedrag gelijk.\n")).toHaveLength(1);
    expect(devOnlyUserActions(AFTER, CI_ONLY)).toBeUndefined();
    expect(userActionValues(AFTER)).toEqual([{ key: "Required user actions", value: "None" }]);
  });

  it("user actions for a product change are the author's call; CI, tests and tooling paths are developer-only", () => {
    expect(devOnlyUserActions(BEFORE, [...CI_ONLY, "src/orders/address.py"])).toBeUndefined();
    for (const f of [...CI_ONLY, ".github/workflows/ci.yml", "src/app.test.ts", "robot/orders.robot", "ruff.toml"]) expect(isDevOnlyFile(f), f).toBe(true);
    for (const f of ["src/orders/address.py", "jobs/orders.yaml", "dbt/models/orders.sql"]) expect(isDevOnlyFile(f), f).toBe(false);
  });

  it("a user-actions heading and a list under the key are read too; Geen and n.v.t. count as nothing", () => {
    expect(userActionValues("## Gebruikersacties\nGeen.\n")).toEqual([{ key: "Gebruikersacties", value: "Geen." }]);
    expect(userActionValues("## Release metadata\n**User actions:**\n- herstart de agent\n- Impact: geen\n")[0].value).toBe("- herstart de agent");
    expect(devOnlyUserActions("## Release metadata\n- Required user actions: n.v.t.\n", CI_ONLY)).toBeUndefined();
  });
});

describe("pr update on the user's pair (CI/test-only branch)", { timeout: 60_000 }, () => {
  const pr = (description: string) => ({ pullRequestId: 43, title: "t", status: "active", description, sourceRefName: "refs/heads/feature/adrescheck", targetRefName: "refs/heads/main" });
  const upd = (existing: any, patched: any[]): Route[] => [
    { match: new RegExp(PR_BASE + "/43\?"), respond: () => ({ body: existing }) },
    { method: "PATCH", match: new RegExp(PR_BASE + "/43\?"), respond: (c) => (patched.push(c.body), { body: {} }) },
    { match: /policy\/evaluations/, respond: () => ({ body: { value: [] } }) },
  ];

  it("before: updated, and the answer names the noise and the user-actions field", async () => {
    const dir = setup(CI_ONLY.join(","));
    const patched: any[] = [];
    const { ctx, lines } = ctxFor(dir, fakeFetch(upd(pr(BEFORE), patched)).fn);
    expect(await main(["pr", "update", "--pr", "43", "--section", "Summary", "--append-text", "De nieuwste run wint."], ctx, commands)).toBe(0);
    expect(patched).toHaveLength(1);
    const out = lines.join("\n");
    expect(out).toContain("technical detail still in the PR");
    expect(out).toContain("user actions filled for a change only developers notice");
  });

  it("after: updated, nothing said", async () => {
    const dir = setup(CI_ONLY.join(","));
    const patched: any[] = [];
    const { ctx, lines } = ctxFor(dir, fakeFetch(upd(pr(AFTER), patched)).fn);
    expect(await main(["pr", "update", "--pr", "43", "--section", "Summary", "--append-text", "De nieuwste run wint."], ctx, commands)).toBe(0);
    const out = lines.join("\n");
    expect(out).not.toContain("technical detail");
    expect(out).not.toContain("user actions filled");
    expect(out).not.toContain("tests: not run yet");
  });
});
