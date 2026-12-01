import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { commands, main } from "../src/router.js";
import { findSet } from "../src/lib/setInfo.js";
import { isJournaled, nextHint, readJournal } from "../src/lib/journal.js";
import { ctxFor, fakeFetch, sh, write, type Route } from "./helpers.js";
import { makeNamedRepo, newParent, storyRoutes } from "./parity-helpers.js";

const TEAM = "language: en\nbranches:\n  protected: [main]\nrepositories:\n  - name: repo-a\n  - name: repo-b\n";

/** Two repositories checked out as a worktree set for story 5 (what `aihub worktree create` leaves behind). */
function makeSet() {
  const parent = newParent();
  const a = makeNamedRepo(parent, "repo-a");
  const b = makeNamedRepo(parent, "repo-b");
  for (const r of [a, b]) {
    sh(r.dir, ["config", "user.name", "Test"]);
    sh(r.dir, ["config", "user.email", "test@example.invalid"]);
    write(r.dir, ".agents/skills/_shared/references/team.yaml", TEAM);
    sh(r.dir, ["add", "."]);
    sh(r.dir, ["commit", "-m", "team"]);
    sh(r.dir, ["push", "origin", "main"]);
  }
  const folder = join(parent, "worktrees", "story-5");
  const meta = { story: 5, branch: "feature/5-set-demo", repos: [] as { name: string; source: string; path: string }[] };
  for (const [name, r] of [["repo-a", a], ["repo-b", b]] as const) {
    const path = join(folder, name);
    sh(r.dir, ["worktree", "add", "-b", "feature/5-set-demo", path]);
    meta.repos.push({ name, source: r.dir, path });
  }
  write(folder, ".aihub-set.json", JSON.stringify(meta));
  return { parent, folder, a: meta.repos[0].path, b: meta.repos[1].path, aMain: a.dir, bMain: b.dir };
}

async function run(cwd: string, argv: string[], routes: Route[] = []) {
  const { fn } = fakeFetch(routes);
  const { ctx, lines, errs } = ctxFor(cwd, fn);
  ctx.now = () => Date.parse("2026-11-18T12:00:00Z");
  const code = await main(argv, ctx, commands);
  return { code, out: lines.join("\n"), errs: errs.join("\n") };
}

