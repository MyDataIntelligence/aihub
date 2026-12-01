import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { breakingSign, levelInTitle, suggestLevel, titleLevelConfig, titleWithLevel, withLevel, withLevelRules, type TitleLevelConfig } from "../src/lib/prTitleLevel.js";
import type { Facts } from "../src/lib/prFill.js";
import { commands, main } from "../src/router.js";
import { ctxFor, fakeFetch, makeRepo, sh, write, type Route } from "./helpers.js";

// Synthetic: a team rule "[Release major|minor|patch]" in every PR title to staging, next to a release block.
const cfg = titleLevelConfig({ pullRequest: { titleReleaseLevel: { enabled: true } } })!;
const facts = (o: Partial<Facts> = {}): Facts => ({ branch: "feature/export-per-dag", commits: ["feat: export per dag"], files: ["src/export.py"], description: "## Samenvatting\n\nDe export maakt nu een bestand per dag.\n", nl: true, ...o });

describe("the release level in the PR title", () => {
  it("is on by default (no team.yaml key), off only with enabled: false; the defaults are [Release {level}] {title} and major, minor, patch", () => {
    expect(titleLevelConfig({})).toMatchObject({ format: "[Release {level}] {title}", levels: ["major", "minor", "patch"] });
    expect(titleLevelConfig({ pullRequest: { titleReleaseLevel: { enabled: false } } })).toBeUndefined();
    expect(cfg).toMatchObject({ format: "[Release {level}] {title}", levels: ["major", "minor", "patch"], targetBranches: [] });
  });

  it("reads and writes the level in the team's format", () => {
    expect(levelInTitle("[Release minor] Export per dag", cfg)).toBe("minor");
    expect(levelInTitle("[release  Patch] x", cfg)).toBe("Patch");
    expect(levelInTitle("Export per dag", cfg)).toBeUndefined();
    expect(withLevel("Export per dag", "minor", cfg)).toBe("[Release minor] Export per dag");
    expect(withLevel("[Release patch] Export per dag", "minor", cfg)).toBe("[Release minor] Export per dag");
    const own: TitleLevelConfig = { ...cfg, format: "{title} (release {level})" };
    expect(withLevel("4711: Export per dag", "patch", own)).toBe("4711: Export per dag (release patch)");
    expect(levelInTitle("4711: Export per dag (release patch)", own)).toBe("patch");
  });

  it("feature -> minor, bugfix/hotfix/config -> patch, a team override, major only on a clear breaking sign", () => {
    expect(suggestLevel(cfg, facts(), "feature")).toMatchObject({ value: "minor", why: "Change type feature -> minor", alternatives: ["major", "patch"] });
    for (const t of ["bugfix", "hotfix", "config"]) expect(suggestLevel(cfg, facts(), t)!.value).toBe("patch");
    expect(suggestLevel({ ...cfg, levelPerChangeType: { config: "minor" } }, facts(), "config")).toMatchObject({ value: "minor", why: expect.stringContaining("team.yaml") });
    // no change type yet: from the branch and the commits
    expect(suggestLevel(cfg, facts())!.value).toBe("minor");
    expect(suggestLevel(cfg, facts(), "feature", ["breaking"])).toMatchObject({ value: "major", why: "label breaking" });
    expect(suggestLevel(cfg, facts({ commits: ["feat!: nieuw exportformaat"] }), "feature")!.value).toBe("major");
    expect(breakingSign({ commits: [], description: "## Breaking changes\n\nGeen\n" })).toBeUndefined();
    expect(breakingSign({ commits: [], description: "## Breaking changes\n\nHet oude bestand verdwijnt.\n" })).toBe("the PR's Breaking changes section");
  });

  it("a level in the title is never overwritten: a mismatch is one line; a set level must be allowed", () => {
    const kept = titleWithLevel("[Release patch] Export per dag", cfg, facts(), { changeType: "feature", prRef: 42 });
    expect(kept.after).toBeUndefined();
    expect(kept.mismatch).toBe('the title says patch, but Change type feature -> minor; left as it is (change it: aihub pr fill --pr 42 --set "Release level=minor")');
    expect(titleWithLevel("[Release minor] x", cfg, facts(), { changeType: "feature" }).mismatch).toBeUndefined();
    expect(() => titleWithLevel("x", cfg, facts(), { set: "huge" })).toThrow('"huge" is not allowed for Release level; allowed: major, minor, patch');
    expect(titleWithLevel("[Release patch] x", cfg, facts(), { set: "Major" }).after).toBe("[Release major] x");
  });

  it("a PR validation that checks the title gives the levels", () => {
    const script = "if ($Title -notmatch '^\\[Release (major|minor|patch|none)\\]') { throw 'title needs a release level' }\n";
    expect(withLevelRules(cfg, [{ path: "pipelines/validate-title.ps1", text: script }])).toMatchObject({ levels: ["major", "minor", "patch", "none"], source: "pipelines/validate-title.ps1" });
  });
});

