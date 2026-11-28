import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { commands, main } from "../src/router.js";
import { fetchOrigins, fetchOriginsSync, gitRawAsync, onePerRepository, parallelRepos, perRepository, pool, repoKey, withRepoLock } from "../src/lib/parallel.js";
import { ctxFor, fakeFetch, sh, write } from "./helpers.js";
import { makeNamedRepo, newParent } from "./parity-helpers.js";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("parallel: the setting", () => {
  it("AIHUB_PARALLEL_REPOS, else parallelRepos in settings.json, else 15; 1 is one after the other, at most 50", () => {
    const home = mkdtempSync(join(tmpdir(), "aihub-par-"));
    expect(parallelRepos({ AIHUB_CONFIG_HOME: home })).toBe(15);
    writeFileSync(join(home, "settings.json"), JSON.stringify({ parallelRepos: 2 }));
    expect(parallelRepos({ AIHUB_CONFIG_HOME: home })).toBe(2);
    expect(parallelRepos({ AIHUB_CONFIG_HOME: home, AIHUB_PARALLEL_REPOS: "1" })).toBe(1);
    expect(parallelRepos({ AIHUB_CONFIG_HOME: home, AIHUB_PARALLEL_REPOS: "99" })).toBe(50);
    expect(parallelRepos({ AIHUB_CONFIG_HOME: home, AIHUB_PARALLEL_REPOS: "zero" })).toBe(2);
  });
});

