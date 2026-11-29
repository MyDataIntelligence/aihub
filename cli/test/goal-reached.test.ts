import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/router.js";
import { mdToHtml } from "../src/lib/story.js";
import { setup } from "./storiesWorld.js";

const CRIT = "1. Het bestand bevat alle orders van die dag.\n   Hoe getest: unit test\n   Bewijs: testnaam\n\n2. Testorders staan er niet in.\n   Hoe getest: unit test\n   Bewijs: testnaam";

function world(prStatus: string) {
  const t = setup();
  t.items[101].fields["Microsoft.VSTS.Common.AcceptanceCriteria"] = mdToHtml(CRIT);
  t.items[101].relations = [{ rel: "ArtifactLink", url: "vstfs:///Git/PullRequestId/p1%2Fr1%2F77" }]; // only this PR
  t.routes.unshift({ match: /\/_apis\/git\/pullrequests\/77\?/, respond: () => ({ body: { pullRequestId: 77, status: prStatus } }) });
  const set = join(t.empty, "101-export");
  mkdirSync(set, { recursive: true });
  writeFileSync(join(set, ".aihub-set.json"), JSON.stringify({ story: 101, branch: "feature/101-export", repos: [] }));
  t.ctx.cwd = set;
  return t;
}

describe("goal check: the work itself reaches the goal (a linked PR open and every criterion proven)", () => {
  it("both criteria proven and PR !77 open: reached and marked done, without aihub goal done", async () => {
    const t = world("active");
    expect(await main(["goal", "set", "--id", "101", "--text", "PR with both criteria proven"], t.ctx)).toBe(0);
    for (const n of ["1", "2"]) expect(await main(["criteria", "record", "--id", "101", "--criterion", n, "--result", "pass", "--evidence", "test_orders"], t.ctx)).toBe(0);
    t.lines.length = 0;
    expect(await main(["goal", "check", "--json"], t.ctx)).toBe(0);
    expect(JSON.parse(t.lines[0])).toMatchObject({ reached: true, state: "done", by: "PR !77 open and 2/2 criteria proven" });
  });

  it("one criterion still open, or the PR abandoned: not reached", async () => {
    for (const [status, proven] of [["active", ["1"]], ["abandoned", ["1", "2"]]] as const) {
      const t = world(status);
      await main(["goal", "set", "--id", "101", "--text", "x"], t.ctx);
      for (const n of proven) await main(["criteria", "record", "--id", "101", "--criterion", n, "--result", "pass", "--evidence", "e"], t.ctx);
      t.lines.length = 0;
      await main(["goal", "check", "--json"], t.ctx);
      expect(JSON.parse(t.lines[0]), status).toMatchObject({ reached: false, state: "active" });
    }
  });
});
