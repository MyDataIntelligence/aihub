import { existsSync, mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/router.js";
import { decideRow, lastUsedOf, staleSets, type CleanupRow } from "../src/lib/worktreeCleanup.js";
import { ctxFor, fakeFetch, makeRepo, sh, tmp, type Route } from "./helpers.js";

/** A worktree of `dir` on a new branch, optionally pushed. */
function worktree(dir: string, branch: string, o: { push?: boolean; commit?: boolean } = {}) {
  const path = join(dirname(dir), "wt", branch.replace(/\//g, "-"));
  sh(dir, ["worktree", "add", "-b", branch, path, "main"]);
  if (o.commit !== false) {
    writeFileSync(join(path, `${branch.replace(/\//g, "-")}.txt`), "work\n");
    sh(path, ["add", "."]);
    sh(path, ["commit", "-m", branch]);
  }
  if (o.push) sh(path, ["push", "-u", "origin", branch]);
  return path;
}

const pr = (id: number, branch: string, status: string): Route => ({
  match: new RegExp(`pullrequests\\?.*searchCriteria\\.sourceRefName=refs%2Fheads%2F${encodeURIComponent(branch).replace(/%/g, "%25").replace(/%25/g, "%")}`),
  respond: () => ({ body: { value: [{ pullRequestId: id, status, sourceRefName: `refs/heads/${branch}`, creationDate: "2026-11-20T10:00:00Z" }] } }),
});
/** The stories: one batch request (wit/workitems?ids=...) answers every id that is asked for and known here. */
const stories = (known: Record<number, string>): Route => ({
  match: /_apis\/wit\/workitems\?/,
  respond: (call) => {
    const ids = decodeURIComponent(/[?&]ids=([^&]+)/.exec(call.url)?.[1] ?? "").split(",").map(Number);
    return { body: { value: ids.filter((id) => known[id]).map((id) => ({ id, fields: { "System.Title": `Story ${id}`, "System.State": known[id] } })) } };
  },
});

describe("worktree cleanup decisions", () => {
  it("preselects done work without local work, never local work", () => {
    expect(decideRow({ uncommitted: 0, unpushed: 0, pr: { id: 5, status: "completed" } })).toEqual({ reasons: ["PR !5 completed"], warning: undefined, preselected: true });
    expect(decideRow({ uncommitted: 0, unpushed: 0, story: { id: 7, state: "Closed", done: true } }).preselected).toBe(true);
    expect(decideRow({ uncommitted: 0, unpushed: 0, merged: true }).preselected).toBe(true);
    expect(decideRow({ uncommitted: 2, unpushed: 0, pr: { id: 5, status: "abandoned" } })).toEqual({ reasons: ["PR !5 abandoned"], warning: "local work: 2 uncommitted", preselected: false });
    expect(decideRow({ uncommitted: 0, unpushed: 1, merged: true }).preselected).toBe(false);
    expect(decideRow({ uncommitted: 0, unpushed: 0, pr: { id: 6, status: "active" }, story: { id: 8, state: "Active", done: false } })).toEqual({ reasons: [], warning: undefined, preselected: false });
  });
});

describe("aihub worktree cleanup", () => {
  it("lists the worktrees with PR, story, local work and merged, and preselects only finished clean ones", async () => {
    const { dir } = makeRepo();
    const done = worktree(dir, "feature/7-done", { push: true });
    const dirty = worktree(dir, "feature/8-wip", { push: true });
    writeFileSync(join(dirty, "notes.txt"), "not committed\n");
    worktree(dir, "feature/9-active", { push: true });
    const merged = worktree(dir, "feature/10-merged", { push: true });
    sh(dir, ["merge", "--ff-only", "feature/10-merged"]);
    sh(dir, ["push", "origin", "main"]);
    const unpushed = worktree(dir, "feature/11-local");
    const f = fakeFetch([pr(41, "feature/7-done", "completed"), pr(42, "feature/8-wip", "completed"), pr(43, "feature/9-active", "active"), stories({ 7: "Closed", 8: "Closed", 9: "Active", 10: "Active", 11: "New" })]);
    const { ctx, lines } = ctxFor(dir, f.fn);
    expect(await main(["worktree", "cleanup", "--json"], ctx)).toBe(0);
    const j = JSON.parse(lines.join(""));
    const by = (b: string) => j.worktrees.find((w: { branch: string }) => w.branch === b);
    expect(by("feature/7-done")).toMatchObject({ preselected: true, pr: { id: 41, status: "completed" }, story: { id: 7, state: "Closed", done: true }, uncommitted: 0, unpushed: 0 });
    expect(by("feature/7-done").reasons).toEqual(["PR !41 completed", "story 7 Closed"]);
    expect(by("feature/8-wip")).toMatchObject({ preselected: false, uncommitted: 1, warning: "local work: 1 uncommitted" });
    expect(by("feature/9-active")).toMatchObject({ preselected: false, reasons: [] });
    expect(by("feature/10-merged")).toMatchObject({ preselected: true, merged: true, reasons: ["merged"] });
    expect(by("feature/11-local")).toMatchObject({ preselected: false, unpushed: 1 });
    expect(by("feature/7-done").sizeBytes).toBeGreaterThan(0);
    expect(by("feature/7-done").lastActive).toBeGreaterThan(0);
    expect(j.preselected).toBe(2);
    void done;
    void merged;
    void unpushed;
  });

  it("removes the chosen worktrees safely: a junction inside is taken out first and its target stays", async () => {
    const { dir } = makeRepo();
    const done = worktree(dir, "feature/7-done", { push: true });
    const shared = join(tmp("shared-"), "node_modules");
    mkdirSync(join(shared, "pkg"), { recursive: true });
    writeFileSync(join(shared, "pkg", "index.js"), "module.exports = 1;\n");
    symlinkSync(shared, join(done, "node_modules"), "junction");
    writeFileSync(join(dir, ".git", "info", "exclude"), "node_modules\n");
    const dirty = worktree(dir, "feature/8-wip", { push: true });
    writeFileSync(join(dirty, "notes.txt"), "not committed\n");
    const f = fakeFetch([pr(41, "feature/7-done", "completed"), pr(42, "feature/8-wip", "completed")]);
    const { ctx, lines } = ctxFor(dir, f.fn);
    expect(await main(["worktree", "cleanup", "--json", "--remove", `${done},${dirty}`, "--delete-branch"], ctx)).toBe(0);
    const j = JSON.parse(lines.join(""));
    expect(j.removed.map((r: { branch: string; removed: boolean }) => [r.branch, r.removed])).toEqual([
      ["feature/7-done", true],
      ["feature/8-wip", false],
    ]);
    expect(j.removed[1].note).toMatch(/kept: uncommitted changes/);
    expect(j.freedBytes).toBeGreaterThan(0);
    expect(existsSync(done)).toBe(false);
    expect(existsSync(dirty)).toBe(true);
    // the junction's target was not emptied
    expect(readFileSync(join(shared, "pkg", "index.js"), "utf8")).toContain("module.exports");
    expect(sh(dir, ["worktree", "list"])).not.toContain("7-done");
  });

  it("works offline: no PR or story, only git facts", async () => {
    const { dir } = makeRepo();
    worktree(dir, "feature/7-x", { push: true });
    const f = fakeFetch([]);
    const { ctx, lines } = ctxFor(dir, f.fn);
    expect(await main(["worktree", "cleanup", "--json", "--offline", "--no-size"], ctx)).toBe(0);
    const w = JSON.parse(lines.join("")).worktrees[0];
    expect(w).toMatchObject({ branch: "feature/7-x", preselected: false });
    expect(w.pr).toBeUndefined();
    expect(w.sizeBytes).toBeUndefined();
    expect(f.calls).toHaveLength(0);
  });
});

const DAY = 86_400_000;

/** Makes a worktree look untouched for `days` days (its git files: index, logs/HEAD, HEAD). */
function age(worktree: string, days: number) {
  const g = /^gitdir:\s*(.+)$/m.exec(readFileSync(join(worktree, ".git"), "utf8"))![1].trim();
  const gitDir = isAbsolute(g) ? g : resolve(worktree, g);
  const t = new Date(Date.now() - days * DAY);
  for (const f of ["index", join("logs", "HEAD"), "HEAD"]) if (existsSync(join(gitDir, f))) utimesSync(join(gitDir, f), t, t);
}

describe("unused worktrees and sets", () => {
  it("decides: unused and clean is preselected; local work or an open PR is shown with a warning, never ticked", () => {
    expect(decideRow({ uncommitted: 0, unpushed: 0, unusedDays: 8 })).toEqual({ reasons: ["not used for 8 days"], warning: undefined, preselected: true, stale: true });
    expect(decideRow({ uncommitted: 1, unpushed: 2, unusedDays: 8 })).toEqual({ reasons: ["not used for 8 days"], warning: "local work: 1 uncommitted, 2 unpushed", preselected: false, stale: true });
    expect(decideRow({ uncommitted: 0, unpushed: 0, unusedDays: 9, pr: { id: 4, status: "active" } })).toEqual({ reasons: ["not used for 9 days"], warning: "PR !4 active", preselected: false, stale: true });
    expect(decideRow({ uncommitted: 0, unpushed: 0, unusedDays: 1 })).toEqual({ reasons: [], warning: undefined, preselected: false });
    expect(decideRow({ uncommitted: 0, unpushed: 0, unusedDays: 3 }, 3).preselected).toBe(true);
  });

  it("counts a window that opened the worktree or its set as use", () => {
    const old = Date.now() - 10 * DAY;
    const yesterday = new Date(Date.now() - DAY).toISOString();
    expect(lastUsedOf("C:/sets/x/api", old, [], undefined)).toBe(old);
    expect(lastUsedOf("C:/sets/x/api", old, [{ kind: "set", id: "c:\\sets\\x", label: "x", lastUsed: yesterday }], { folder: "C:/sets/x" })).toBe(Date.parse(yesterday));
    expect(lastUsedOf("C:/sets/x/api", old, [{ kind: "repo", id: "C:/sets/x/api", label: "api", lastUsed: yesterday }])).toBe(Date.parse(yesterday));
    expect(lastUsedOf("C:/sets/x/api", undefined, [])).toBeUndefined();
  });

  it("names a whole unused set once, only when every worktree of it is unused", () => {
    const set = { folder: "C:/sets/x", branch: "feature/1-x", label: "#1 X", total: 2 };
    const row = (path: string, o: Partial<CleanupRow>): CleanupRow => ({ repo: path, source: "", path, branch: "feature/1-x", uncommitted: 0, unpushed: 0, remote: false, reasons: [], preselected: false, set, ...o });
    const a = row("C:/sets/x/a", { stale: true, unusedDays: 9, preselected: true });
    const b = row("C:/sets/x/b", { stale: true, unusedDays: 8, warning: "local work: 1 uncommitted" });
    expect(staleSets([a, b])).toEqual([{ folder: "C:/sets/x", branch: "feature/1-x", label: "#1 X", paths: ["C:/sets/x/a", "C:/sets/x/b"], unusedDays: 8, preselected: false, warning: "C:/sets/x/b: local work: 1 uncommitted" }]);
    expect(staleSets([a, { ...b, stale: false, unusedDays: 1 }])).toEqual([]);
    expect(staleSets([a])).toEqual([]);
  });

  it("aihub worktree cleanup lists unused worktrees and a whole unused set once", async () => {
    const { dir } = makeRepo();
    const old = worktree(dir, "feature/20-old", { push: true });
    const dirty = worktree(dir, "feature/21-dirty", { push: true });
    writeFileSync(join(dirty, "notes.txt"), "not committed\n");
    const fresh = worktree(dir, "feature/22-fresh", { push: true });
    // a set of two worktrees, both unused
    const setDir = join(dirname(dir), "sets", "23-set");
    mkdirSync(setDir, { recursive: true });
    const s1 = join(setDir, "work");
    sh(dir, ["worktree", "add", "-b", "feature/23-set", s1, "main"]);
    const s2 = join(setDir, "work2");
    sh(dir, ["worktree", "add", "-b", "feature/23-set-b", s2, "main"]);
    writeFileSync(join(setDir, ".aihub-set.json"), JSON.stringify({ story: 23, storyTitle: "Old set", branch: "feature/23-set", repos: [{ name: "work", source: dir, path: s1 }, { name: "work2", source: dir, path: s2, branch: "feature/23-set-b" }] }));
    for (const p of [old, dirty, s1, s2]) age(p, 8);
    age(fresh, 1);
    const { ctx, lines } = ctxFor(dir, fakeFetch([]).fn);
    expect(await main(["worktree", "cleanup", "--json", "--offline", "--no-size"], ctx)).toBe(0);
    const j = JSON.parse(lines.join(""));
    const by = (b: string) => j.worktrees.find((w: { branch: string }) => w.branch === b);
    expect(by("feature/20-old")).toMatchObject({ stale: true, preselected: true, unusedDays: 8, reasons: ["not used for 8 days"] });
    expect(by("feature/21-dirty")).toMatchObject({ stale: true, preselected: false, warning: "local work: 1 uncommitted", reasons: ["not used for 8 days"] });
    expect(by("feature/22-fresh")).toMatchObject({ preselected: false, reasons: [] });
    expect(by("feature/22-fresh").stale).toBeUndefined();
    expect(by("feature/23-set").set).toMatchObject({ label: "#23 Old set", branch: "feature/23-set" });
    expect(j.staleAfterDays).toBe(7);
    expect(j.stale).toBe(4);
    expect(j.sets).toHaveLength(1);
    expect(j.sets[0]).toMatchObject({ label: "#23 Old set", branch: "feature/23-set", unusedDays: 8, preselected: true });
    expect(j.sets[0].paths).toHaveLength(2);
    // the text names the set once, with its safe removal
    const text = ctxFor(dir, fakeFetch([]).fn);
    expect(await main(["worktree", "cleanup", "--offline", "--no-size"], text.ctx)).toBe(0);
    expect(text.lines.join("\n")).toMatch(/set #23 Old set: not used for 8 days \(2 worktree\(s\)\)[\s\S]*aihub worktree remove --folder/);
  });

  it("a personal staleAfterDays moves the threshold; opening the set in a window counts as use", async () => {
    const { dir } = makeRepo();
    const p = worktree(dir, "feature/30-x", { push: true });
    age(p, 4);
    const { ctx, lines } = ctxFor(dir, fakeFetch([]).fn);
    writeFileSync(join(ctx.env.AIHUB_CONFIG_HOME!, "settings.json"), JSON.stringify({ staleAfterDays: 3 }));
    expect(await main(["worktree", "cleanup", "--json", "--offline", "--no-size"], ctx)).toBe(0);
    expect(JSON.parse(lines.join("")).worktrees[0]).toMatchObject({ stale: true, preselected: true });
    writeFileSync(join(ctx.env.AIHUB_CONFIG_HOME!, "recent.json"), JSON.stringify({ schema: 1, items: [{ kind: "repo", id: p, label: "x", lastUsed: new Date().toISOString() }] }));
    lines.length = 0;
    expect(await main(["worktree", "cleanup", "--json", "--offline", "--no-size"], ctx)).toBe(0);
    expect(JSON.parse(lines.join("")).worktrees[0]).toMatchObject({ preselected: false, reasons: [], unusedDays: 0 });
  });
});
