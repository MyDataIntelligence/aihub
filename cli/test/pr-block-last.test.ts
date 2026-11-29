import { describe, expect, it } from "vitest";
import { compose, editSection, keepMarkedLast, LAST_MARK, markLast, mergeSections, parseSections, resultKindOf } from "../src/lib/templates.js";
import { addTestRow } from "../src/lib/prGold.js";
import { withCriteria } from "../src/lib/e2e/prSection.js";

const BLOCK = "Release metadata (required for feature/* → staging)";
const TEMPLATE = `## Samenvatting\n\n## Wijzigingen\n\n## Testen\n\n## ${BLOCK}\n-\n`;
const headings = (d: string) => parseSections(d).sections.map((s) => s.heading);

describe("the block of a branch template stays the last part of a PR description", () => {
  const made = () => markLast(compose({ template: TEMPLATE, body: "## Samenvatting\nEen bestand per dag.", code: {}, emptyText: "n.v.t.", dropExtra: true }).text, [BLOCK]);

  it("is marked (invisibly) and last after pr create", () => {
    const d = made();
    expect(headings(d).at(-1)).toBe(BLOCK);
    expect(d).toContain(LAST_MARK);
  });

  it("stays last when aihub adds results later: a test row, data before/after, dbt impact, a linked detail, the criteria", () => {
    let d = made();
    // a test section the template did not have ("Tests" when the PR has none) and a data-diff section
    d = addTestRow(d.replace("## Testen\n\nn.v.t.\n\n", ""), { name: "Pipeline orders-ci #1832", result: "pass", link: "https://example.invalid/1832" }, "nl").description;
    d = editSection(d, "Data vóór/na", { replace: "| tabel | voor | na |\n|---|---|---|\n| gold.orders | 10 | 12 |" });
    d = editSection(d, "dbt impact", { replace: "- model orders" });
    d = editSection(d, "Tests", { append: "Details: [log](https://example.invalid/t)" });
    d = withCriteria(d, { id: 4711, total: 1, proven: 1, stateFile: "", criteria: [{ text: "Een bestand per dag", result: "pass" }] } as never, "nl");
    const h = headings(d);
    expect(h.at(-1)).toBe(BLOCK);
    expect(h).toEqual(expect.arrayContaining(["Tests", "Data vóór/na", "dbt impact"]));
    expect(h.indexOf("Data vóór/na")).toBeLessThan(h.indexOf(BLOCK));
  });

  it("keeps its marker when the block itself is edited, and pr update repairs an older PR without a marker", () => {
    let d = editSection(made(), BLOCK, { replace: "- versie 1.4" });
    d = editSection(d, "Nieuw", { replace: "x" });
    expect(headings(d).at(-1)).toBe(BLOCK);
    const old = `## ${BLOCK}\n-\n\n## Samenvatting\nx\n`;
    expect(headings(markLast(old, [BLOCK])).at(-1)).toBe(BLOCK);
    expect(keepMarkedLast("## A\nx\n")).toBe("## A\nx\n");
  });

  it("a section the agent wrote with merge (pr update --body-file) lands above the block", () => {
    const d = mergeSections(made(), "## Gekoppelde stories\nAB#4711");
    expect(headings(d).at(-1)).toBe(BLOCK);
  });
});

describe("results the agent writes under its own words land in the team's section", () => {
  it("'Functionele tests' fills the team's 'Testen' instead of being left out", () => {
    const c = compose({ template: TEMPLATE, body: "## Functionele tests\n| Test | Resultaat |\n|---|---|\n| Export | geslaagd |", code: {}, emptyText: "n.v.t.", dropExtra: true });
    expect(c.dropped).toEqual([]);
    expect(c.text).toMatch(/## Testen\n+\| Test \| Resultaat \|/);
    expect(resultKindOf("Testresultaten")).toBe("tests");
    expect(resultKindOf("Wat is er gewijzigd")).toBe("changes");
    expect(resultKindOf("Samenvatting")).toBeUndefined();
  });
});
