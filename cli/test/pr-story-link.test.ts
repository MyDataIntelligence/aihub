import { describe, expect, it } from "vitest";
import { ensureStoryLink } from "../src/lib/pr.js";

/** A client that answers the PR's work items from a list the test controls, and records the PATCHes. */
function client(linkedAfter: number) {
  let reads = 0;
  const patches: unknown[] = [];
  return {
    patches,
    c: {
      repoPath: () => "git/repositories/test-developers",
      list: async () => (reads++ >= linkedAfter ? [{ id: "4088" }] : []),
      jsonPatch: async (_m: string, _p: string, body: unknown) => void patches.push(body),
    } as never,
  };
}
const pr = { pullRequestId: 1444, repository: { id: "r2", project: { id: "p1" } } } as never;
const sleep = async () => {};

describe("pr create makes sure its PR is linked to the story (--all-repos dropped one of three)", () => {
  it("linked already: nothing to do", async () => {
    const t = client(0);
    expect(await ensureStoryLink(t.c, pr, 4088, sleep)).toBeUndefined();
    expect(t.patches).toHaveLength(0);
  });

  it("missing: the link is added on the work item and checked again", async () => {
    const t = client(2);
    expect(await ensureStoryLink(t.c, pr, 4088, sleep)).toBe("story AB#4088 linked (again)");
    expect(JSON.stringify(t.patches[0])).toContain("vstfs:///Git/PullRequestId/p1%2Fr2%2F1444");
  });

  it("still missing after three tries: said in the answer, never silent", async () => {
    const t = client(99);
    expect(await ensureStoryLink(t.c, pr, 4088, sleep)).toBe("story AB#4088 not linked after 3 tries; link it with aihub story link --id 4088");
  });
});
