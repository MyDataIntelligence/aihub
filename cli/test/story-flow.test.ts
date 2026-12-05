import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { commands, main } from "../src/router.js";
import { ctxFor, fakeFetch, sh, write, type Route } from "./helpers.js";
import { makeNamedRepo, newParent, storyRoutes } from "./parity-helpers.js";

const run = (dir: string, routes: Route[], argv: string[]) => {
  const { fn, calls } = fakeFetch(routes);
  const { ctx, lines, errs } = ctxFor(dir, fn);
  return main(argv, ctx, commands).then((code) => ({ code, lines, errs, calls }));
};

const branches = (dir: string) => sh(dir, ["branch", "--list"]).replace(/[*+ ]/g, "").split("\n").filter(Boolean);

describe("aihub story start", () => {
  it("creates feature/<id>-<slug> from the base, pushes, links and sets Active", async () => {
    const parent = newParent();
    const { dir, bare } = makeNamedRepo(parent, "test-repo");
    const patches: { ops: any[]; contentType: string }[] = [];
    const r = await run(dir, storyRoutes(1234, { title: "Zoekfunctie bouwen" }, patches), ["story", "start", "--id", "1234"]);
    expect(r.errs).toEqual([]);
    expect(r.code).toBe(0);
    expect(sh(dir, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("feature/1234-zoekfunctie-bouwen");
    expect(sh(bare, ["branch", "--list"])).toContain("feature/1234-zoekfunctie-bouwen");
    const ops = patches.flatMap((p) => p.ops);
    expect(patches.every((p) => p.contentType === "application/json-patch+json")).toBe(true);
    const link = ops.find((o) => o.path === "/relations/-");
    expect(decodeURIComponent(link.value.url)).toBe("vstfs:///Git/Ref/proj-1/repo-test-repo/GBfeature/1234-zoekfunctie-bouwen");
    expect(ops.find((o) => o.path === "/fields/System.State").value).toBe("Active");
  });

  it("uses the branch pattern and states of team.yaml and reuses an existing branch", async () => {
    const parent = newParent();
    const { dir } = makeNamedRepo(parent, "test-repo");
    write(dir, ".agents/skills/_shared/references/team.yaml", "branches:\n  feature: 'story/{storyId}_{slug}'\n  allowedPrefixes: ['story/', 'hotfix/']\nworkItems:\n  states:\n    active: In Progress\n");
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-m", "team"]);
    sh(dir, ["push", "origin", "main"]);
    const patches: { ops: any[]; contentType: string }[] = [];
    const first = await run(dir, storyRoutes(7, { title: "Eén ding" }, patches), ["story", "start", "--id", "7", "--no-checkout"]);
    expect(first.errs).toEqual([]);
    expect(branches(dir)).toContain("story/7_een-ding");
    expect(patches.flatMap((p) => p.ops).find((o) => o.path === "/fields/System.State").value).toBe("In Progress");
    const again = await run(dir, storyRoutes(7, { title: "Eén ding", state: "In Progress" }, []), ["story", "start", "--id", "7", "--no-checkout"]);
    expect(again.lines.join("\n")).toContain("reused");
    expect(again.lines.join("\n")).toContain("state stays In Progress");
  });

  it("starts the story branch from its branches.targets rule, before defaultTarget; --base wins", async () => {
    const parent = newParent();
    const { dir } = makeNamedRepo(parent, "test-repo");
    write(dir, ".agents/skills/_shared/references/team.yaml", 'repositories:\n  - name: test-repo\n    defaultTarget: main\nbranches:\n  targets:\n    "feature/*": staging\n    "hotfix/*": main\n');
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-m", "team"]);
    sh(dir, ["push", "origin", "main"]);
    // staging is one commit ahead of main
    sh(dir, ["switch", "-c", "staging"]);
    write(dir, "staging.txt", "only on staging\n");
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-m", "staging work"]);
    sh(dir, ["push", "origin", "staging"]);
    sh(dir, ["switch", "main"]);
    const r = await run(dir, storyRoutes(51, { title: "Naar staging" }, []), ["story", "start", "--id", "51", "--no-checkout"]);
    expect(r.errs).toEqual([]);
    expect(r.lines.join("\n")).toContain("created 'feature/51-naar-staging' from staging");
    expect(sh(dir, ["rev-parse", "feature/51-naar-staging"])).toBe(sh(dir, ["rev-parse", "origin/staging"]));
    const b = await run(dir, storyRoutes(52, { title: "Toch main" }, []), ["story", "start", "--id", "52", "--no-checkout", "--base", "main"]);
    expect(b.errs).toEqual([]);
    expect(b.lines.join("\n")).toContain("created 'feature/52-toch-main' from main");
    expect(sh(dir, ["rev-parse", "feature/52-toch-main"])).toBe(sh(dir, ["rev-parse", "origin/main"]));
  });

  it("takes the active state from the process when team.yaml names none, and accepts a positional id", async () => {
    const parent = newParent();
    const { dir } = makeNamedRepo(parent, "test-repo");
    const patches: { ops: any[]; contentType: string }[] = [];
    const states: Route = {
      match: /wit\/workitemtypes\/User%20Story\/states/,
      respond: () => ({ body: { value: [{ name: "To Do", category: "Proposed" }, { name: "Doing", category: "InProgress" }, { name: "Done", category: "Completed" }] } }),
    };
    const r = await run(dir, [states, ...storyRoutes(41, { title: "Basis proces", state: "To Do" }, patches)], ["story", "start", "41"]);
    expect(r.errs).toEqual([]);
    expect(patches.flatMap((p) => p.ops).find((o) => o.path === "/fields/System.State").value).toBe("Doing");
    expect(r.lines.join("\n")).toContain("state To Do -> Doing");
    expect(r.lines.join("\n")).toContain("Implementing is a separate request");
  });

  it("two in-progress states and none in team.yaml: asks with exit 3 before anything is created", async () => {
    const parent = newParent();
    const { dir, bare } = makeNamedRepo(parent, "test-repo");
    const patches: { ops: any[]; contentType: string }[] = [];
    const states: Route = {
      match: /wit\/workitemtypes\/User%20Story\/states/,
      respond: () => ({ body: { value: [{ name: "New", category: "Proposed" }, { name: "Doing", category: "InProgress" }, { name: "In Progress", category: "InProgress" }, { name: "Done", category: "Completed" }] } }),
    };
    const r = await run(dir, [states, ...storyRoutes(43, { title: "Twee states" }, patches)], ["story", "start", "--id", "43"]);
    expect(r.code).toBe(3);
    expect(r.errs.join("\n")).toContain("missing team setting workItems.states.active (found: Doing, In Progress)");
    expect(r.errs.join("\n")).toContain('aihub team set workItems.states.active "<value>"');
    expect(patches).toEqual([]);
    expect(sh(bare, ["branch", "--list"])).not.toContain("feature/43");
  });

  it("an Agile process lists Active and Resolved as in progress: Active is taken and said, no question", async () => {
    const parent = newParent();
    const { dir } = makeNamedRepo(parent, "test-repo");
    const patches: { ops: any[]; contentType: string }[] = [];
    const states: Route = {
      match: /wit\/workitemtypes\/User%20Story\/states/,
      respond: () => ({ body: { value: [{ name: "New", category: "Proposed" }, { name: "Active", category: "InProgress" }, { name: "Resolved", category: "InProgress" }, { name: "Closed", category: "Completed" }] } }),
    };
    const r = await run(dir, [states, ...storyRoutes(44, { title: "Agile", state: "New" }, patches)], ["story", "start", "--id", "44", "--no-checkout"]);
    expect(r.errs).toEqual([]);
    expect(patches.flatMap((p) => p.ops).find((o) => o.path === "/fields/System.State").value).toBe("Active");
    expect(r.lines.join("\n")).toContain('state New -> Active (the active state of the process; to choose another: aihub team set workItems.states.active "<state>")');
  });

  it("--active-state is the user's pick from the choice list; an unknown one stops before anything is made", async () => {
    const parent = newParent();
    const { dir, bare } = makeNamedRepo(parent, "test-repo");
    const states: Route = {
      match: /wit\/workitemtypes\/User%20Story\/states/,
      respond: () => ({ body: { value: [{ name: "New", category: "Proposed" }, { name: "Doing", category: "InProgress" }, { name: "In Progress", category: "InProgress" }, { name: "Done", category: "Completed" }] } }),
    };
    const picked: { ops: any[]; contentType: string }[] = [];
    const ok = await run(dir, [states, ...storyRoutes(45, { title: "Gekozen", state: "New" }, picked)], ["story", "start", "--id", "45", "--no-checkout", "--active-state", "in progress"]);
    expect(ok.errs).toEqual([]);
    expect(picked.flatMap((p) => p.ops).find((o) => o.path === "/fields/System.State").value).toBe("In Progress");
    const none: { ops: any[]; contentType: string }[] = [];
    const bad = await run(dir, [states, ...storyRoutes(46, { title: "Fout", state: "New" }, none)], ["story", "start", "--id", "46", "--active-state", "Bezig"]);
    expect(bad.code).not.toBe(0);
    expect(bad.errs.join("\n")).toContain("state 'Bezig' does not exist for User Story (this project uses: New, Doing, In Progress, Done); nothing was created");
    expect(none).toEqual([]);
    expect(sh(bare, ["branch", "--list"])).not.toContain("feature/46");
  });

  it("a story in another project of the organisation: started, with the states of its own project", async () => {
    const parent = newParent();
    const { dir } = makeNamedRepo(parent, "test-repo"); // the repository's project: test-project
    const patches: { ops: any[]; contentType: string }[] = [];
    // the repository's project has a Basic-like process, the story's project an Agile one
    const repoStates: Route = { match: /\/test-project\/_apis\/wit\/workitemtypes\/User%20Story\/states/, respond: () => ({ body: { value: [{ name: "To Do", category: "Proposed" }, { name: "Doing", category: "InProgress" }, { name: "Done", category: "Completed" }] } }) };
    const itemStates: Route = {
      match: /\/story-project\/_apis\/wit\/workitemtypes\/User%20Story\/states/,
      respond: () => ({ body: { value: [{ name: "New", category: "Proposed" }, { name: "Active", category: "InProgress" }, { name: "Resolved", category: "InProgress" }, { name: "Closed", category: "Completed" }] } }),
    };
    const r = await run(dir, [itemStates, repoStates, ...storyRoutes(47, { title: "Ander project", state: "New", project: "story-project" }, patches)], ["story", "start", "--id", "47", "--no-checkout"]);
    expect(r.errs).toEqual([]);
    expect(patches.flatMap((p) => p.ops).find((o) => o.path === "/fields/System.State").value).toBe("Active");
    expect(r.lines.join("\n")).toContain("linked to the story");
  });

  it("fails on an unknown team.yaml state before a branch is created, pushed or linked", async () => {
    const parent = newParent();
    const { dir, bare } = makeNamedRepo(parent, "test-repo");
    write(dir, ".agents/skills/_shared/references/team.yaml", "workItems:\n  states:\n    active: Bezig\n");
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-m", "team"]);
    sh(dir, ["push", "origin", "main"]);
    const patches: { ops: any[]; contentType: string }[] = [];
    const states: Route = { match: /wit\/workitemtypes\/User%20Story\/states/, respond: () => ({ body: { value: [{ name: "Doing", category: "InProgress" }, { name: "Done", category: "Completed" }] } }) };
    const r = await run(dir, [states, ...storyRoutes(42, { title: "Fout state" }, patches)], ["story", "start", "--id", "42"]);
    expect(r.code).not.toBe(0);
    expect(r.errs.join("\n")).toContain("this project uses: Doing, Done");
    expect(r.errs.join("\n")).toContain("nothing was created");
    expect(patches).toEqual([]);
    expect(branches(dir).some((b) => b.startsWith("feature/42"))).toBe(false);
    expect(sh(bare, ["branch", "--list"])).not.toContain("feature/42");
  });

  it("starts the story in several repositories next to the current one without switching them", async () => {
    const parent = newParent();
    const a = makeNamedRepo(parent, "repo-a");
    const b = makeNamedRepo(parent, "repo-b");
    const r = await run(a.dir, storyRoutes(9, { title: "Beide repos" }), ["story", "start", "--id", "9", "--repos", "repo-a,repo-b", "--base", "main"]);
    expect(r.errs).toEqual([]);
    expect(branches(a.dir)).toContain("feature/9-beide-repos");
    expect(branches(b.dir)).toContain("feature/9-beide-repos");
    expect(sh(a.dir, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main");
    expect(sh(b.bare, ["branch", "--list"])).toContain("feature/9-beide-repos");
  });

  it("does not switch a dirty checkout", async () => {
    const parent = newParent();
    const { dir } = makeNamedRepo(parent, "test-repo");
    write(dir, "wip.txt", "x\n");
    sh(dir, ["add", "wip.txt"]);
    const r = await run(dir, storyRoutes(5, { title: "Vuil" }), ["story", "start", "--id", "5"]);
    expect(r.lines.join("\n")).toContain("uncommitted changes");
    expect(sh(dir, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main");
  });

  it("switches to the story branch when only untracked files are present (pycache, scratch files)", async () => {
    const parent = newParent();
    const { dir } = makeNamedRepo(parent, "test-repo");
    write(dir, "__pycache__/x.pyc", "x\n");
    const r = await run(dir, storyRoutes(6, { title: "Schoon genoeg" }), ["story", "start", "--id", "6"]);
    expect(r.lines.join("\n")).not.toContain("uncommitted changes");
    expect(sh(dir, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("feature/6-schoon-genoeg");
  });
});

describe("aihub story link", () => {
  it("links the current branch and its active PR, once", async () => {
    const parent = newParent();
    const { dir } = makeNamedRepo(parent, "test-repo");
    sh(dir, ["checkout", "-b", "feature/21-link"]);
    const patches: { ops: any[]; contentType: string }[] = [];
    const routes: Route[] = [
      { match: /pullrequests\?.*searchCriteria/, respond: () => ({ body: { value: [{ pullRequestId: 88, title: "t", status: "active", sourceRefName: "refs/heads/feature/21-link", targetRefName: "refs/heads/main" }] } }) },
      ...storyRoutes(21, { title: "Link" }, patches),
    ];
    const r = await run(dir, routes, ["story", "link", "--id", "21"]);
    expect(r.errs).toEqual([]);
    expect(patches.flatMap((p) => p.ops).map((o) => decodeURIComponent(o.value.url))).toEqual([
      "vstfs:///Git/Ref/proj-1/repo-test-repo/GBfeature/21-link",
      "vstfs:///Git/PullRequestId/proj-1/repo-test-repo/88",
    ]);
    const had = [
      { rel: "ArtifactLink", url: "vstfs:///Git/Ref/proj-1%2Frepo-test-repo%2FGBfeature%2F21-link" },
      { rel: "ArtifactLink", url: "vstfs:///Git/PullRequestId/proj-1%2Frepo-test-repo%2F88" },
    ];
    const again: { ops: any[]; contentType: string }[] = [];
    await run(dir, [routes[0], ...storyRoutes(21, { relations: had }, again)], ["story", "link", "--id", "21"]);
    expect(again).toEqual([]);
  });
});

describe("aihub story finish", () => {
  /** A merged story branch: pushed, PR completed with the branch tip as final source commit. */
  function merged(parent: string, id: number, slug = "klaar") {
    const repo = makeNamedRepo(parent, "test-repo");
    const branch = `feature/${id}-${slug}`;
    sh(repo.dir, ["checkout", "-b", branch]);
    write(repo.dir, "f.txt", "feature\n");
    sh(repo.dir, ["add", "."]);
    sh(repo.dir, ["commit", "-m", "feat: f"]);
    sh(repo.dir, ["push", "-u", "origin", branch]);
    const tip = sh(repo.dir, ["rev-parse", "HEAD"]);
    // squash merge on main (content equal, different commit)
    sh(repo.dir, ["checkout", "main"]);
    write(repo.dir, "f.txt", "feature\n");
    sh(repo.dir, ["add", "."]);
    sh(repo.dir, ["commit", "-m", "squash"]);
    sh(repo.dir, ["push", "origin", "main"]);
    return { ...repo, branch, tip };
  }
  const prRoutes = (branch: string, tip: string, patches: any[] = [], state = "Resolved"): Route[] => [
    {
      match: /pullrequests\?.*searchCriteria.status=active/,
      respond: () => ({ body: { value: [] } }),
    },
    {
      match: /pullrequests\?.*searchCriteria.status=completed/,
      respond: () => ({ body: { value: [{ pullRequestId: 50, title: "t", status: "completed", sourceRefName: `refs/heads/${branch}`, targetRefName: "refs/heads/main", lastMergeSourceCommit: { commitId: tip } }] } }),
    },
    ...storyRoutes(30, { title: "Klaar", state }, patches),
  ];

  it("removes merged branches and its clean worktree, then sets Done", async () => {
    const parent = newParent();
    const m = merged(parent, 30);
    const wt = join(parent, "wt");
    sh(m.dir, ["worktree", "add", wt, m.branch]);
    const patches: { ops: any[]; contentType: string }[] = [];
    const r = await run(m.dir, prRoutes(m.branch, m.tip, patches), ["story", "finish", "--id", "30"]);
    expect(r.errs).toEqual([]);
    expect(existsSync(wt)).toBe(false);
    expect(branches(m.dir)).not.toContain(m.branch);
    expect(sh(m.bare, ["branch", "--list"])).not.toContain(m.branch);
    expect(patches.flatMap((p) => p.ops).find((o) => o.path === "/fields/System.State").value).toBe("Done");
  });

  it("keeps a worktree with uncommitted changes and does not set Done", async () => {
    const parent = newParent();
    const m = merged(parent, 30);
    const wt = join(parent, "wt");
    sh(m.dir, ["worktree", "add", wt, m.branch]);
    write(wt, "wip.txt", "unsaved\n");
    const patches: { ops: any[]; contentType: string }[] = [];
    const r = await run(m.dir, prRoutes(m.branch, m.tip, patches), ["story", "finish", "--id", "30"]);
    expect(existsSync(join(wt, "wip.txt"))).toBe(true);
    expect(r.lines.join("\n")).toContain("uncommitted changes");
    expect(branches(m.dir)).toContain(m.branch);
    expect(sh(m.bare, ["branch", "--list"])).toContain(m.branch);
    expect(patches).toEqual([]);
  });

  it("never deletes a branch whose PR is not merged", async () => {
    const parent = newParent();
    const m = merged(parent, 30);
    const patches: { ops: any[]; contentType: string }[] = [];
    const routes: Route[] = [
      { match: /pullrequests\?.*searchCriteria.status=active/, respond: () => ({ body: { value: [] } }) },
      { match: /pullrequests\?.*searchCriteria.status=completed/, respond: () => ({ body: { value: [] } }) },
      ...storyRoutes(30, { state: "Active" }, patches),
    ];
    const r = await run(m.dir, routes, ["story", "finish", "--id", "30"]);
    expect(r.lines.join("\n")).toContain("not merged");
    expect(branches(m.dir)).toContain(m.branch);
    expect(sh(m.bare, ["branch", "--list"])).toContain(m.branch);
    expect(patches).toEqual([]);
  });

  it("keeps a branch that has commits after the merged PR", async () => {
    const parent = newParent();
    const m = merged(parent, 30);
    sh(m.dir, ["checkout", m.branch]);
    write(m.dir, "extra.txt", "after the merge\n");
    sh(m.dir, ["add", "."]);
    sh(m.dir, ["commit", "-m", "late work"]);
    sh(m.dir, ["checkout", "main"]);
    const r = await run(m.dir, prRoutes(m.branch, m.tip), ["story", "finish", "--id", "30"]);
    expect(r.lines.join("\n")).toContain("local commits are not in the merged PR");
    expect(branches(m.dir)).toContain(m.branch);
  });

  it("--dry-run changes nothing", async () => {
    const parent = newParent();
    const m = merged(parent, 30);
    const patches: { ops: any[]; contentType: string }[] = [];
    const r = await run(m.dir, prRoutes(m.branch, m.tip, patches), ["story", "finish", "--id", "30", "--dry-run"]);
    expect(r.lines.join("\n")).toContain("would: deleted local branch");
    expect(branches(m.dir)).toContain(m.branch);
    expect(patches).toEqual([]);
  });

  it("switches off a clean checked-out merged branch before deleting it", async () => {
    const parent = newParent();
    const m = merged(parent, 30);
    sh(m.dir, ["checkout", m.branch]);
    const r = await run(m.dir, prRoutes(m.branch, m.tip), ["story", "finish", "--id", "30", "--no-state"]);
    expect(r.errs).toEqual([]);
    expect(sh(m.dir, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main");
    expect(branches(m.dir)).not.toContain(m.branch);
  });
});

describe("aihub story start with a process that has other state names", () => {
  it("names the states of the project instead of the bare 400 (live: Basic process To do/Doing/Done)", async () => {
    const parent = newParent();
    const { dir } = makeNamedRepo(parent, "test-repo");
    const routes: Route[] = [
      {
        method: "PATCH",
        match: /\/_apis\/wit\/workitems\/1234\?/,
        respond: (c) =>
          c.body?.some((o: any) => o.path === "/fields/System.State")
            ? { status: 400, body: { message: "The field 'State' contains the value 'Active' that is not in the list of supported values" } }
            : { body: { id: 1234 } },
      },
      { match: /\/_apis\/wit\/workitemtypes\/User%20Story\/states\?/, respond: () => ({ body: { value: [{ name: "To do" }, { name: "Doing" }, { name: "Done" }] } }) },
      ...storyRoutes(1234, { title: "Zoekfunctie bouwen" }),
    ];
    const r = await run(dir, routes, ["story", "start", "--id", "1234"]);
    expect(r.code).not.toBe(0);
    expect(r.errs.join("\n")).toMatch(/state 'Active' does not exist.*To do, Doing, Done.*workItems\.states/);
  });
});