const BLOCK = "Release metadata (required for feature/* -> staging)";
const STAGING = `## ${BLOCK}\n- Change type: <feature | bugfix | hotfix | config>\n- Release summary: <one sentence>\n- Required user actions: None|<...>\n`;
const PR_BASE = "/ferron-org/test-project/_apis/git/repositories/test-repo/pullrequests";
// no titleReleaseLevel key: the rule is on by default (the user's decision)
const TEAM = "language: nl\nrepositories:\n  - name: test-repo\n    defaultTarget: staging\n";

function setup(team = TEAM) {
  const { dir } = makeRepo();
  write(dir, ".azuredevops/pull_request_template.md", "## Samenvatting\n\n## Tests\n");
  write(dir, ".azuredevops/pull_request_template/branches/staging.md", STAGING);
  write(dir, ".agents/skills/_shared/references/team.yaml", team);
  sh(dir, ["add", "."]);
  sh(dir, ["commit", "-m", "chore: templates"]);
  sh(dir, ["push", "origin", "main"]);
  sh(dir, ["checkout", "-b", "staging"]);
  sh(dir, ["push", "origin", "staging"]);
  sh(dir, ["checkout", "-b", "feature/export-per-dag"]);
  write(dir, "src/export.py", "x = 1\n");
  sh(dir, ["add", "."]);
  sh(dir, ["commit", "-m", "feat: export per dag"]);
  sh(dir, ["push", "origin", "feature/export-per-dag"]);
  sh(dir, ["fetch", "origin"]);
  return dir;
}

const EMPTY = `## Samenvatting\n\nDe export maakt nu een bestand per dag.\n\n## Tests\n\nNog niet uitgevoerd.\n\n## ${BLOCK}\n\n- Change type: <feature | bugfix | hotfix | config>\n- Release summary: <one sentence>\n- Required user actions: None|<...>\n`;
const routes = (patched: any[], title = "Export per dag", description = EMPTY): Route[] => [
  { match: new RegExp(PR_BASE + "/42\\?"), respond: () => ({ body: { pullRequestId: 42, title, status: "active", description, sourceRefName: "refs/heads/feature/export-per-dag", targetRefName: "refs/heads/staging" } }) },
  { method: "PATCH", match: new RegExp(PR_BASE + "/42\\?"), respond: (c) => (patched.push(c.body), { body: {} }) },
  { match: /repositories\/test-repo\?/, respond: () => ({ body: { id: "repo-1", project: { id: "proj-1" } } }) },
  { match: /policy\/evaluations\?/, respond: () => ({ body: { value: [] } }) },
];

