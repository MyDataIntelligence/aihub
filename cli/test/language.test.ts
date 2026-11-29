import { describe, expect, it } from "vitest";
import { guessLanguage, teamLanguage } from "../src/lib/language.js";
import { addTestRow } from "../src/lib/prGold.js";

describe("without team.yaml the language comes from the team's template", () => {
  it("Dutch or English headings; team.yaml language wins; no headings says nothing", () => {
    expect(guessLanguage("## Beschrijving\nx\n## Wijzigingen\n## Testen\n")).toBe("nl");
    expect(guessLanguage("## Description\n## Changes\n## Tests\n")).toBe("en");
    expect(guessLanguage("plain text")).toBeUndefined();
    expect(teamLanguage({ language: "en" } as never, "## Beschrijving\n## Testen")).toBe("en");
    expect(teamLanguage({} as never, undefined, "## Beschrijving\n## Testen")).toBe("nl");
  });

  it("a test row in a Dutch PR without team.yaml gets Dutch table headings", () => {
    const desc = "## Beschrijving\nExport.\n\n## Testen\nNog niet uitgevoerd.\n";
    const out = addTestRow(desc, { name: "unit", result: "pass", checked: "export", expected: "csv", actual: "csv" } as never, teamLanguage({} as never, desc));
    expect(out.description).toContain("| Test | Wat gecontroleerd | Verwacht | Werkelijk | Bewijs |");
  });
});
