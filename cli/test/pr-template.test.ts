import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { aihubDefaultTemplate, AIHUB_DEFAULT, resolvePrTemplate } from "../src/lib/prTemplate.js";
import { compose, templateSourceText } from "../src/lib/templates.js";

const DEFAULT = "## Samenvatting\n<!-- wat en waarom -->\n\n## Wijzigingen\n\n## Testen\n";
const METADATA = "## Release metadata (required for feature/* → staging)\n-\n";

function repo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "aihub-prtpl-"));
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(join(root, p, ".."), { recursive: true });
    writeFileSync(join(root, p), text);
  }
  return root;
}
const fakeDefault = () => "## Summary\n\n## Changes\n";

describe("the pull request template of a target", () => {
  it("puts a branch template that only adds a block after the repository's default template", () => {
    const root = repo({ ".azuredevops/pull_request_template.md": DEFAULT, ".azuredevops/pull_request_template/branches/staging.md": METADATA });
    const t = resolvePrTemplate("staging", { localRoot: root }, { language: "nl" })!;
    expect(t.source).toBe("branches/staging.md + pull_request_template.md");
    expect(t.parts.map((p) => p.path)).toEqual([".azuredevops/pull_request_template.md", ".azuredevops/pull_request_template/branches/staging.md"]);
    expect(t.content.indexOf("## Samenvatting")).toBeLessThan(t.content.indexOf("## Release metadata"));
    // the description keeps every section: the default's and the block (dropExtra drops only what is in neither)
    const c = compose({ template: t.content, body: "## Samenvatting\nDe export schrijft een bestand per dag.\n\n## Niet in het template\nweg", code: {}, emptyText: "n.v.t.", dropExtra: true });
    expect(c.text).toMatch(/## Samenvatting\n+De export schrijft een bestand per dag\./);
    expect(c.text).toMatch(/## Wijzigingen/);
    expect(c.text).toMatch(/## Release metadata \(required for feature\/\* → staging\)/);
    expect(c.text).not.toMatch(/Niet in het template/);
    expect(templateSourceText(t, "staging")).toBe("template: branches/staging.md + pull_request_template.md (working tree)");
  });

  it("lets a branch template with its own sections win, as Azure DevOps does", () => {
    const root = repo({ ".azuredevops/pull_request_template.md": DEFAULT, ".azuredevops/pull_request_template/branches/staging.md": "## Samenvatting\n\n## Release metadata\n-\n" });
    const t = resolvePrTemplate("staging", { localRoot: root }, { language: "nl" })!;
    expect(t.source).toBe("branches/staging.md");
    expect(t.content).not.toMatch(/Wijzigingen/);
  });

  it("puts a block after aihub's default when the repository has no default template", () => {
    const root = repo({ ".azuredevops/pull_request_template/branches/staging.md": METADATA });
    const t = resolvePrTemplate("staging", { localRoot: root }, {}, { aihubDefault: fakeDefault })!;
    expect(t.source).toBe(`branches/staging.md + ${AIHUB_DEFAULT}`);
    expect(t.content).toBe("## Summary\n\n## Changes\n\n## Release metadata (required for feature/* → staging)\n-\n");
  });

  it("uses aihub's own default without a team and without a template, and names it", () => {
    const root = repo({ "README.md": "x" });
    const t = resolvePrTemplate("main", { localRoot: root }, {}, { aihubDefault: fakeDefault })!;
    expect(t.source).toBe(AIHUB_DEFAULT);
    expect(templateSourceText(t, "main")).toBe("template: aihub default (no pull request template in the repository)");
    // with a team.yaml but no template: no default is made up (the team chose its own way)
    expect(resolvePrTemplate("main", { localRoot: root }, { language: "en" }, { aihubDefault: fakeDefault })).toBeUndefined();
  });

  it("counts team.yaml pullRequest.template as the repository's default", () => {
    const root = repo({ "docs/pr/team-template.md": "## Context\n\n## Result\n", ".azuredevops/pull_request_template/branches/staging.md": METADATA });
    const team = { pullRequest: { template: "docs/pr/team-template.md" } };
    expect(resolvePrTemplate("main", { localRoot: root }, team)!.source).toBe("docs/pr/team-template.md");
    expect(resolvePrTemplate("staging", { localRoot: root }, team)!.source).toBe("branches/staging.md + docs/pr/team-template.md");
  });

  it("reads the branch template from origin/<target> before the working tree", () => {
    const at: Record<string, string> = { ".azuredevops/pull_request_template/branches/staging.md": METADATA, ".azuredevops/pull_request_template.md": DEFAULT };
    const t = resolvePrTemplate("staging", { readRef: (_b, p) => at[p] }, { language: "nl" })!;
    expect(t.from).toBe("ref");
    expect(t.source).toBe("branches/staging.md + pull_request_template.md");
  });

  it("aihub's own default is the team pack's, in the team's language", () => {
    expect(aihubDefaultTemplate("nl")).toMatch(/^#|\n## /);
    expect(aihubDefaultTemplate("en")).toMatch(/## /);
  });
});
