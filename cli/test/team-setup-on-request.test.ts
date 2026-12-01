import { describe, expect, it } from "vitest";
import { effective, questions } from "../src/lib/team-guide.js";

// the team's story branches only take the allowed prefixes, and the one command the agent shows must work as pasted
describe("a missing team setting is one line with a working command", () => {
  it("a story branch question offers only allowed prefixes, and its command survives PowerShell and bash", () => {
    const eff = effective({}, [{ key: "branches.feature", value: "f/{storyId}-{slug}", confidence: "guess", source: "2 of 3 story branches", choices: ["f/{storyId}-{slug}", "{storyId}-{slug}"] }]);
    const q = questions(eff, 99).find((x) => x.key === "branches.feature")!;
    expect(q.choices).toEqual(["feature/{storyId}-{slug}"]);
    expect(q.command).toBe("aihub team set branches.feature 'feature/{storyId}-{slug}'");
  });
});
