import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isBareClone, isCloneDir, workTreeFor, worktreePathFor, worktreesOf } from "../src/lib/bareClone.js";
import { parseStoryRef, placeOf, repoHere } from "../src/lib/repoHere.js";
import { commands, main } from "../src/router.js";
import { ctxFor, fakeFetch, sh, tmp, type Route } from "./helpers.js";
import { makeNamedRepo } from "./parity-helpers.js";

/**
 * Functional: a PC with one bare main clone per repository in a group folder (`<root>\<Group>\<REPO NAME WITH SPACES>`) and
 * worktrees under `<root>\<Group>\worktrees\<branch>\<repo>--<branch>`. aihub treats the bare clone as the repository, finds or
 * makes its worktree, and a story link outside any repository leads to that worktree. Never "not a work tree" or "open the clone".
 */
const REPO = "REPO NAAM MET SPATIES";

function bareWorld() {
  const src = makeNamedRepo(tmp(), "repo-src"); // stands for Azure DevOps
  const root = tmp("aihub-git-"); // like C:\git
  const group = join(root, "Groep");
  mkdirSync(group, { recursive: true });
  const bare = join(group, REPO);
  sh(group, ["clone", "-q", "--bare", src.bare, bare]);
  return { src, root, group, bare, home: tmp("aihub-home-") };
}

const run = async (cwd: string, routes: Route[], argv: string[], env: Record<string, string>) => {
  const { fn, calls } = fakeFetch(routes);
  const { ctx, lines, errs } = ctxFor(cwd, fn);
  Object.assign(ctx.env, env);
  const code = await main(argv, ctx, commands);
  return { code, out: lines.join("\n"), err: errs.join("\n"), calls, ctx };
};

describe("a bare main clone is the repository", () => {
  it("is recognised (also with spaces and capitals), and gets a worktree in the user's layout; the second time it is reused", () => {
    const w = bareWorld();
    expect(isCloneDir(w.bare)).toBe(true);
    expect(isBareClone(w.bare)).toBe(true);
    expect(placeOf(join(w.bare, "refs"))).toEqual({ kind: "bare", clone: w.bare });
    const first = workTreeFor(w.bare);
    expect(first).toEqual({ path: join(w.group, "worktrees", "main", `${REPO}--main`), branch: "main", made: true });
    expect(existsSync(join(first.path, "README.md"))).toBe(true);
    // git clone --bare writes no fetch refspec: aihub adds it, so origin/main exists for every base branch
    expect(sh(first.path, ["rev-parse", "--verify", "origin/main"])).toMatch(/^[0-9a-f]{40}$/);
    expect(workTreeFor(w.bare)).toEqual({ path: first.path, branch: "main", made: false });
    expect(placeOf(first.path)).toEqual({ kind: "worktree" });
    // a new branch follows the layout of the existing worktrees
    expect(worktreePathFor(w.bare, "feature/7-x", worktreesOf(w.bare))).toBe(join(w.group, "worktrees", "feature-7-x", `${REPO}--feature-7-x`));
  });

  it("a command started in the bare clone runs in its worktree, never 'must be run in a work tree'", async () => {
    const w = bareWorld();
    const r = await run(w.bare, [], ["repos", "local", "--json"], { AIHUB_COMMON_ROOTS: w.root });
    expect(r.code).toBe(0); // repos looks after itself
    const { fn } = fakeFetch([]);
    const { ctx, errs } = ctxFor(w.bare, fn);
    const here = await repoHere("status", [], ctx);
    expect(here.ctx.cwd).toBe(join(w.group, "worktrees", "main", `${REPO}--main`));
    expect(errs.join("\n")).toMatch(/is a clone without a work tree: ran in its worktree .* \(made on main\)/);
    expect(errs.join("\n")).not.toMatch(/work tree\)?$|must be run in a work tree/);
  });

  it("repos clone <name> outside a repository finds the bare clone (folder name with spaces) and says its worktree", async () => {
    const w = bareWorld();
    const r = await run(w.home, [], ["repos", "clone", REPO], { AIHUB_COMMON_ROOTS: w.root });
    expect(r.code).toBe(0);
    expect(r.out).toContain(`${REPO}: already there (${w.bare})`);
    expect(r.out).toContain(`work on in: ${join(w.group, "worktrees", "main", `${REPO}--main`)}`);
  });
});

describe("a story link outside any repository", () => {
  const routes = (bareRemote: string): Route[] => [
    {
      match: /dev\.azure\.com\/ferron-org\/_apis\/wit\/workitems\/42\?/,
      respond: () => ({ body: { id: 42, relations: [{ rel: "ArtifactLink", url: "vstfs:///Git/Ref/proj-1%2Frid-c%2FGBfeature%2F42-x", attributes: { name: "Branch" } }] } }),
    },
    { match: /dev\.azure\.com\/ferron-org\/_apis\/git\/repositories\?/, respond: () => ({ body: { value: [{ id: "rid-c", name: REPO, project: { name: "test-project" }, remoteUrl: bareRemote }, { id: "rid-d", name: "other", project: { name: "test-project" }, remoteUrl: bareRemote }] } }) },
  ];

  it("parses links, AB# and plain ids", () => {
    expect(parseStoryRef("https://dev.azure.com/ferron-org/test%20project/_workitems/edit/42/")).toEqual({ org: "ferron-org", project: "test project", id: 42 });
    expect(parseStoryRef("https://ferron-org.visualstudio.com/test-project/_workitems/edit/7")).toEqual({ org: "ferron-org", project: "test-project", id: 7 });
    expect(parseStoryRef("AB#12")).toEqual({ id: 12 });
    expect(parseStoryRef("feature/x")).toBeUndefined();
  });

  it("story start <link>: the story's repository (linked branch) on this PC, its worktree; the user's checkout is never switched", async () => {
    const w = bareWorld();
    const { fn } = fakeFetch(routes(w.src.bare));
    const { ctx, errs } = ctxFor(w.home, fn);
    ctx.env.AIHUB_COMMON_ROOTS = w.root;
    const here = await repoHere("story", ["start", "https://dev.azure.com/ferron-org/test-project/_workitems/edit/42"], ctx);
    expect(here.args).toEqual(["start", "--id", "42", "--no-checkout"]);
    expect(here.ctx.cwd).toBe(join(w.group, "worktrees", "main", `${REPO}--main`));
    expect(here.ctx.storyWorktree).toBe(true);
    expect(errs.join("\n")).toContain(`note: not in a repository: story 42 is in ${REPO}`);
  });

  it("a story without a linked branch or PR: one concrete command, never 'open the clone'", async () => {
    const w = bareWorld();
    const r: Route[] = [{ match: /wit\/workitems\/43\?/, respond: () => ({ body: { id: 43, relations: [] } }) }];
    const out = await run(w.home, r, ["story", "start", "https://dev.azure.com/ferron-org/test-project/_workitems/edit/43"], { AIHUB_COMMON_ROOTS: w.root });
    expect(out.code).toBe(1);
    expect(out.err).toContain("run aihub story start --id 43 --repos <repository>");
    expect(out.err).not.toMatch(/open (the|a) clone|not a git repository/i);
  });
});
