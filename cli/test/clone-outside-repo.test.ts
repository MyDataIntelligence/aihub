import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { shownGitArgs } from "../src/lib/trace.js";
import { commands, main } from "../src/router.js";
import { ctxFor, fakeFetch, sh, tmp, type Route } from "./helpers.js";
import { makeNamedRepo, newParent } from "./parity-helpers.js";

/**
 * Functional: an agent started in the home folder (no git repository) is asked to work in a team repository that is not
 * on this PC yet. `aihub repos clone <name>` finds it in Azure DevOps and clones it next to the other clones; the second
 * time the clone is used again. Never "open the repository yourself".
 */
const run = async (cwd: string, routes: Route[], argv: string[], env: Record<string, string>) => {
  const { fn, calls } = fakeFetch(routes);
  const { ctx, lines, errs } = ctxFor(cwd, fn);
  Object.assign(ctx.env, env);
  const code = await main(argv, ctx, commands);
  return { code, out: lines.join("\n"), err: errs.join("\n"), calls };
};

const orgRoutes = (bareTemplate: string, counter: { n: number }): Route[] => [
  {
    match: /dev\.azure\.com\/ferron-org\/_apis\/git\/repositories\?/,
    respond: () => (
      (counter.n += 1),
      {
        body: {
          value: [
            { id: "a", name: "repo-a", project: { name: "test-project" }, remoteUrl: "https://ferron-org@dev.azure.com/ferron-org/test-project/_git/repo-a" },
            { id: "t", name: "dbt-template", project: { name: "team-project" }, remoteUrl: bareTemplate },
            { id: "x", name: "twin", project: { name: "test-project" }, remoteUrl: bareTemplate },
            { id: "y", name: "twin", project: { name: "team-project" }, remoteUrl: bareTemplate },
          ],
        },
      }
    ),
  },
];

function world() {
  const reposRoot = newParent(); // where this PC keeps its clones
  makeNamedRepo(reposRoot, "repo-a"); // an Azure DevOps clone of ferron-org: tells aihub the organisation and the place
  const template = makeNamedRepo(tmp(), "dbt-template"); // the team repository in Azure DevOps (a bare remote)
  const home = tmp("aihub-home-"); // no git repository
  return { reposRoot, template, home, env: { AIHUB_COMMON_ROOTS: reposRoot, GIT_TERMINAL_PROMPT: "0" } };
}

describe("aihub repos clone outside a git repository", () => {
  it("clones a team repository by name next to the other clones, then reuses it; the agent is told where to work", async () => {
    const w = world();
    const counter = { n: 0 };
    const first = await run(w.home, orgRoutes(w.template.bare, counter), ["repos", "clone", "dbt-template"], w.env);
    expect(first.err).not.toMatch(/not a git repository|rev-parse/);
    expect(first.code).toBe(0);
    const dir = join(w.reposRoot, "dbt-template");
    expect(first.out).toContain(`team-project/dbt-template: cloned (${dir})`);
    expect(first.out).toContain(`work on in: ${dir}`);
    expect(sh(dir, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main");
    expect(existsSync(join(dir, "README.md"))).toBe(true);

    const again = await run(w.home, orgRoutes(w.template.bare, counter), ["repos", "clone", "dbt-template", "--json"], w.env);
    const j = JSON.parse(again.out);
    expect(j).toEqual([{ repo: "dbt-template", project: expect.any(String), path: dir, status: "already there" }]);
    expect(counter.n).toBe(1); // the reuse needs no call to Azure DevOps
  });

  it("an ambiguous or unknown name names the one command to run, never 'open the repository'", async () => {
    const w = world();
    const r = await run(w.home, orgRoutes(w.template.bare, { n: 0 }), ["repos", "clone", "twin,nope"], w.env);
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("aihub repos clone test-project/twin");
    expect(r.out).toContain("aihub repos clone team-project/twin");
    expect(r.out).toMatch(/nope: failed: not found in Azure DevOps \(ferron-org\)/);
    expect(`${r.out}\n${r.err}`).not.toMatch(/open the repo|not a git repository/i);
  });

  it("without any known organisation: one concrete command with --org", async () => {
    const home = tmp("aihub-home-");
    const r = await run(home, [], ["repos", "clone", "dbt-template"], { AIHUB_COMMON_ROOTS: tmp("aihub-empty-") });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("aihub repos clone dbt-template --org <organisation>");
  });

  it("a dry run or a trace never shows the sign-in header of the clone", () => {
    expect(shownGitArgs(["-c", "http.extraheader=Authorization: Bearer eyJsecret.token", "clone", "--quiet", "u", "d"])).toBe("-c http.extraheader=Authorization: Bearer *** clone --quiet u d");
    expect(shownGitArgs(["-c", "http.extraheader=Authorization: Basic OnN5bnRoZXRpYw==", "clone"])).not.toContain("OnN5");
  });

  it("repos list works outside a repository too", async () => {
    const w = world();
    const r = await run(w.home, orgRoutes(w.template.bare, { n: 0 }), ["repos", "list", "--filter", "dbt"], w.env);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/team-project\/dbt-template\s+not cloned/);
  });
});
