import { describe, expect, it } from "vitest";
import type { Facts } from "../src/lib/prFill.js";
import { prTitle, shortTitle } from "../src/lib/prTitle.js";
import { ownedByAihub, planTitle } from "../src/lib/prTitleCurrent.js";
import { titleLevelConfig } from "../src/lib/prTitleLevel.js";
import { commands, main } from "../src/router.js";
import { ctxFor, fakeFetch, makeRepo, sh, write, type Route } from "./helpers.js";

// The PR title follows what the PR does (the user: "hij moet sowieso altijd de PR-titel bijwerken"); a hand-written title stays.
const facts = (o: Partial<Facts> = {}): Facts => ({ branch: "feature/export", commits: ["feat: export per dag"], files: ["src/export.py"], description: "", nl: true, ...o });
const rule = titleLevelConfig({ pullRequest: { titleReleaseLevel: { enabled: true } } })!;

describe("the title rule", () => {
  it("a summary sentence is a short title; a pattern can use {type} and {summary}", () => {
    expect(shortTitle("De export maakt nu een bestand per dag.")).toBe("De export maakt nu een bestand per dag");
    expect(shortTitle("a ".repeat(60)).length).toBeLessThanOrEqual(80);
    expect(shortTitle("The order export now also handles days without orders: such a day gives an empty file instead of an error.")).toBe("The order export now also handles days without orders");
    expect(prTitle({ branch: "feature/export", firstCommit: "feat: export", summary: "Een bestand per dag." })).toBe("Een bestand per dag");
    expect(prTitle({ branch: "feature/export", firstCommit: "feat(export): x", summary: "Een bestand per dag.", pattern: "{type}: {summary}" })).toBe("feat: Een bestand per dag");
    expect(prTitle({ branch: "bugfix/leeg", summary: "Een lege dag geeft een leeg bestand.", pattern: "{type}: {summary}" })).toBe("fix: Een lege dag geeft een leeg bestand");
    // the story still wins when there is one (unchanged)
    expect(prTitle({ branch: "feature/4711-x", storyId: 4711, storyTitle: "Export per dag", summary: "x." })).toBe("4711 Export per dag");
  });

  it("aihub's title: the one it wrote last, else one its rule gives; the level does not count", () => {
    expect(ownedByAihub("[Release minor] Export per dag", "Export per dag", [], rule)).toBe(true);
    expect(ownedByAihub("Mijn eigen titel", "Export per dag", ["Mijn eigen titel"])).toBe(false);
    expect(ownedByAihub("feat: export per dag", undefined, ["feat: export per dag"])).toBe(true);
    expect(ownedByAihub("Mijn eigen titel", undefined, ["feat: export per dag"])).toBe(false);
  });

  it("aihub's title follows the PR (old -> new, with the level); a hand-written one keeps its words, gets the level and a proposal", () => {
    const own = planTitle({ current: "[Release minor] Een bestand per dag", stored: "[Release minor] Een bestand per dag", candidates: [], functional: "Een lege dag geeft een leeg bestand", rule, facts: facts(), changeType: "bugfix" });
    expect(own).toMatchObject({ changed: true, owned: true, title: "[Release patch] Een lege dag geeft een leeg bestand" });
    expect(own.note).toBe('title: "[Release minor] Een bestand per dag" -> "[Release patch] Een lege dag geeft een leeg bestand" (level: Change type bugfix -> patch; or: major, minor)');
    const hand = planTitle({ current: "Export: nieuwe opzet", stored: "Een bestand per dag", candidates: [], functional: "Een lege dag geeft een leeg bestand", rule, facts: facts(), changeType: "bugfix", prRef: 42 });
    expect(hand).toMatchObject({ changed: true, owned: false, title: "[Release patch] Export: nieuwe opzet" });
    expect(hand.note).toContain('title written by hand, kept; aihub would give "[Release patch] Een lege dag geeft een leeg bestand"');
    const plain = planTitle({ current: "Export: nieuwe opzet", stored: "Een bestand per dag", candidates: [], functional: "Een lege dag geeft een leeg bestand", facts: facts() });
    expect(plain).toMatchObject({ changed: false, title: "Export: nieuwe opzet" });
  });
});

const PR_BASE = "/ferron-org/test-project/_apis/git/repositories/test-repo/pullrequests";
const TEMPLATE = "## Samenvatting\n\n## Tests\n";

function setup() {
  const { dir } = makeRepo();
  write(dir, ".azuredevops/pull_request_template.md", TEMPLATE);
  write(dir, ".agents/skills/_shared/references/team.yaml", "language: nl\nrepositories:\n  - name: test-repo\n    defaultTarget: main\n");
  sh(dir, ["add", "."]);
  sh(dir, ["commit", "-m", "chore: templates"]);
  sh(dir, ["push", "origin", "main"]);
  sh(dir, ["checkout", "-b", "feature/export"]);
  write(dir, "src/export.py", "x = 1\n");
  sh(dir, ["add", "."]);
  sh(dir, ["commit", "-m", "feat: export per dag"]);
  return dir;
}

