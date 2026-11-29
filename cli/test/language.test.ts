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

describe("the first line in the team's language: status and story context name it", () => {
  it("a Dutch team gets the Aanpak line; an English team or none needs no hint", async () => {
    const { makeRepo, write } = await import("./helpers.js");
    const { approachHint } = await import("../src/lib/language.js");
    const { dir } = makeRepo();
    expect(approachHint(dir)).toBeUndefined();
    write(dir, ".agents/skills/_shared/references/team.yaml", "language: nl\n");
    // examples with a real reason, never a placeholder the model copies ("<waarom>" leaked into the chat)
    expect(approachHint(dir)).toContain("`Aanpak: alleen - 1 repo, 2 bestanden`");
    expect(approachHint(dir)).toContain("then go on");
    expect(approachHint(dir)).not.toMatch(/<waarom>|<why>/);
  });
});
