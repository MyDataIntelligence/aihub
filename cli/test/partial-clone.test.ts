import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { gitSignInEnv } from "../src/lib/gitSignIn.js";
import { fetchFileHistory } from "../src/lib/partialClone.js";
import { commands, main } from "../src/router.js";
import { ctxFor, fakeFetch, sh, tmp, write, type Route } from "./helpers.js";
import { makeNamedRepo, newParent } from "./parity-helpers.js";

/**
 * Functional: a clone aihub makes is light (only the files of the checked-out version; old versions come later), everything
 * that reads old versions still works, and aihub fetches the old versions of a file in one fetch, never one per version.
 * A team that does not want it switches it off in team.yaml.
 */
function world() {
  const reposRoot = newParent();
  makeNamedRepo(reposRoot, "repo-a"); // tells aihub the organisation and where this PC keeps its clones
  const remote = makeNamedRepo(tmp(), "test-project");
  for (let i = 1; i <= 5; i++) {
    write(remote.dir, "README.md", `version ${i}\n`);
    sh(remote.dir, ["commit", "-qam", `docs: version ${i}`]);
  }
  sh(remote.dir, ["push", "-q", "origin", "main"]);
  sh(remote.bare, ["config", "uploadpack.allowFilter", "true"]);
  sh(remote.bare, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
  const url = `file:///${remote.bare.replace(/\\/g, "/").replace(/^\//, "")}`;
  const routes: Route[] = [
    { match: /dev\.azure\.com\/ferron-org\/_apis\/git\/repositories\?/, respond: () => ({ body: { value: [{ id: "t", name: "test-project", project: { name: "test-project" }, remoteUrl: url }] } }) },
  ];
  return { reposRoot, routes, home: tmp("aihub-home-"), env: { AIHUB_COMMON_ROOTS: reposRoot, GIT_TERMINAL_PROMPT: "0" } };
}

const clone = async (w: ReturnType<typeof world>) => {
  const { fn } = fakeFetch(w.routes);
  const { ctx, lines, errs } = ctxFor(w.home, fn);
  Object.assign(ctx.env, w.env);
  const code = await main(["repos", "clone", "test-project"], ctx, commands);
  return { code, out: `${lines.join("\n")}\n${errs.join("\n")}`, dir: join(w.reposRoot, "test-project") };
};
const missingVersions = (dir: string) => sh(dir, ["rev-list", "--objects", "--missing=print", "--all"]).split("\n").filter((l) => l.startsWith("?")).length;

describe("lighter clones (git clone --filter=blob:none)", () => {
  it("a new clone has the checked-out files only; blame gets all old versions of a file in one fetch", async () => {
    const w = world();
    const r = await clone(w);
    expect(r.code, r.out).toBe(0);
    expect(sh(r.dir, ["config", "remote.origin.promisor"])).toBe("true");
    expect(existsSync(join(r.dir, "README.md"))).toBe(true);
    expect(sh(r.dir, ["status", "--porcelain"])).toBe("");
    expect(sh(r.dir, ["log", "--oneline"]).split("\n")).toHaveLength(6); // all commits are there
    expect(missingVersions(r.dir)).toBe(5); // the older README versions are not downloaded

    expect(fetchFileHistory(r.dir, "HEAD", "README.md")).toBe(5);
    expect(missingVersions(r.dir)).toBe(0);
    // blame now needs nothing from the server: with lazy fetching forbidden it still works
    const blame = spawnSync("git", ["blame", "--porcelain", "HEAD", "--", "README.md"], { cwd: r.dir, encoding: "utf8", env: { ...process.env, GIT_NO_LAZY_FETCH: "1" } });
    expect(blame.status, blame.stderr).toBe(0);
    expect(fetchFileHistory(r.dir, "HEAD", "README.md")).toBe(0); // the second time: nothing to fetch, no fetch started

    // a fetch of an old version inside any git command (blame, checkout) signs in like the clone did: no credential manager per fetch
    sh(r.dir, ["config", "remote.origin.url", "https://dev.azure.com/ferron-org/test-project/_git/test-project"]);
    const env = { AIHUB_ADO_PAT: "synthetic-pat", AIHUB_CONFIG_HOME: tmp("aihub-cfg-") };
    expect(gitSignInEnv(r.dir, ["blame", "README.md"], env)?.GIT_CONFIG_KEY_0).toBe("http.https://dev.azure.com/.extraHeader");
    expect(gitSignInEnv(r.dir, ["blame", "README.md"], { ...env, AIHUB_GIT_SIGN_IN_WITH_AIHUB_TOKEN: "0" })).toBeUndefined();
  });

  it("team.yaml clones.fetchOldFileVersionsOnlyWhenNeeded: false makes a full clone", async () => {
    const w = world();
    write(w.home, ".agents/skills/_shared/references/team.yaml", "version: 1\nclones:\n  fetchOldFileVersionsOnlyWhenNeeded: false\n");
    const r = await clone(w);
    expect(r.code, r.out).toBe(0);
    expect(sh(r.dir, ["config", "--default", "", "remote.origin.promisor"])).toBe("");
    expect(missingVersions(r.dir)).toBe(0);
  });
});
