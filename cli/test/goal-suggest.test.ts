import { describe, expect, it } from "vitest";
import { commands, main } from "../src/router.js";
import { suggestGoal } from "../src/lib/goalSuggest.js";
import { ctxFor, fakeFetch, makeRepo, sh, write } from "./helpers.js";

describe("goal suggest: the goal an end-to-end run starts with", () => {
  it("done = PR to the target with the template, the integration test green, functional tests in the PR", () => {
    const g = suggestGoal({ story: 123, branch: "feature/123-x", target: "staging", nl: true, integration: { what: "pipeline integration_test op deze branch", command: "aihub pipeline run --name integration_test --branch feature/123-x" } });
    expect(g.text).toBe("Story #123 af: integratietest groen voor feature/123-x en de PR naar staging, functionele tests in de PR, template ingevuld.");
    expect(g.criteria[0]).toContain("Pull request van feature/123-x naar staging, het teamtemplate volledig ingevuld");
    expect(g.criteria[1]).toContain("Pipeline integration_test groen voor deze branch en/of de PR (starten: aihub pipeline run --name integration_test");
    expect(g.criteria[1]).toContain("aihub pipeline since-green");
    expect(g.criteria).toContain("Elk acceptatiecriterium van story #123 bewezen");
    expect(g.slash.startsWith("/goal Story #123 af:")).toBe(true);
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
    expect(out).toContain("goal: Story #77 af: integratietest groen voor feature/77-load en de PR naar staging");
    expect(out).toContain("2. Pipeline integration_test groen voor deze branch en/of de PR");
    expect(out).toContain("/goal Story #77 af:");
    expect(out).toContain("aihub goal set --id 77");
  });
});
