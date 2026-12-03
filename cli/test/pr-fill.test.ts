import { describe, expect, it } from "vitest";
import { fillDescription, parseTemplateSection, rulesIn, suggest, templateSpecs, valuesIn, withRules, type Facts } from "../src/lib/prFill.js";
import { LAST_MARK, parseSections } from "../src/lib/templates.js";
import { commands, main } from "../src/router.js";
import { ctxFor, fakeFetch, makeRepo, sh, write, type Route } from "./helpers.js";

// Synthetic, in the shape of a release block of a branch template: fields with a fixed list, a free sentence and None|<...>.
const BLOCK = "Release metadata (required for feature/* -> staging)";
const STAGING = `## ${BLOCK}
<!-- Change type must be one of: feature, bugfix, hotfix, maintenance -->
- Change type: <feature | bugfix | hotfix | maintenance>
- Release summary: <one sentence>
- Impact: <what changes in behaviour>
- Required user actions: None|<...>
`;
const DEFAULT = "## Samenvatting\n\n## Tests\n";
// the validation of the PR description: what the pipeline really accepts
const VALIDATE = `param([string]$Description)
$field = 'Change type'
$allowedTypes = @('feature', 'bugfix', 'hotfix', 'maintenance')
if ($Description -notmatch 'Required user actions:\\s*\\S') { throw 'Required user actions is empty' }
`;

const facts = (o: Partial<Facts> = {}): Facts => ({ branch: "feature/export-per-dag", commits: ["feat: export per dag"], files: ["src/export.py"], description: "## Samenvatting\n\nDe export maakt nu een bestand per dag. Zo vindt de gebruiker een dag sneller terug.\n", nl: true, ...o });

describe("template fields and their allowed values", () => {
  it("reads <a | b>, <one sentence>, None|<...> and an option list", () => {
    expect(valuesIn("<feature | bugfix | hotfix>")).toEqual({ allowed: ["feature", "bugfix", "hotfix"], free: false });
    expect(valuesIn("<one sentence>")).toEqual({ allowed: [], free: true, hint: "one sentence" });
    expect(valuesIn("None|<...>")).toMatchObject({ allowed: ["None"], free: true });
    expect(valuesIn("one of: feature, bugfix or chore")).toMatchObject({ allowed: ["feature", "bugfix", "chore"], free: false });
    expect(valuesIn("what changes, for whom").allowed).toEqual([]);
    const s = parseTemplateSection("Release", "- Change type:\n  - feature\n  - bugfix\n- Release summary: <one sentence>\n");
    expect(s.fields.map((f) => [f.name, f.allowed])).toEqual([
      ["Change type", ["feature", "bugfix"]],
      ["Release summary", []],
    ]);
  });

  it("a comment naming the field gives its list when the line has none; the heading says required", () => {
    const s = parseTemplateSection(BLOCK, "<!-- Change type: one of `feature`, `fix`, `chore` -->\n- Change type:\n- Impact: <gedrag>\n");
    expect(s.required).toBe(true);
    expect(s.fields[0]).toMatchObject({ name: "Change type", allowed: ["feature", "fix", "chore"], free: false });
    expect(s.fields[1]).toMatchObject({ name: "Impact", allowed: [], free: true, hint: "gedrag" });
  });

  it("the PR validation's list wins and is named as the source", () => {
    expect(rulesIn(VALIDATE, "Change type")).toEqual(["feature", "bugfix", "hotfix", "maintenance"]);
    expect(rulesIn("if (-not ($d -match 'Change type:\\s*(feat|fix|chore)')) { exit 1 }", "Change type")).toEqual(["feat", "fix", "chore"]);
    expect(rulesIn("echo nothing here", "Change type")).toBeUndefined();
    const specs = withRules(templateSpecs("## R\n- Change type:\n- Release summary: <one sentence>\n"), [{ path: "build/validate-pr.ps1", text: VALIDATE }]);
    expect(specs[0].fields[0]).toMatchObject({ allowed: ["feature", "bugfix", "hotfix", "maintenance"], free: false, source: "build/validate-pr.ps1" });
    expect(specs[0].fields[1].allowed).toEqual([]);
  });
});