const OLD = "## Samenvatting\n\nDe export maakt nu een bestand per dag.\n\n## Tests\n\nNog niet uitgevoerd.\n";
const routes = (title: string, stored: string | undefined, patched: any[], props: any[]): Route[] => [
  { match: new RegExp(PR_BASE + "/42\\?"), respond: () => ({ body: { pullRequestId: 42, title, status: "active", description: OLD, sourceRefName: "refs/heads/feature/export", targetRefName: "refs/heads/main" } }) },
  { method: "PATCH", match: new RegExp(PR_BASE + "/42\\?"), respond: (c) => (patched.push(c.body), { body: {} }) },
  { match: /pullRequests\/42\/properties/, respond: () => ({ body: { count: 1, value: stored ? { "aihub.title": { $type: "System.String", $value: stored } } : {} } }) },
  { method: "PATCH", match: /pullRequests\/\d+\/properties/, respond: (c) => (props.push(c.body), { body: {} }) },
  { match: /policy\/evaluations/, respond: () => ({ body: { value: [] } }) },
  { match: /pullRequests\/42\/commits/, respond: () => ({ body: { value: [{ commitId: "c1", comment: "feat: export per dag" }] } }) },
];
const NEW = "De export geeft voor een lege dag nu een leeg bestand. Zo faalt de nachtelijke run niet meer.";

describe("pr update / create keep the title in line with the PR", { timeout: 60_000 }, () => {
  it("pr update with a new summary: aihub's title follows it (old -> new) and is remembered", async () => {
    const dir = setup();
    const patched: any[] = [];
    const props: any[] = [];
    const { ctx, lines } = ctxFor(dir, fakeFetch(routes("De export maakt nu een bestand per dag", "De export maakt nu een bestand per dag", patched, props)).fn);
    expect(await main(["pr", "update", "--pr", "42", "--section", "Samenvatting", "--replace-text", NEW], ctx, commands)).toBe(0);
    expect(patched[0].title).toBe("De export geeft voor een lege dag nu een leeg bestand");
    expect(lines.join("\n")).toContain('title: "De export maakt nu een bestand per dag" -> "De export geeft voor een lege dag nu een leeg bestand"');
    expect(props[0]).toEqual([{ op: "add", path: "/aihub.title", value: "De export geeft voor een lege dag nu een leeg bestand" }]);
  });

  it("a title the user changed by hand stays; the answer shows what aihub would give", async () => {
    const dir = setup();
    const patched: any[] = [];
    const props: any[] = [];
    const { ctx, lines } = ctxFor(dir, fakeFetch(routes("Export: nieuwe opzet (handmatig)", "De export maakt nu een bestand per dag", patched, props)).fn);
    expect(await main(["pr", "update", "--pr", "42", "--section", "Samenvatting", "--replace-text", NEW], ctx, commands)).toBe(0);
    expect(patched[0].title).toBeUndefined();
    expect(props).toEqual([]);
    expect(lines.join("\n")).toContain('title written by hand, kept; aihub would give "De export geeft voor een lege dag nu een leeg bestand"');
  });

  it("a PR from before the property: a title aihub's rule gives (the first commit) counts as aihub's", async () => {
    const dir = setup();
    const patched: any[] = [];
    const { ctx } = ctxFor(dir, fakeFetch(routes("feat: export per dag", undefined, patched, [])).fn);
    expect(await main(["pr", "update", "--pr", "42", "--section", "Samenvatting", "--replace-text", NEW], ctx, commands)).toBe(0);
    expect(patched[0].title).toBe("De export geeft voor een lege dag nu een leeg bestand");
  });

  it("pr create remembers its own title (from the summary when there is no story)", async () => {
    const dir = setup();
    const props: any[] = [];
    const r = (posted: any[]): Route[] => [
      { match: new RegExp(PR_BASE + "\\?.*searchCriteria"), respond: () => ({ body: { value: [] } }) },
      { method: "POST", match: new RegExp(PR_BASE + "\\?"), respond: (c) => (posted.push(c.body), { body: { pullRequestId: 7 } }) },
      { method: "PATCH", match: /pullRequests\/7\/properties/, respond: (c) => (props.push(c.body), { body: {} }) },
    ];
    const posted: any[] = [];
    const { ctx } = ctxFor(dir, fakeFetch(r(posted)).fn);
    expect(await main(["pr", "create", "--summary-text", "De export maakt nu een bestand per dag."], ctx, commands)).toBe(0);
    expect(posted[0].title).toBe("De export maakt nu een bestand per dag");
    expect(props).toEqual([[{ op: "add", path: "/aihub.title", value: "De export maakt nu een bestand per dag" }]]);
  });
});
