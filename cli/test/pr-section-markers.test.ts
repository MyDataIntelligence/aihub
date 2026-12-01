import { describe, expect, it } from "vitest";
import { main } from "../src/router.js";
import { ctxFor, fakeFetch, sh, tmp } from "./helpers.js";

// a release pipeline of the team finds its own block by markers in the PR text: replacing the section text keeps them
const PR_BASE = "/ferron-org/test-project/_apis/git/repositories/test-repo/pullrequests";
const description = [
  "## Samenvatting",
  "",
  "<!-- Wat verandert er en waarom? -->",
  "Oude tekst.",
  "",
  "<!-- AUTO_RELEASE_NOTES_START -->",
  "- release note uit de pipeline",
  "<!-- AUTO_RELEASE_NOTES_END -->",
  "",
  "## Testen",
  "",
  "n.v.t.",
  "",
].join("\n");

describe("pr update --section --replace-* keeps the team's markers", () => {
  it("replaces only the prose: the template hint stays on top, the marker block at the end", async () => {
    const dir = tmp();
    sh(dir, ["init", "-b", "main"]);
    sh(dir, ["config", "remote.origin.url", "https://dev.azure.com/ferron-org/test-project/_git/test-repo"]);
    const existing = { pullRequestId: 42, title: "t", status: "active", description, sourceRefName: "refs/heads/feature/1234-export", targetRefName: "refs/heads/main" };
    const { fn, calls } = fakeFetch([
      { match: new RegExp(PR_BASE + "/42\\?"), respond: () => ({ body: existing }) },
      { method: "PATCH", match: new RegExp(PR_BASE + "/42\\?"), respond: () => ({ body: {} }) },
    ]);
    const { ctx } = ctxFor(dir, fn);
    expect(await main(["pr", "update", "--pr", "42", "--section", "Samenvatting", "--replace-text", "De export slaat lege dagen niet meer over."], ctx)).toBe(0);
    const desc: string = calls.find((c) => c.method === "PATCH")!.body.description;
    expect(desc).not.toContain("Oude tekst.");
    expect(desc).toContain(
      "<!-- Wat verandert er en waarom? -->\n\nDe export slaat lege dagen niet meer over.\n\n<!-- AUTO_RELEASE_NOTES_START -->\n- release note uit de pipeline\n<!-- AUTO_RELEASE_NOTES_END -->",
    );
    expect(desc.match(/AUTO_RELEASE_NOTES_START/g)).toHaveLength(1);
  });
});