describe("a release template with TODO lines and a Python validation (analysis 2-12: allowed: Added; allowed: release_summary, impact)", () => {
  const TEMPLATE = "## Release metadata (required for feature/* -> staging)\n\nChange type: TODO: Choose Added, Improved, Fixed, or Breaking\nRelease summary: TODO: Explain what changed and why it matters to users\nImpact: TODO: Describe the affected behavior and compatibility, or write None\nRequired user actions: TODO: List required actions, or write None\n";
  const SCRIPT = [
    'CHANGE_TYPES = {',
    '    "added": "Added",',
    '    "improved": "Improved",',
    '    "fixed": "Fixed",',
    '    "breaking": "Breaking",',
    '}',
    'METADATA_LABELS = {',
    '    "Change type": "change_type",',
    '    "Release summary": "release_summary",',
    '    "Impact": "impact",',
    '    "Required user actions": "required_user_actions",',
    '}',
    'EXAMPLE = ("Change type", "Added")',
    '',
    'def validate(values):',
    '    for key in ("release_summary", "impact", "required_user_actions"):',
    '        check(key, values.get(key, ""))',
    '    check_change_type(values.get("change_type", ""))',
  ].join("\n");

  it("Change type takes the four types, Required user actions stays free with None; a list of field names is no list of values", () => {
    const specs = withRules(templateSpecs(TEMPLATE), [{ path: "scripts/validate_release.py", text: SCRIPT }]);
    const f = Object.fromEntries(specs[0].fields.map((x) => [x.name, x]));
    expect(f["Change type"].allowed).toEqual(["Added", "Improved", "Fixed", "Breaking"]);
    expect(f["Required user actions"]).toMatchObject({ free: true });
    expect(f["Required user actions"].allowed).not.toContain("release_summary");
    expect(f["Impact"].allowed).not.toContain("release_summary");
    // one value twice in a test of the validation is no list ("allowed: Added")
    expect(rulesIn(['def test_change_type():', '    for v in ("Added", "added"):', "        assert ok(v)"].join("\n"), "Change type")).toBeUndefined();
    expect(rulesIn(SCRIPT, "Required user actions", ["Change type", "Release summary", "Impact"])).toBeUndefined();
  });
});

describe("suggested values", () => {
  const spec = parseTemplateSection(BLOCK, STAGING.split("\n").slice(1).join("\n"), true);
  const field = (n: string) => spec.fields.find((f) => f.name === n)!;

  it("change type from the branch and the commits, with why and the alternatives", () => {
    const s = suggest(field("Change type"), facts())!;
    expect(s.value).toBe("feature");
    expect(s.why).toContain("branch feature/export-per-dag");
    expect(s.alternatives).toEqual(["bugfix", "hotfix", "maintenance"]);
    expect(suggest(field("Change type"), facts({ branch: "bugfix/datum", commits: ["fix: datum"] }))!.value).toBe("bugfix");
    // only CI/tests/tooling changed: the technical value, never invented ("chore" is not in the list)
    const t = suggest(field("Change type"), facts({ branch: "werk/pipeline", commits: ["ci: cache"], files: ["azure-pipelines.yml", "tests/test_x.py"] }))!;
    expect(t.value).toBe("maintenance");
    expect(t.why).toContain("only CI, tests or tooling changed");
  });

  it("summary from the PR summary, user actions None for a technical change, only allowed values", () => {
    expect(suggest(field("Release summary"), facts())!.value).toBe("De export maakt nu een bestand per dag.");
    expect(suggest(field("Impact"), facts())).toMatchObject({ value: "Zo vindt de gebruiker een dag sneller terug.", why: "the second sentence of the PR summary" });
    expect(suggest(field("Required user actions"), facts({ files: ["azure-pipelines.yml"] }))).toMatchObject({ value: "None", why: expect.stringContaining("only CI") });
    expect(suggest(field("Required user actions"), facts())!.value).toBe("None");
  });
});

