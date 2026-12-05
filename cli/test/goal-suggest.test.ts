import { describe, expect, it } from "vitest";
import { commands, main } from "../src/router.js";
import { formatGoalSuggestion, suggestGoal } from "../src/lib/goalSuggest.js";
import { ctxFor, fakeFetch, makeRepo, sh, write } from "./helpers.js";

describe("goal suggest: the goal an end-to-end run starts with", () => {
  it("done = PR to the target with the template, the integration test green, functional tests in the PR", () => {
    const g = suggestGoal({ story: 123, branch: "feature/123-x", target: "staging", nl: true, integration: { what: "pipeline integration_test op deze branch", command: "aihub pipeline run --name integration_test --branch feature/123-x" } });
    expect(g.text).toBe("Story #123 af: integratietest groen voor feature/123-x en de PR naar staging, functionele tests in de PR, template ingevuld.");
    expect(g.criteria[0]).toContain("Pull request van feature/123-x naar staging, het teamtemplate volledig ingevuld");
    expect(g.criteria[1]).toContain("Pipeline integration_test groen voor deze branch en/of de PR (starten: aihub pipeline run --name integration_test");
    expect(g.criteria[1]).toContain("aihub pipeline since-green");
    expect(g.criteria).toContain("Elk acceptatiecriterium van story #123 bewezen");
    expect(g.slash.startsWith("/goal Story #123 af (feature/123-x). Klaar als: 1) PR naar staging, template ingevuld;")).toBe(true);
    expect(g.set).toContain('aihub goal set --id 123 --text "Story #123 af:');
    expect(g.set.match(/--criterion/g)).toHaveLength(5);
  });

  it("aihub goal suggest on a story branch: the story from the branch, the team's target and integration pipeline", async () => {
    const { dir } = makeRepo();
    write(dir, ".agents/skills/_shared/references/team.yaml", "language: nl\nrepositories:\n  - name: " + dir.split(/[\\/]/).pop() + "\n    defaultTarget: staging\npipelines:\n  - name: integration_test\n    purpose: integratietest\n");
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-m", "team"]);
    sh(dir, ["switch", "-c", "feature/77-load"]);
    const { ctx, lines, errs } = ctxFor(dir, fakeFetch([]).fn);
    expect(await main(["goal", "suggest"], ctx, commands)).toBe(0);
    expect(errs).toEqual([]);
    const out = lines.join("\n");
    // one message to fill in and send: what will happen, at most 3 questions, the /goal line in it; after "ja" the goal set line
    const msg = out.split("\nBERICHT\n")[1].split("\nEINDE")[0];
    expect(msg.startsWith("**Wat er gaat gebeuren**\n- Probleem: <")).toBe(true);
    expect(msg).toContain("hooguit 3 vragen over echte keuzes");
    // short, so it is pasted whole; the full criteria are in the aihub goal
    expect(msg).toContain("\n/goal Story #77 af (feature/77-load). Klaar als: 1) PR naar staging, template ingevuld; 2) integratietest groen; 3) functionele tests in de PR; 4) criteria bewezen; 5) PR-pipeline groen, threads beantwoord; check: aihub goal check\n");
    expect(out).toContain('--criterion "Pipeline integration_test groen voor deze branch en/of de PR');
    expect(msg).toContain('Zeg "ja" om te starten');
    expect(out).toContain('na "ja" (of "direct", dan zonder op antwoord te wachten): aihub goal set --id 77');
    expect(out.startsWith("intake: lees eerst zelf de bestanden die je gaat raken")).toBe(true);
  });

  it("a PR that exists already is updated, not made again: the intake and the goal say so", () => {
    const pr = "https://dev.azure.com/o/p/_git/r/pullrequest/82775";
    const g = suggestGoal({ branch: "feature/fix-scd2", target: "staging", nl: true, pr });
    expect(g.criteria[0]).toBe(`De bestaande pull request ${pr} bijgewerkt, het teamtemplate volledig ingevuld (aihub pr update)`);
    expect(g.text.startsWith("feature/fix-scd2 af:")).toBe(true);
    expect(formatGoalSuggestion(g, true, pr)).toContain(`- PR: ${pr} bestaat al en wordt bijgewerkt`);
    expect(g.set).not.toContain("--id");
  });
});