describe("parallel: pool, per repository, the lock", () => {
  it("pool keeps the order and never runs more than n at once", async () => {
    let busy = 0;
    let most = 0;
    const out = await pool([30, 10, 20, 5, 15], 2, async (ms, i) => {
      busy++;
      most = Math.max(most, busy);
      await wait(ms);
      busy--;
      return i;
    });
    expect(out).toEqual([0, 1, 2, 3, 4]);
    expect(most).toBe(2);
  });

  it("two worktrees of one clone go one after the other; another repository goes at the same time", async () => {
    const parent = newParent();
    const a = makeNamedRepo(parent, "repo-a");
    const b = makeNamedRepo(parent, "repo-b");
    const wt = join(parent, "wt-a");
    sh(a.dir, ["worktree", "add", "-b", "feature/1-x", wt]);
    expect(repoKey(wt)).toBe(repoKey(a.dir));
    expect(repoKey(b.dir)).not.toBe(repoKey(a.dir));
    expect(onePerRepository([a.dir, wt, b.dir])).toEqual([a.dir, b.dir]);
    const log: string[] = [];
    await perRepository([a.dir, wt, b.dir], (d) => d, 4, async (d) => {
      const n = d === a.dir ? "a" : d === wt ? "wt" : "b";
      log.push(`${n}+`);
      await wait(40);
      log.push(`${n}-`);
    });
    // a and b start together; the worktree of a starts only after a ended
    expect(log.slice(0, 2).sort()).toEqual(["a+", "b+"]);
    expect(log.indexOf("wt+")).toBeGreaterThan(log.indexOf("a-"));
  });

  it("withRepoLock: one at a time per repository, also after a failure", async () => {
    const parent = newParent();
    const a = makeNamedRepo(parent, "repo-a");
    const log: string[] = [];
    const one = (n: string, fail = false) =>
      withRepoLock(a.dir, async () => {
        log.push(`${n}+`);
        await wait(20);
        log.push(`${n}-`);
        if (fail) throw new Error("boom");
      });
    const r = await Promise.allSettled([one("1", true), one("2"), one("3")]);
    expect(r.map((x) => x.status)).toEqual(["rejected", "fulfilled", "fulfilled"]);
    expect(log).toEqual(["1+", "1-", "2+", "2-", "3+", "3-"]);
  });

  it("gitRawAsync gives the same result as git, without blocking", async () => {
    const parent = newParent();
    const a = makeNamedRepo(parent, "repo-a");
    const ok = await gitRawAsync(a.dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
    expect(ok).toEqual({ status: 0, stdout: "main", stderr: "" });
    const bad = await gitRawAsync(a.dir, ["rev-parse", "no-such-ref"]);
    expect(bad.status).not.toBe(0);
  });
});

describe("parallel: fetch every repository at once", () => {
  it("fetchOrigins and fetchOriginsSync bring the new commits of every origin", async () => {
    const parent = newParent();
    const repos = ["repo-a", "repo-b", "repo-c"].map((n) => makeNamedRepo(parent, n));
    // a commit on origin that the clones do not have yet
    const other = (r: { bare: string }, n: string) => {
      const c = join(parent, `${n}-other`);
      sh(parent, ["clone", "-q", r.bare, c]);
      sh(c, ["config", "user.name", "Test"]);
      sh(c, ["config", "user.email", "test@example.invalid"]);
      write(c, "new.txt", n);
      sh(c, ["add", "."]);
      sh(c, ["commit", "-q", "-m", n]);
      sh(c, ["push", "-q", "origin", "HEAD:main"]);
      return sh(c, ["rev-parse", "HEAD"]);
    };
    const want = repos.map((r, i) => other(r, `one-${i}`));
    await fetchOrigins(repos.map((r) => r.dir), {});
    expect(repos.map((r) => sh(r.dir, ["rev-parse", "origin/main"]))).toEqual(want);
    const again = repos.map((r, i) => other(r, `two-${i}`));
    fetchOriginsSync(repos.map((r) => r.dir), {});
    expect(repos.map((r) => sh(r.dir, ["rev-parse", "origin/main"]))).toEqual(again);
  });
});

describe("--all-repos runs the repositories at the same time", () => {
  /** Three repositories in a set, each with a pre-commit hook that takes 1.5 s and writes when it started and ended. */
  function slowHookSet() {
    const parent = newParent();
    const times = join(parent, "times");
    mkdirSync(times);
    const team = "language: en\nbranches:\n  protected: [main]\nrepositories:\n  - name: repo-a\n  - name: repo-b\n  - name: repo-c\n";
    const folder = join(parent, "worktrees", "story-7");
    const meta = { story: 7, branch: "feature/7-par", repos: [] as { name: string; source: string; path: string }[] };
    for (const name of ["repo-a", "repo-b", "repo-c"]) {
      const r = makeNamedRepo(parent, name);
      sh(r.dir, ["config", "user.name", "Test"]);
      sh(r.dir, ["config", "user.email", "test@example.invalid"]);
      write(r.dir, ".agents/skills/_shared/references/team.yaml", team);
      sh(r.dir, ["add", "."]);
      sh(r.dir, ["commit", "-q", "-m", "team"]);
      const file = join(times, `${name}.txt`).replace(/\\/g, "/");
      const hook = join(r.dir, ".git", "hooks", "pre-commit");
      writeFileSync(hook, `#!/bin/sh\nnode -e "const f='${file}';require('fs').appendFileSync(f,'start '+Date.now()+'\\\\n');setTimeout(()=>require('fs').appendFileSync(f,'end '+Date.now()+'\\\\n'),1500)"\n`);
      chmodSync(hook, 0o755);
      const path = join(folder, name);
      sh(r.dir, ["worktree", "add", "-q", "-b", meta.branch, path]);
      meta.repos.push({ name, source: r.dir, path });
      write(path, "src/x.py", `x = "${name}"\n`);
    }
    write(folder, ".aihub-set.json", JSON.stringify(meta));
    return { times, first: meta.repos[0].path };
  }
  const span = (times: string, name: string) => {
    const t = readFileSync(join(times, `${name}.txt`), "utf8");
    return { start: Number(/start (\d+)/.exec(t)![1]), end: Number(/end (\d+)/.exec(t)![1]) };
  };

  it("commit --all-repos: the hooks of the repositories overlap; the table keeps the set's order", async () => {
    const s = slowHookSet();
    const { fn } = fakeFetch([]);
    const { ctx, lines } = ctxFor(s.first, fn);
    ctx.env = { ...ctx.env, AIHUB_PARALLEL_REPOS: "3" };
    const code = await main(["commit", "--all-repos", "--type", "feat", "--subject", "par"], ctx, commands);
    expect(code).toBe(0);
    const out = lines.join("\n");
    expect(out.indexOf("repo-a")).toBeLessThan(out.indexOf("repo-b"));
    expect(out.indexOf("repo-b")).toBeLessThan(out.indexOf("repo-c"));
    const [a, b, c] = ["repo-a", "repo-b", "repo-c"].map((n) => span(s.times, n));
    // every hook started before the others ended: they ran at the same time
    expect(Math.max(a.start, b.start, c.start)).toBeLessThan(Math.min(a.end, b.end, c.end));
  }, 60_000);

  it("AIHUB_PARALLEL_REPOS=1: one after the other", async () => {
    const s = slowHookSet();
    const { fn } = fakeFetch([]);
    const { ctx } = ctxFor(s.first, fn);
    ctx.env = { ...ctx.env, AIHUB_PARALLEL_REPOS: "1" };
    expect(await main(["commit", "--all-repos", "--type", "feat", "--subject", "one"], ctx, commands)).toBe(0);
    const [a, b, c] = ["repo-a", "repo-b", "repo-c"].map((n) => span(s.times, n));
    expect(b.start).toBeGreaterThanOrEqual(a.end);
    expect(c.start).toBeGreaterThanOrEqual(b.end);
  }, 60_000);
});