describe("filling a description", () => {
  const description = `## Samenvatting\n\nDe export maakt nu een bestand per dag.\n\n## Tests\n\nNog niet uitgevoerd.\n\n## ${BLOCK}\n\n${LAST_MARK}\n- Change type: <feature | bugfix | hotfix | maintenance>\n- Release summary: <one sentence>\n- Impact: <what changes in behaviour>\n- Required user actions: None|<...>\n`;
  const specs = templateSpecs(STAGING, [BLOCK]);

  it("fills every empty field, keeps the block last and marked, and gives before -> after", () => {
    const r = fillDescription(description, specs, facts({ description }));
    const block = parseSections(r.description).sections.at(-1)!;
    expect(block.heading).toBe(BLOCK);
    expect(block.body).toContain(LAST_MARK);
    expect(block.body).toContain("- Change type: feature");
    expect(block.body).toContain("- Release summary: De export maakt nu een bestand per dag.");
    expect(block.body).toContain("- Required user actions: None");
    expect(r.results.find((x) => x.field === "Change type")).toMatchObject({ before: "", after: "feature" });
  });

  it("a value set by the user must be allowed; a filled field is kept", () => {
    expect(() => fillDescription(description, specs, facts(), { set: { "Change type": "chore" } })).toThrow(/not allowed for Change type; allowed: feature, bugfix, hotfix, maintenance/);
    const r = fillDescription(description.replace("<feature | bugfix | hotfix | maintenance>", "hotfix"), specs, facts(), { set: { "change type": "Bugfix" } });
    expect(r.description).toContain("- Change type: bugfix");
    const kept = fillDescription(description.replace("<feature | bugfix | hotfix | maintenance>", "hotfix"), specs, facts());
    expect(kept.description).toContain("- Change type: hotfix");
  });

  it("a block that is only the empty text gets the template's field lines", () => {
    const r = fillDescription(`## Samenvatting\n\nDe export maakt nu een bestand per dag.\n\n## ${BLOCK}\n\nn.v.t.\n`, specs, facts({ emptyText: "n.v.t." }));
    expect(r.description).toMatch(/- Change type: feature\n- Release summary: De export maakt nu een bestand per dag\.\n- Impact: .+\n- Required user actions: None/);
  });
});

const PR_BASE = "/ferron-org/test-project/_apis/git/repositories/test-repo/pullrequests";

