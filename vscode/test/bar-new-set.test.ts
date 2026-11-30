import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { branchBases, freeTaskRows, newBranchRow, newBranchRows, nextFreeName, notOnThisPc, openReposArgOf, prefilledBranch, preTicked, setSummary, slugOf, taskBranchName } from "../src/bar/newSet";
import { validBranchName } from "../src/bar/singleToSet";
import { parseOpenRepos } from "../src/bar/openReposAsSet";
import { BAR_COMMANDS } from "../src/bar/types";

describe("New Set… / Open as Set…: the questions; the work is aihub.bar.openReposAsSet", () => {
  const local = { name: "repo-a", path: "C:\\g\\repo-a" };
  const toClone = { name: "repo-z", project: "Orders", remoteUrl: "https://dev.azure.com/o/Orders/_git/repo-z" };

  it("one new branch for all: the shared newBranch, the story, a new window; a repository to clone keeps its remote url", () => {
    const arg = openReposArgOf([local, toClone], { all: "feature/set-demo" }, 4711);
    expect(arg).toEqual({ repos: [{ name: "repo-a" }, { name: "repo-z", project: "Orders", remoteUrl: "https://dev.azure.com/o/Orders/_git/repo-z" }], newBranch: "feature/set-demo", story: 4711, window: "new" });
    // the engine accepts it as it is
    expect("problem" in parseOpenRepos(arg)).toBe(false);
  });

  it("an existing branch per repository, by name; no story", () => {
    const arg = openReposArgOf([local, toClone], { branches: { "repo-a": "staging", "repo-z": "main" } });
    expect(arg).toEqual({ repos: [{ name: "repo-a", branch: "staging" }, { name: "repo-z", project: "Orders", remoteUrl: "https://dev.azure.com/o/Orders/_git/repo-z", branch: "main" }], window: "new" });
    expect("problem" in parseOpenRepos(arg)).toBe(false);
  });

  it("a branch per repository can be a NEW one typed in the picker: newBranch from its target, never the default instead", () => {
    // the bug: a new name typed for a repository whose target is staging must not open staging
    const arg = openReposArgOf([local, toClone], { branches: { "repo-a": { newBranch: "feature/bench-1a2b3c-new", from: "staging" }, "repo-z": "main" } });
    expect(arg).toEqual({ repos: [{ name: "repo-a", newBranch: "feature/bench-1a2b3c-new", from: "staging" }, { name: "repo-z", project: "Orders", remoteUrl: "https://dev.azure.com/o/Orders/_git/repo-z", branch: "main" }], window: "new" });
    expect("problem" in parseOpenRepos(arg)).toBe(false);
  });

  it("the picker's New Branch row: only for a valid name that does not exist yet (any case)", () => {
    const known = ["staging", "main", "feature/old"];
    expect(newBranchRow("feature/bench-1a2b3c-new", known, "staging", validBranchName)).toEqual({ label: "$(add) New Branch feature/bench-1a2b3c-new", description: "from staging", newBranch: "feature/bench-1a2b3c-new" });
    for (const v of ["Feature/Old", "staging", "feature/", "a..b", " "]) expect(newBranchRow(v, known, "staging", validBranchName)).toBeUndefined();
    const ui = readFileSync(join(__dirname, "../src/bar/storyUi.ts"), "utf8");
    expect(ui).toContain("b = await pickBranchOrNew(names, current, known.local, await defaultTarget(c.repo.path), c.repo.name, {");
  });

  it("Clone from Azure DevOps… offers only the repositories that are not on this PC", () => {
    const remote = [{ name: "repo-z", project: "p" }, { name: "Repo-A", project: "p" }, { name: "repo-m", project: "q" }];
    expect(notOnThisPc(remote, [{ name: "repo-a" }]).map((r) => r.name)).toEqual(["repo-m", "repo-z"]);
  });

  it("Open as Set… ticks the repositories it gets (clone folders), case and trailing slash do not matter", () => {
    expect([...preTicked({ repos: ["C:\\G\\Repo-A\\", "C:\\g\\repo-b", 3] })]).toEqual(["c:\\g\\repo-a", "c:\\g\\repo-b"]);
    expect(preTicked(undefined).size).toBe(0);
  });

  it("the command asks the questions and hands the set to openReposAsSet (no worktree call of its own)", () => {
    expect(BAR_COMMANDS.newSet).toBe("aihub.bar.newSet");
    const ui = readFileSync(join(__dirname, "../src/bar/storyUi.ts"), "utf8");
    const flow = ui.slice(ui.indexOf("async function newSet("), ui.indexOf("async function defaultTarget("));
    expect(flow).toMatch(/executeCommand\(BAR_COMMANDS\.openReposAsSet, arg2\)/);
    expect(flow).not.toMatch(/"worktree", "open"|newSetArgs|withUndo\(/);
    expect(flow).toContain('title: "Link to a story?"');
    expect(ui).toContain('h.reg("aihub.bar.newSet", (arg?: unknown) => newSet(h, arg));');
  });

  it("free task: Start a free task for words that are no story, always Free task…; its branch from the title", () => {
    expect(freeTaskRows("orders export header", ["#4711 Orderexport"]).map((r) => r.label)).toEqual(["$(add) Start a free task: 'orders export header'", "$(edit) Free task… (no story)"]);
    expect(freeTaskRows("orderexport", ["#4711 Orderexport"]).map((r) => r.task)).toEqual([""]);
    expect(freeTaskRows("4711", []).map((r) => r.task)).toEqual([""]);
    expect(freeTaskRows("", []).length).toBe(1);
    expect(slugOf("Implementeer de Export (één bestand)!")).toBe("implementeer-de-export-een-bestand");
    expect(taskBranchName("Orders export")).toBe("feature/orders-export");
  });

  it("a new branch: the field starts with the current branch (or the prefix on main/staging); an existing name proposes -2", () => {
    expect(prefilledBranch("feature/integration_test")).toBe("feature/integration_test");
    expect(prefilledBranch("staging")).toBe("feature/");
    expect(prefilledBranch("main")).toBe("feature/");
    expect(nextFreeName("feature/x", ["feature/x", "feature/X-2"])).toBe("feature/x-3");
    expect(nextFreeName("feature/x-2", ["feature/x", "feature/x-2"])).toBe("feature/x-3");
    const rows = newBranchRows("feature/x", ["feature/x"], ["staging", "main"], validBranchName);
    expect(rows).toEqual([{ label: "$(warning) feature/x exists already", description: "New Branch feature/x-2 instead?", newBranch: "feature/x-2", from: "staging", exists: "feature/x" }]);
  });

  it("the base of a new branch: the team's integration branch (staging) first, then main, the current one and other…; the last choice first", () => {
    const remote = ["main", "staging", "feature/integration_test"];
    expect(branchBases({ remote, current: "feature/integration_test", teamTarget: "staging" })).toEqual(["staging", "main", "feature/integration_test"]);
    expect(branchBases({ remote: ["main"], current: "main", teamTarget: "main" })).toEqual(["main"]);
    // no team.yaml target: staging is the default when the remote has it, main after it (the user's rule, 29-11)
    expect(branchBases({ remote: ["main", "staging"], current: "main" })).toEqual(["staging", "main"]);
    expect(branchBases({ remote: ["main"], current: "main" })).toEqual(["main"]);
    // team.yaml names another working branch: that one first
    expect(branchBases({ remote: ["main", "staging", "develop"], current: "main", teamTarget: "develop" })).toEqual(["develop", "staging", "main"]);
    expect(branchBases({ remote, current: "feature/integration_test", teamTarget: "staging", last: "main" })).toEqual(["main", "staging", "feature/integration_test"]);
    // a name made from the current branch: from the current branch first
    expect(branchBases({ remote, current: "feature/integration_test", teamTarget: "staging", derivedFromCurrent: true })[0]).toBe("feature/integration_test");
    const rows = newBranchRows("feature/integration_test-2", remote, ["staging", "main", "feature/integration_test"], validBranchName);
    expect(rows.map((r) => r.description)).toEqual(["from staging (default)", "from main", "from feature/integration_test", "from other branch…"]);
    expect(rows.every((r) => r.newBranch === "feature/integration_test-2")).toBe(true);
  });

  it("after the set is made: Set: n repos with each branch, and every ticked repository that is not in it with its reason", () => {
    const res = { repos: [{ repo: "cdp_developers", ok: true, branch: "feature/integration_test" }, { repo: "cdp_orchestration", ok: true, branch: "staging" }, { repo: "cdp_central_repo", ok: false, branch: "feature/integratie-test", error: "the branch is checked out in C:/x" }] };
    const s = setSummary(["cdp_developers", "cdp_orchestration", "cdp_central_repo", "repo-gone"], res);
    expect(s.text).toBe("Set: 2 repos — cdp_developers (feature/integration_test), cdp_orchestration (staging)");
    expect(s.missing).toEqual([{ repo: "cdp_central_repo", why: "the branch is checked out in C:/x" }, { repo: "repo-gone", why: "aihub gave no answer for it, so it is not in the set" }]);
  });
  it("a failure aihub reported is not said twice (the message before the window opened named it, with its fix)", () => {
    const res = { repos: [{ repo: "demo_central", ok: true, branch: "feature/new_thing", state: "created" }, { repo: "demo_third", ok: false, branch: "staging", state: "failed", error: "C:/w/demo_third exists and is not a worktree on this branch" }] };
    expect(setSummary(["demo_central", "demo_third"], res).missing).toEqual([]);
  });
});

describe("the question about a branch that already has a folder (repo not in the set, no word)", () => {
  it("offers 'Open in Its Own Window' only for a set of one repository", async () => {
    const { offerOwnWindow } = await import("../src/bar/openReposAsSet");
    const { existingOptions } = await import("../src/repoSetModel");
    const q = { needsChoice: true, question: "", existing: [{ repo: "demo_dev", branch: "feature/integration_test", path: "/w/staging/demo_dev", clean: true }], choices: [{ choice: "move" }, { choice: "reuse" }, { choice: "recreate" }] } as never;
    expect(existingOptions(q, offerOwnWindow(2)).map((o) => o.key)).toEqual(["move", "reuse", "recreate"]);
    expect(existingOptions(q, offerOwnWindow(1)).map((o) => o.key)).toContain("own");
  });
});

describe("a free task goes to aihub as --title and --instructions-file", () => {
  it("passes both to worktree open and refuses instructions without a title", async () => {
    const { openArgs } = await import("../src/bar/openReposAsSet");
    const arg = parseOpenRepos({ repos: [{ name: "demo_dev", newBranch: "feature/orders-export" }], title: "orders export", instructionsFile: "/tmp/t.md" });
    if ("problem" in arg) throw new Error(arg.problem);
    const args = openArgs(arg, [{ name: "demo_dev", cliName: "demo_dev", path: "/src/demo_dev" }]);
    expect(args.slice(args.indexOf("--title"), args.indexOf("--title") + 4)).toEqual(["--title", "orders export", "--instructions-file", "/tmp/t.md"]);
    expect(parseOpenRepos({ repos: [{ name: "demo_dev", branch: "main" }], instructionsFile: "/tmp/t.md" })).toHaveProperty("problem");
  });
});

describe("the name of a set and Agent on a free task", () => {
  it("the user's own name wins, then the story, then the name aihub worked out, then the branch", async () => {
    const { setLabel } = await import("../src/bar/state");
    const stories = { 12: { title: "Orders export" } } as never;
    expect(setLabel({ story: 0, branch: "feature/integration_test", label: "integration_test", labelSource: "branch" }, stories)).toBe("integration_test");
    expect(setLabel({ story: 12, branch: "feature/12-x", label: "#12", labelSource: "story" }, stories)).toBe("#12 Orders export");
    expect(setLabel({ story: 12, branch: "feature/12-x", label: "Export work", labelSource: "custom" }, stories)).toBe("Export work");
    expect(setLabel({ story: 0, branch: "staging" }, stories)).toBe("staging");
  });
  it("runs /task only for a set without a story that names a task", async () => {
    const { freeTaskOf } = await import("../src/bar/e2e");
    const task = { id: "task-orders-export", title: "orders export" };
    expect(freeTaskOf({}, { story: 0, task })).toEqual(task);
    expect(freeTaskOf({ id: 12 }, { story: 0, task })).toBeUndefined();
    expect(freeTaskOf({}, { story: 12 })).toBeUndefined();
    expect(freeTaskOf({}, { story: 0 })).toBeUndefined();
  });
});

describe("the message after New Set: plain words, a fix button, the command lines only in Show Details", () => {
  it("one plain line per repository, a title that names no branch, Recreate for a folder in the way", async () => {
    const { summarizeOpen } = await import("../src/repoSetModel");
    const s = summarizeOpen({
      branch: "feature/new_thing",
      mode: "worktree",
      folder: "C:/w/set",
      opened: false,
      repos: [
        { repo: "demo_central", ok: true, state: "created", branch: "feature/new_thing", from: "origin/staging", note: "worktree, created from origin/staging" },
        { repo: "demo_dev", ok: true, state: "reused-worktree", branch: "feature/integration_test", note: "branch already checked out in C:/w/staging/demo_dev; that folder is opened" },
        { repo: "demo_third", ok: false, state: "failed", branch: "staging", note: "C:/w/set/demo_third exists and is not a worktree on this branch; move it away, or run again with --existing recreate: aihub worktree open --repos a,b --existing recreate" },
      ],
    } as never);
    expect(s.title).toBe("2 of 3 repositories are ready; 1 needs attention");
    expect(s.plain).toEqual([
      "demo_central: new branch feature/new_thing from staging ✓",
      "demo_dev: uses the existing folder on feature/integration_test ✓",
      "demo_third: a folder with that name already exists ✗",
    ]);
    expect(s.plain.join(" ")).not.toContain("--");
    expect(s.fixes).toEqual([{ repo: "demo_third", branch: "staging", path: "C:/w/set/demo_third", button: "Recreate demo_third (the old folder is kept as demo_third.old-…)" }]);
    // the full answer stays for Show Details and the log
    expect(s.lines[2]).toContain("--existing recreate");
  });
});

describe("the tooltip of a set: what is in it, from what is known", () => {
  it("branch from HEAD, changes, ahead/behind and the pull request only when known", async () => {
    const { memberOf } = await import("../src/bar/state");
    const r = { name: "demo_dev", path: "/w/demo_dev", branch: "staging" };
    expect(memberOf(r, {})).toEqual({ name: "demo_dev", branch: "staging", path: "/w/demo_dev" });
    const known = memberOf(r, { head: () => "feature/integration_test", status: () => ({ changes: 3, ahead: 2, behindTarget: 1 }), pr: (_repo, b) => (b === "feature/integration_test" ? ({ id: 812, status: "active", url: "" } as never) : undefined) });
    expect(known).toEqual({ name: "demo_dev", branch: "feature/integration_test", path: "/w/demo_dev", changes: 3, ahead: 2, behind: 1, pr: 812 });
  });
});
