import { describe, expect, it } from "vitest";
import { allowedBranch, allowedPrefixes, disallowedPatterns, hasAllowedPrefix, prefixFor } from "../src/lib/branchPrefix.js";
import { storyBranchName } from "../src/lib/workitems.js";
import { portBranchName } from "../src/lib/port.js";

describe("branch prefixes: only feature/, hotfix/ and release/ (or the team's branches.allowedPrefixes)", () => {
  it("the default list, and the team's own list with a trailing slash each", () => {
    expect(allowedPrefixes()).toEqual(["feature/", "hotfix/", "release/"]);
    expect(allowedPrefixes({ branches: { allowedPrefixes: ["topic", "hotfix/", " "] } })).toEqual(["topic/", "hotfix/"]);
    expect(allowedPrefixes({ branches: { allowedPrefixes: [] } })).toEqual(["feature/", "hotfix/", "release/"]);
  });

  it("a new branch keeps the type of its source when allowed (hotfix stays hotfix), never release/; otherwise feature/", () => {
    expect(prefixFor({}, "hotfix/77-crash")).toBe("hotfix/");
    expect(prefixFor({}, "refs/heads/feature/12-x")).toBe("feature/");
    expect(prefixFor({}, "release/1.2")).toBe("feature/");
    expect(prefixFor({}, "users/me/fix")).toBe("feature/");
    expect(prefixFor({})).toBe("feature/");
    expect(prefixFor({ branches: { allowedPrefixes: ["topic/", "hotfix/"] } })).toBe("topic/");
  });

  it("a name outside the list gets an allowed prefix instead of its own first segment", () => {
    expect(allowedBranch({}, "feature/12-x")).toBe("feature/12-x");
    expect(allowedBranch({}, "chore/aihub-team-pack")).toBe("feature/aihub-team-pack");
    expect(allowedBranch({}, "port/pr5-from-repo-a")).toBe("feature/pr5-from-repo-a");
    expect(allowedBranch({}, "bugfix/301-x", "hotfix/9")).toBe("hotfix/301-x");
    expect(allowedBranch({}, "no-prefix")).toBe("feature/no-prefix");
    expect(hasAllowedPrefix({}, "origin/release/1.2")).toBe(true);
    expect(hasAllowedPrefix({}, "tmp/x")).toBe(false);
  });

  it("port and story branches: feature/... by default, never port/", () => {
    expect(portBranchName("pr5", "test-project")).toBe("feature/pr5-from-test-project");
    expect(portBranchName("pr5", "test-project", {}, "hotfix/5-x")).toBe("hotfix/pr5-from-test-project");
    expect(storyBranchName({}, 12, "Orders export")).toBe("feature/12-orders-export");
    expect(storyBranchName({ branches: { feature: "story/{storyId}-{slug}" } }, 12, "Orders export")).toBe("feature/12-orders-export");
  });

  it("doctor: the team patterns aihub fills in whose prefix is not allowed", () => {
    expect(disallowedPatterns({ branches: { feature: "feature/{storyId}-{slug}" } })).toEqual([]);
    expect(disallowedPatterns({ branches: { feature: "story/{storyId}", bugfix: "bugfix/{storyId}-{slug}" } })).toEqual([
      { key: "branches.feature", pattern: "story/{storyId}" },
      { key: "branches.bugfix", pattern: "bugfix/{storyId}-{slug}" },
    ]);
    expect(disallowedPatterns({ branches: { bugfix: "bugfix/{storyId}", allowedPrefixes: ["feature/", "bugfix/"] } })).toEqual([]);
  });
});