function setup() {
  const { dir } = makeRepo();
  write(dir, ".azuredevops/pull_request_template.md", DEFAULT);
  write(dir, ".azuredevops/pull_request_template/branches/staging.md", STAGING);
  write(dir, "build/validate-pr.ps1", VALIDATE);
  write(dir, ".agents/skills/_shared/references/team.yaml", "language: nl\nrepositories:\n  - name: test-repo\n    defaultTarget: staging\n");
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

describe("aihub pr create / template / fill", { timeout: 60_000 }, () => {
  it("pr create fills the required release block at once instead of only naming it", async () => {
    const dir = setup();
    const posted: any[] = [];
    const routes: Route[] = [
      { match: new RegExp(PR_BASE + "\\?.*searchCriteria"), respond: () => ({ body: { value: [] } }) },
      { method: "POST", match: new RegExp(PR_BASE + "\\?"), respond: (c) => (posted.push(c.body), { body: { pullRequestId: 7 } }) },
    ];
    const { ctx, lines } = ctxFor(dir, fakeFetch(routes).fn);
    expect(await main(["pr", "create", "--target", "staging", "--summary-text", "De export maakt nu een bestand per dag."], ctx, commands)).toBe(0);
    const d: string = posted[0].description;
    expect(d).toContain("- Change type: feature");
    expect(d).toContain("- Release summary: De export maakt nu een bestand per dag.");
    expect(d).toContain("- Required user actions: None");
    expect(parseSections(d).sections.at(-1)!.heading).toBe(BLOCK);
    const out = lines.join("\n");
    expect(out).toContain("template fields filled: Change type=feature");
    expect(out).not.toContain("required and empty");
  });

  const existing = (description: string) => ({ pullRequestId: 42, title: "Export per dag", status: "active", description, sourceRefName: "refs/heads/feature/export-per-dag", targetRefName: "refs/heads/staging" });
  const EMPTY = `## Samenvatting\n\nDe export maakt nu een bestand per dag.\n\n## Tests\n\nNog niet uitgevoerd.\n\n## ${BLOCK}\n\n- Change type: <feature | bugfix | hotfix | maintenance>\n- Release summary: <one sentence>\n- Impact: <what changes in behaviour>\n- Required user actions: None|<...>\n`;
  const prRoutes = (patched: any[], requeued: string[], evals: any[] = []): Route[] => [
    { match: new RegExp(PR_BASE + "/42\\?"), respond: () => ({ body: existing(EMPTY) }) },
    { method: "PATCH", match: new RegExp(PR_BASE + "/42\\?"), respond: (c) => (patched.push(c.body), { body: {} }) },
    { match: /repositories\/test-repo\?/, respond: () => ({ body: { id: "repo-1", project: { id: "proj-1" } } }) },
    { match: /policy\/evaluations\?/, respond: () => ({ body: { value: evals } }) },
    { method: "PATCH", match: /policy\/evaluations\/ev-1/, respond: () => (requeued.push("ev-1"), { body: {} }) },
    { method: "PATCH", match: /policy\/evaluations\/ev-robot/, respond: () => (requeued.push("ev-robot"), { body: {} }) },
  ];

  it("pr template: per field the allowed values (with the validation as source), the value now and a suggestion", async () => {
    const dir = setup();
    const { ctx, lines } = ctxFor(dir, fakeFetch(prRoutes([], [])).fn);
    expect(await main(["pr", "template", "--pr", "42", "--json"], ctx, commands)).toBe(0);
    const j = JSON.parse(lines.join("\n"));
    expect(j.template).toBe("branches/staging.md + pull_request_template.md");
    const f = j.sections[0].fields;
    expect(f[0]).toMatchObject({ name: "Change type", allowed: ["feature", "bugfix", "hotfix", "maintenance"], source: "template + build/validate-pr.ps1", now: "", suggested: { value: "feature" } });
    expect(f[3]).toMatchObject({ name: "Required user actions", suggested: { value: "None" } });
  });

  it("pr fill: one call fills the block (before -> after), writes the PR and requeues the validation that failed", async () => {
    const dir = setup();
    const patched: any[] = [];
    const requeued: string[] = [];
    const evals = [
      { evaluationId: "ev-1", status: "rejected", configuration: { isBlocking: true, type: { displayName: "Build" }, settings: { displayName: "PR validation" } } },
      // the team's integration test, a build policy with a manual trigger: it failed before, and it only runs on request
      { evaluationId: "ev-robot", status: "rejected", configuration: { isBlocking: false, type: { displayName: "Build" }, settings: { displayName: "Integration test", manualQueueOnly: true } } },
    ];
    const { ctx, lines } = ctxFor(dir, fakeFetch(prRoutes(patched, requeued, evals)).fn);
    expect(await main(["pr", "fill", "--pr", "42"], ctx, commands)).toBe(0);
    const d: string = patched[0].description;
    expect(d).toContain("- Change type: feature");
    expect(d).toContain("- Release summary: De export maakt nu een bestand per dag.");
    expect(d).toContain("- Required user actions: None");
    expect(d).not.toContain("<one sentence>");
    const out = lines.join("\n");
    expect(out).toContain("Change type: (empty) -> feature (branch feature/export-per-dag");
    expect(out).toContain("or: bugfix, hotfix, maintenance");
    expect(requeued).toEqual(["ev-1"]);
    expect(out).toContain("requeued Build (PR validation)");
  });

  it("pr fill --dry-run writes nothing; --set with a value outside the list is refused", async () => {
    const dir = setup();
    const patched: any[] = [];
    const { ctx, lines } = ctxFor(dir, fakeFetch(prRoutes(patched, [])).fn);
    expect(await main(["pr", "fill", "--pr", "42", "--dry-run"], ctx, commands)).toBe(0);
    expect(patched).toEqual([]);
    expect(lines.join("\n")).toContain("Change type: (empty) -> feature");
    expect(lines.join("\n")).toContain("nothing was changed");
    const { ctx: c2, errs } = ctxFor(dir, fakeFetch(prRoutes(patched, [])).fn);
    expect(await main(["pr", "fill", "--pr", "42", "--set", "Change type=chore"], c2, commands)).not.toBe(0);
    expect(errs.join("\n")).toContain("not allowed for Change type");
    expect(patched).toEqual([]);
  });
});
