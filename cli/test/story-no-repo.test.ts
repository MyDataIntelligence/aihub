import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/router.js";
import { ctxFor, fakeFetch, tmp } from "./helpers.js";
import { saveSettings } from "../src/lib/stories/core.js";
import { setup } from "./storiesWorld.js";

/** Commands that only need Azure DevOps run from any folder: an empty folder, no git repository. */
describe("story commands without a git repository", () => {
  it("story show from an empty folder: the work item's own project, no git", async () => {
    const t = setup(); // cwd is an empty temporary folder
    t.lines.length = 0;
    expect(await main(["story", "show", "--id", "101"], t.ctx)).toBe(0);
    const text = t.lines.join("\n");
    expect(text).toContain("Story 101 [User Story, Active] bench-a1b2c3 Export the orders report");
    expect(text).toContain("https://dev.azure.com/ferron-test/test-project/_workitems/edit/101");
    expect(text).toContain("## Acceptance criteria");
    t.lines.length = 0;
    expect(await main(["story", "show", "--id", "401", "--json"], t.ctx)).toBe(0);
    expect(JSON.parse(t.lines[0])).toMatchObject({ id: 401, project: "test-project-agile", url: "https://dev.azure.com/ferron-test/test-project-agile/_workitems/edit/401" });
  });

  it("story refine and template work too; refine writes with the revision test", async () => {
    const t = setup();
    t.lines.length = 0;
    expect(await main(["story", "refine", "--id", "101"], t.ctx)).toBe(0);
    expect(t.lines.join("\n")).toMatch(/gap\(s\): Out of scope/);
    const body = join(tmp(), "refine.md");
    writeFileSync(body, "## Out of scope\n\nImporting returns.\n");
    t.lines.length = 0;
    expect(await main(["story", "refine", "--id", "101", "--body-file", body], t.ctx)).toBe(0);
    expect(t.lines.join("\n")).toContain("Story 101 refined");
    expect(t.written[0].body[0]).toEqual({ op: "test", path: "/rev", value: 4 });
    t.lines.length = 0;
    expect(await main(["story", "template"], t.ctx)).toBe(0);
    expect(t.lines.join("\n")).toContain("## Acceptance criteria");
  });

  it("workitem state from an empty folder", async () => {
    const t = setup();
    t.lines.length = 0;
    expect(await main(["workitem", "state", "--id", "301", "--to", "Active"], t.ctx)).toBe(0);
    expect(t.lines.join("\n")).toBe("work item 301: New -> Active");
  });

  it("prompt render, criteria and stories show with an id need no saved project either", async () => {
    const t = setup();
    saveSettings(t.ctx.env, "ferron-test", {}); // nothing chosen in the story browser
    t.lines.length = 0;
    expect(await main(["prompt", "render", "story-explain", "--id", "401"], t.ctx)).toBe(0);
    expect(t.lines.join("\n")).toContain("#401");
    t.lines.length = 0;
    expect(await main(["stories", "show", "--id", "401"], t.ctx)).toBe(0);
    expect(JSON.parse(t.lines[0]).url).toContain("/test-project-agile/");
    t.lines.length = 0;
    expect(await main(["criteria", "status", "--id", "101", "--json"], t.ctx)).toBe(0);
    expect(JSON.parse(t.lines[0]).total).toBe(1);
  });

  it("story create --project makes the story in that project; show --project of another project says so", async () => {
    const t = setup();
    const body = join(tmp(), "story.md");
    writeFileSync(body, "## Description\n\nExport the returns.\n");
    t.lines.length = 0;
    expect(await main(["story", "create", "--title", "bench-d4e5f6 Returns", "--body-file", body, "--project", "test-project-agile"], t.ctx)).toBe(0);
    expect(t.written.at(-1)!.url).toContain("/test-project-agile/_apis/wit/workitems/$");
    expect(t.lines.join("\n")).toContain("/test-project-agile/_workitems/edit/");
    t.errs.length = 0;
    t.lines.length = 0;
    expect(await main(["story", "show", "--id", "401", "--project", "test-project"], t.ctx)).toBe(0);
    expect(t.errs.join("\n")).toBe("note: work item 401 is in project test-project-agile, not test-project; shown from test-project-agile");
    expect(t.lines.join("\n")).toContain("/test-project-agile/_workitems/edit/401");
  });

  it("a flag the sub-command does not use is an error, never ignored", async () => {
    const t = setup();
    expect(await main(["story", "show", "--id", "101", "--title", "x"], t.ctx)).toBe(1);
    expect(t.errs.join("\n")).toContain("aihub story show does not use --title");
  });

  it("story draft-file: a draft goes into aihub's own stories folder, never the working folder", async () => {
    const t = setup();
    t.lines.length = 0;
    expect(await main(["story", "draft-file", "--name", "refined.md"], t.ctx)).toBe(0);
    const f = t.lines[0];
    expect(f.replace(/\\/g, "/")).toMatch(/\/stories\/drafts\/refined\.md$/);
    expect(f.startsWith(t.ctx.cwd)).toBe(false);
  });

  it("no organisation known: one clear sentence what to do, never a git error", async () => {
    const { ctx, errs } = ctxFor(tmp(), fakeFetch([]).fn);
    expect(await main(["story", "show", "--id", "40"], ctx)).toBe(1);
    const msg = errs.join("\n");
    expect(msg).not.toMatch(/git rev-parse|not a git repository/);
    expect(msg).toMatch(/pass --org|--project/);
  });
});