describe("aihub pr fill / create / template / update with the title level", { timeout: 60_000 }, () => {
  it("pr fill puts [Release minor] in a title without a level, together with the release block", async () => {
    const dir = setup();
    const patched: any[] = [];
    const { ctx, lines } = ctxFor(dir, fakeFetch(routes(patched)).fn);
    expect(await main(["pr", "fill", "--pr", "42"], ctx, commands)).toBe(0);
    expect(patched[0].title).toBe("[Release minor] Export per dag");
    expect(patched[0].description).toContain("- Change type: feature");
    // "Export per dag" is not a title aihub gives (it would take the summary): written by hand, so only the level is added
    expect(lines.join("\n")).toContain('title: "Export per dag" -> "[Release minor] Export per dag" (level only: Change type feature -> minor; or: major, patch)');
  });

  it("pr fill with only the title missing writes only the title; --set with a level outside the list is refused", async () => {
    const dir = setup();
    const patched: any[] = [];
    const full = EMPTY.replace("<feature | bugfix | hotfix | config>", "bugfix").replace("<one sentence>", "Een lege dag geeft een leeg bestand.").replace("None|<...>", "None");
    const { ctx } = ctxFor(dir, fakeFetch(routes(patched, "Export per dag", full)).fn);
    expect(await main(["pr", "fill", "--pr", "42"], ctx, commands)).toBe(0);
    expect(patched).toEqual([{ title: "[Release patch] Export per dag" }]);
    const { ctx: c2, errs } = ctxFor(dir, fakeFetch(routes(patched)).fn);
    expect(await main(["pr", "fill", "--pr", "42", "--set", "Release level=huge"], c2, commands)).not.toBe(0);
    expect(errs.join("\n")).toContain('"huge" is not allowed for Release level; allowed: major, minor, patch');
    expect(patched).toHaveLength(1);
  });

  it("a title that has a level keeps it: one line when it does not match the change type", async () => {
    const dir = setup();
    const patched: any[] = [];
    const { ctx, lines } = ctxFor(dir, fakeFetch(routes(patched, "[Release patch] Export per dag")).fn);
    expect(await main(["pr", "fill", "--pr", "42"], ctx, commands)).toBe(0);
    expect(patched[0].title).toBeUndefined();
    expect(lines.join("\n")).toContain("the title says patch, but Change type feature -> minor; left as it is");
  });

  it("pr template shows the title level as a field", async () => {
    const dir = setup();
    const { ctx, lines } = ctxFor(dir, fakeFetch(routes([])).fn);
    expect(await main(["pr", "template", "--pr", "42", "--json"], ctx, commands)).toBe(0);
    const row = JSON.parse(lines.join("\n")).sections.find((s: any) => s.section === "PR title");
    expect(row.fields[0]).toMatchObject({ name: "Release level", allowed: ["major", "minor", "patch"], now: "", suggested: { value: "minor" } });
  });

  it("pr create gives the new PR the level in its title", async () => {
    const dir = setup();
    const posted: any[] = [];
    const r: Route[] = [
      { match: new RegExp(PR_BASE + "\\?.*searchCriteria"), respond: () => ({ body: { value: [] } }) },
      { method: "POST", match: new RegExp(PR_BASE + "\\?"), respond: (c) => (posted.push(c.body), { body: { pullRequestId: 7 } }) },
    ];
    const { ctx, lines } = ctxFor(dir, fakeFetch(r).fn);
    expect(await main(["pr", "create", "--target", "staging", "--title", "Export per dag", "--summary-text", "De export maakt nu een bestand per dag."], ctx, commands)).toBe(0);
    expect(posted[0].title).toBe("[Release minor] Export per dag");
    expect(lines.join("\n")).toContain("title: Release level minor (Change type feature -> minor");
  });

  it("pr update adds a missing level; off in team.yaml: the title stays", async () => {
    const dir = setup();
    const patched: any[] = [];
    const done = EMPTY.replace("<feature | bugfix | hotfix | config>", "hotfix");
    const { ctx } = ctxFor(dir, fakeFetch(routes(patched, "Export per dag", done)).fn);
    expect(await main(["pr", "update", "--pr", "42", "--section", "Tests", "--replace-text", "Handmatig: een dag geëxporteerd, één bestand."], ctx, commands)).toBe(0);
    expect(patched[0].title).toBe("[Release patch] Export per dag");
    const off = setup(`${TEAM}pullRequest:\n  titleReleaseLevel:\n    enabled: false\n`);
    const p2: any[] = [];
    const { ctx: c2 } = ctxFor(off, fakeFetch(routes(p2)).fn);
    expect(await main(["pr", "fill", "--pr", "42"], c2, commands)).toBe(0);
    expect(p2[0].title).toBeUndefined();
  });

  it("aihub team set switches it off and takes the levels as a list (the key is in the schema)", async () => {
    const dir = setup("language: nl\nrepositories:\n  - name: test-repo\n    defaultTarget: staging\npullRequest:\n  template: .azuredevops/pull_request_template.md\n");
    const { ctx } = ctxFor(dir, fakeFetch([]).fn);
    expect(await main(["team", "set", "pullRequest.titleReleaseLevel.enabled", "false"], ctx, commands)).toBe(0);
    expect(await main(["team", "set", "pullRequest.titleReleaseLevel.levels", "major,minor,patch"], ctx, commands)).toBe(0);
    const text = readFileSync(join(dir, ".agents/skills/_shared/references/team.yaml"), "utf8");
    expect(text).toMatch(/titleReleaseLevel:\n\s+enabled: false\n\s+levels: \[ major, minor, patch \]/);
  });
});
