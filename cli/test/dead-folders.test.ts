import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { insideGitDir, isWorkFolder, scanMachine } from "../src/lib/machineScan.js";
import { isScratchPlace, knownPlaces } from "../src/lib/machineFolders.js";
import { rememberUse } from "../src/lib/recentUse.js";
import { tmp } from "./helpers.js";

/** A set or worktree folder only counts when it is a working folder; build/test worlds and .git folders are not "on this PC". */
describe("dead and scratch folders", () => {
  it("a working folder has a .git and is not inside a .git folder", () => {
    const repo = tmp("aihub-work-");
    expect(isWorkFolder(repo)).toBe(false);
    mkdirSync(join(repo, ".git"));
    expect(isWorkFolder(repo)).toBe(true);
    const admin = join(repo, ".git", "worktrees", "8-story");
    mkdirSync(admin, { recursive: true });
    writeFileSync(join(admin, ".git"), "gitdir: x");
    expect(insideGitDir(admin)).toBe(true);
    expect(isWorkFolder(admin)).toBe(false);
    expect(isWorkFolder(join(repo, "gone"))).toBe(false);
  });

  it("a set whose repository folders are gone or are git admin folders does not count", () => {
    const root = tmp("aihub-sets-");
    const set = join(root, "8-story");
    mkdirSync(set, { recursive: true });
    const admin = join(root, "clone", ".git", "worktrees", "8-story");
    mkdirSync(admin, { recursive: true });
    writeFileSync(join(admin, ".git"), "gitdir: x");
    writeFileSync(join(set, ".aihub-set.json"), JSON.stringify({ story: 8, branch: "feature/8-x", repos: [{ name: "a", source: "x", path: join(set, "gone") }, { name: "b", source: "x", path: admin }] }));
    const scan = scanMachine({ AIHUB_CONFIG_HOME: tmp("aihub-cfg-") }, [root], { refresh: true });
    expect(scan.sets.find((x) => x.story === 8)!.repos.map((r) => r.exists)).toEqual([false, false]);
    mkdirSync(join(set, "gone", ".git"), { recursive: true });
    const again = scanMachine({ AIHUB_CONFIG_HOME: tmp("aihub-cfg-") }, [root], { refresh: true });
    expect(again.sets.find((x) => x.story === 8)!.repos.map((r) => r.exists)).toEqual([true, false]);
  });

  it("build worlds, the temp folder and .git folders are skipped as known places; the folder in use is kept", () => {
    const env: NodeJS.ProcessEnv = { LOCALAPPDATA: "C:\\Users\\x\\AppData\\Local", AIHUB_CONFIG_HOME: tmp("aihub-cfg-") };
    expect(isScratchPlace("C:\\Users\\x\\AppData\\Local\\AIContextHub\\build\\persona3-world\\git\\worktrees\\8-a", env)).toBe(true);
    expect(isScratchPlace(join(tmpdir(), "anything"), env)).toBe(true);
    expect(isScratchPlace("C:\\work\\repo\\.git\\worktrees\\8-a", env)).toBe(true);
    expect(isScratchPlace("C:\\work\\repo", env)).toBe(false);
    rememberUse(env, { kind: "repo", id: join(tmpdir(), "old-test-world", "repo"), label: "x" }, 1);
    rememberUse(env, { kind: "repo", id: "C:\\work\\repo-a", label: "a" }, 2);
    const inUse = join(tmpdir(), "in-use-test");
    const k = knownPlaces(env, inUse);
    expect(k).toContain("C:\\work\\repo-a");
    expect(k.some((p) => p.includes("old-test-world"))).toBe(false);
  });
});