describe("worktree set: --all-repos", () => {
  it("findSet recognises the set folder and every repository inside it", () => {
    const s = makeSet();
    expect(findSet(s.a)?.story).toBe(5);
    expect(findSet(s.folder)?.repos.map((r) => r.name)).toEqual(["repo-a", "repo-b"]);
    expect(findSet(s.aMain)).toBeUndefined();
  });

  it("commit --all-repos commits the repository with changes, skips the unchanged one and prints one table", async () => {
    const s = makeSet();
    write(s.a, "src/new.py", "x = 1\n");
    write(s.a, "src/__pycache__/new.cpython-312.pyc", "bin\n");
    const r = await run(s.a, ["commit", "--all-repos", "--type", "feat", "--subject", "add the thing"]);
    expect(r.errs).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/commit --all-repos \(set story-5\): repo-a committed .*; repo-b skipped: nothing to commit/);
    expect(r.out).toMatch(/repo-a\s+no\s+/);
    expect(r.out).toMatch(/repo-b\s+no\s+.*skipped: nothing to commit/);
    expect(sh(s.a, ["log", "-1", "--format=%s"])).toContain("add the thing");
    expect(sh(s.a, ["show", "--name-only", "--format=", "HEAD"])).not.toContain("pycache");
    expect(sh(s.b, ["log", "-1", "--format=%s"])).toBe("team");
    // each repository keeps its own journal line, with its branch
    expect(readJournal(s.b)[0]).toMatchObject({ branch: "feature/5-set-demo", status: "ok" });
    expect(readJournal(s.b)[0].result).toContain("skipped");
    expect(readJournal(s.a)[0].result).toContain("committed");
  });

  it("a plain commit in a set reminds that the other repositories have changes; worktree list works from inside the set", async () => {
    const s = makeSet();
    write(s.a, "a.txt", "1\n");
    write(s.b, "b.txt", "2\n");
    const r = await run(s.a, ["commit", "--type", "feat", "--subject", "only a"]);
    expect(r.out).toContain("note: set story-5: repo-b also has uncommitted changes; aihub commit --all-repos");
    const l = await run(s.a, ["worktree", "list"]);
    expect(l.out).toContain("story 5");
    expect(l.out).toContain("repo-b");
  });

  it("continues after an error in one repository and fails at the end naming it", async () => {
    const s = makeSet();
    write(s.a, "a.txt", "1\n");
    write(s.b, "b.txt", "2\n");
    // a failing pre-commit hook in repo-b only (the hooks folder is shared by the worktrees of that repository)
    const hooks = resolve(s.b, sh(s.b, ["rev-parse", "--git-path", "hooks"]));
    mkdirSync(hooks, { recursive: true });
    writeFileSync(join(hooks, "pre-commit"), "#!/bin/sh\necho nope >&2\nexit 1\n");
    chmodSync(join(hooks, "pre-commit"), 0o755);
    const r = await run(s.a, ["commit", "--all-repos", "--type", "feat", "--subject", "both"]);
    expect(r.code).toBe(1);
    expect(r.errs).toContain("failed in repo-b");
    expect(sh(s.a, ["log", "-1", "--format=%s"])).toContain("both");
    expect(r.out).toMatch(/repo-b .*failed:/);
  });

  it("a hook failure is shown in full under the table (the check, its lines, the choices), not cut off", async () => {
    const s = makeSet();
    write(s.a, "a.txt", "1\n");
    write(s.b, "b.txt", "2\n");
    const hooks = resolve(s.b, sh(s.b, ["rev-parse", "--git-path", "hooks"]));
    mkdirSync(hooks, { recursive: true });
    writeFileSync(join(hooks, "pre-commit"), "#!/bin/sh\necho 'src/b.py:1:1: E501 line too long, and a long explanation that a table cell of one hundred and ten characters would cut off' >&2\nexit 1\n");
    chmodSync(join(hooks, "pre-commit"), 0o755);
    const r = await run(s.a, ["commit", "--all-repos", "--type", "feat", "--subject", "both"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("would cut off");
    expect(r.out).toContain("skip all hooks this once:");
  });

  it("--all-repos in a set with one repository prints what the command says itself, in full", async () => {
    const s = makeSet();
    const one = JSON.parse(readFileSync(join(s.folder, ".aihub-set.json"), "utf8"));
    one.repos = one.repos.slice(0, 1);
    writeFileSync(join(s.folder, ".aihub-set.json"), JSON.stringify(one));
    write(s.a, "a.txt", "1\n");
    const r = await run(s.a, ["commit", "--all-repos", "--type", "feat", "--subject", "only a"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^committed \w+ on feature\/5-set-demo/m);
    expect(r.out).not.toContain("--all-repos (set story-5)");
  });

  it("--all-repos outside a set and without sibling checkouts on the same branch explains itself", async () => {
    const s = makeSet();
    sh(s.bMain, ["checkout", "-b", "other"]);
    const r = await run(s.aMain, ["commit", "--all-repos", "--type", "feat", "--subject", "x"]);
    expect(r.code).toBe(1);
    expect(r.errs).toContain("worktree set");
  });

  it("status shows the Set line", async () => {
    const s = makeSet();
    const r = await run(s.a, ["status"]);
    expect(r.out).toContain("Set: story-5 with repo-a, repo-b");
    // the real folders, so the agent never types a path of its own (kern6: an invented path left the set and stopped the run)
    expect(r.out).toContain(`Repository folders (use these paths as they are, never type or change one): repo-a = ${s.a}; repo-b = ${s.b}`);
  });

  it("status in the set folder itself (no repository) names the repositories and their folders", async () => {
    const s = makeSet();
    const r = await run(s.folder, ["status"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("story-5, 2 repository(ies) on feature/5-set-demo");
    expect(r.out).toContain(`repo-a = ${s.a}; repo-b = ${s.b}`);
    const j = JSON.parse((await run(s.folder, ["status", "--json"])).out);
    expect(j.set.repos.map((x: { path: string }) => x.path)).toEqual([s.a, s.b]);
  });
});

describe("journal and resume", () => {
  it("records actions, not reads; a failure is recorded with its message", async () => {
    const s = makeSet();
    write(s.a, "x.txt", "1\n");
    await run(s.a, ["commit", "--type", "feat", "--subject", "first"]);
    await run(s.a, ["status"]);
    await run(s.a, ["note", "list"]);
    const bad = await run(s.a, ["commit", "--type", "feat", "--subject", "nothing"]);
    expect(bad.code).toBe(1);
    const j = readJournal(s.a);
    expect(j.map((e) => e.command)).toEqual(['aihub commit --type feat --subject first', 'aihub commit --type feat --subject nothing']);
    expect(j[0]).toMatchObject({ status: "ok", at: "2026-11-18T12:00:00Z" });
    expect(j[0].next).toContain("aihub pr create");
    expect(j[1].status).toBe("failed");
    // the file lives in the git common dir, so both worktrees of a repository share it and it is never committed
    const f = join(sh(s.a, ["rev-parse", "--git-common-dir"]), "aihub", "journal.md");
    expect(existsSync(f.startsWith("/") || /^[A-Za-z]:/.test(f) ? f : join(s.a, f))).toBe(true);
    expect(sh(s.a, ["status", "--porcelain"])).toBe("");
  });

  it("note add goes into the journal with its text", async () => {
    const s = makeSet();
    await run(s.a, ["note", "add", "decided to keep the old API"]);
    expect(readJournal(s.a)[0].command).toContain("decided to keep the old API");
  });

  it("status --resume prints last time, plan done/left and next step without any network call", async () => {
    const s = makeSet();
    write(s.a, "x.txt", "1\n");
    await run(s.a, ["commit", "--type", "feat", "--subject", "first change"]);
    await run(s.a, ["note", "add", "waiting for the API owner"]);
    write(s.a, "y.txt", "2\n");
    const { fn, calls } = fakeFetch([]);
    const { ctx, lines } = ctxFor(s.a, fn);
    ctx.now = () => Date.parse("2026-11-18T12:30:00Z");
    expect(await main(["status", "--resume"], ctx, commands)).toBe(0);
    expect(calls).toHaveLength(0);
    const out = lines.join("\n");
    expect(out).toMatch(/Last time: aihub commit .* \(30 min ago\)/);
    expect(out).toContain("Plan done: committed; left: ");
    expect(out).toContain("Next step: there are uncommitted changes");
    expect(out).toContain("Note: waiting for the API owner");
    expect(out).toContain("Set: story-5");
  });

  it("status --resume never shows journal lines of another branch in the same clone", async () => {
    const s = makeSet();
    // the main checkout of repo-a works on another branch and writes to the shared journal
    sh(s.aMain, ["switch", "-c", "feature/9-andere-story"]);
    write(s.aMain, "z.txt", "1\n");
    await run(s.aMain, ["commit", "--type", "feat", "--subject", "other story work"]);
    expect(readJournal(s.a).some((e) => e.branch === "feature/9-andere-story")).toBe(true);
    const r = await run(s.a, ["status", "--resume"]);
    expect(r.out).not.toContain("other story work");
    expect(r.out).toContain("Last time: nothing recorded yet");
  });

  it("aihub status shows the last step of this branch and the latest note, so resume is one call", async () => {
    const s = makeSet();
    write(s.a, "x.txt", "1\n");
    await run(s.a, ["commit", "--type", "feat", "--subject", "first change"]);
    await run(s.a, ["note", "add", "waiting for the API owner"]);
    const { fn } = fakeFetch([]);
    const { ctx, lines } = ctxFor(s.a, fn);
    ctx.now = () => Date.parse("2026-11-18T12:30:00Z");
    expect(await main(["status"], ctx, commands)).toBe(0);
    const out = lines.join("\n");
    expect(out).toMatch(/Last time: aihub commit --type feat --subject first change -> .* \(30 min ago\)/);
    expect(out).toContain("Note: waiting for the API owner");
    lines.length = 0;
    await main(["status", "--json"], ctx, commands);
    const j = JSON.parse(lines[0]);
    expect(j.last).toMatchObject({ command: "aihub commit --type feat --subject first change", status: "ok", ago: "30 min ago" });
    expect(j.note).toBe("waiting for the API owner");
  });

  it("the Dutch team gets the Dutch labels", async () => {
    const s = makeSet();
    write(s.a, ".agents/skills/_shared/references/team.yaml", TEAM.replace("language: en", "language: nl"));
    const r = await run(s.a, ["status", "--resume"]);
    expect(r.out).toContain("Vorige keer: nog niets vastgelegd");
    expect(r.out).toContain("Plan gedaan: -; rest:");
    expect(r.out).toContain("Volgende stap:");
  });

  it("nextHint and isJournaled", () => {
    expect(nextHint("pipeline", ["follow"], true, "PR !1: all 1 pipeline run(s) finished green")).toContain("comments get");
    expect(nextHint("pipeline", ["follow"], true, "failed: build")).toContain("skill pipeline");
    expect(isJournaled("status", [])).toBe(false);
    expect(isJournaled("commit", ["--type", "x"])).toBe(true);
    expect(isJournaled("pr", ["changes"])).toBe(false);
    expect(isJournaled("story", ["recall", "--id", "5"])).toBe(false);
    expect(isJournaled("pr", ["create", "--dry-run"])).toBe(false);
  });

  it("story recall joins ADO and the journal; story search finds a title and journal lines", async () => {
    const s = makeSet();
    write(s.a, "x.txt", "1\n");
    await run(s.a, ["commit", "--type", "feat", "--subject", "recall me"]);
    const routes: Route[] = [
      ...storyRoutes(5, { title: "Orders exporteren", state: "Doing" }),
      { method: "POST", match: /wit\/wiql/, respond: () => ({ body: { workItems: [{ id: 5 }] } }) },
      { match: /wit\/workitems\?ids=5/, respond: () => ({ body: { value: [{ id: 5, fields: { "System.Id": 5, "System.Title": "Orders exporteren", "System.State": "Doing" } }] } }) },
    ];
    const r = await run(s.a, ["story", "recall", "--id", "5"], routes);
    expect(r.out).toContain("Story 5 [Doing] Orders exporteren");
    expect(r.out).toContain("Journal (latest 10):");
    expect(r.out).toContain("commit --type feat --subject recall me");
    const q = await run(s.a, ["story", "search", "orders"], routes);
    expect(q.out).toContain("5 [Doing] Orders exporteren");
  });
});
