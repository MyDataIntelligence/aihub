import { existsSync, lstatSync, mkdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { commands, main } from "../src/router.js";
import { cloneAuthEnv } from "../src/lib/cloneMany.js";
import { storySetFolder } from "../src/lib/e2e/state.js";
import { isInside } from "../src/lib/gitx.js";
import { installEntries } from "../src/lib/install.js";
import { otherChatsOnBranch, STALE_STATUS_MS } from "../src/lib/otherChats.js";
import { readSetFile } from "../src/lib/setFile.js";
import { ctxFor, fakeFetch, sh, tmp } from "./helpers.js";
import { makeNamedRepo, newParent } from "./parity-helpers.js";

function world(names = ["repo-a", "repo-b"]) {
  const parent = newParent();
  const repos = names.map((n) => makeNamedRepo(parent, n));
  for (const r of repos) {
    sh(r.dir, ["config", "user.name", "Test"]);
    sh(r.dir, ["config", "user.email", "test@example.invalid"]);
  }
  return { parent, dirs: repos.map((r) => r.dir) };
}
const run = async (cwd: string, argv: string[]) => {
  const { ctx, lines, errs } = ctxFor(cwd, fakeFetch([]).fn);
  const code = await main(argv, ctx, commands);
  return { code, out: lines.join("\n"), err: errs.join("\n") };
};
const open = (repos: string, branch: string, story: string) => ["worktree", "open", "--repos", repos, "--branch", branch, "--story", story, "--window", "none", "--json"];

describe("worktree sets: a leftover folder and a refused removal", { timeout: 120_000 }, () => {
  it("worktree list names a folder that is no git work tree instead of failing for every set", async () => {
    const w = world();
    const o = JSON.parse((await run(w.dirs[0], open("repo-a,repo-b", "feature/21-x", "21"))).out);
    // what a half-failed `git worktree remove` leaves on Windows: the folder, without its .git file
    const r0 = o.repos[0].path as string;
    sh(w.dirs[0], ["worktree", "remove", "--force", r0]);
    mkdirSync(r0, { recursive: true });
    writeFileSync(join(r0, "left.txt"), "x");
    const r = await run(o.repos[1].path, ["worktree", "list", "--json"]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    const sets = JSON.parse(r.out) as { status: { name: string; status: string }[] }[];
    const st = sets.flatMap((s) => s.status);
    expect(st.find((x) => x.name === "repo-a")?.status).toBe("not a git work tree");
    expect(st.find((x) => x.name === "repo-b")?.status).toBe("clean");
  });

  it("a worktree git refuses to remove (locked) gets its folder links back", async () => {
    const w = world(["repo-a"]);
    const o = JSON.parse((await run(w.dirs[0], open("repo-a", "feature/22-x", "22"))).out);
    const wt = o.repos[0].path as string;
    const target = tmp("aihub-linked-");
    writeFileSync(join(target, "pkg.txt"), "x");
    symlinkSync(target, join(wt, "node_modules"), process.platform === "win32" ? "junction" : "dir");
    sh(w.dirs[0], ["worktree", "lock", wt]);
    const r = await run(w.dirs[0], ["worktree", "remove", "--folder", o.folder, "--branch", "feature/22-x", "--json"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).kept).toEqual(["repo-a"]);
    expect(lstatSync(join(wt, "node_modules")).isSymbolicLink() || existsSync(join(wt, "node_modules", "pkg.txt"))).toBe(true);
    expect(existsSync(join(target, "pkg.txt"))).toBe(true);
  });

  it("removing one set keeps a set another command wrote to the same file meanwhile", async () => {
    const w = world(["repo-a"]);
    const a = JSON.parse((await run(w.dirs[0], open("repo-a", "feature/23-a", "23"))).out);
    await run(w.dirs[0], open("repo-a", "feature/23-b", "23"));
    const r = await run(w.dirs[0], ["worktree", "remove", "--folder", a.folder, "--branch", "feature/23-a", "--json"]);
    expect(r.code).toBe(0);
    const left = readSetFile(a.folder);
    expect(left?.top.branch).toBe("feature/23-b");
    expect(left?.top.others ?? []).toEqual([]);
  });
});

describe("path containment", () => {
  it("api-gateway is not inside api; a sub folder is; case and slashes do not matter", () => {
    const root = tmp("aihub-inside-");
    expect(isInside(join(root, "api-gateway", "src"), join(root, "api"))).toBe(false);
    expect(isInside(join(root, "api", "src"), join(root, "api"))).toBe(true);
    expect(isInside(join(root, "api"), join(root, "api"))).toBe(true);
    expect(isInside(`${join(root, "api", "x")}/`, `${join(root, "api")}/`)).toBe(true);
  });
});

describe("clone sign-in", () => {
  it("goes in the environment, scoped to the host of the clone URL, never as a command-line argument", () => {
    const e = cloneAuthEnv("https://dev.azure.com/org/proj/_git/repo", "Basic OnNlY3JldA==", {});
    expect(e).toEqual({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.https://dev.azure.com/.extraHeader", GIT_CONFIG_VALUE_0: "Authorization: Basic OnNlY3JldA==" });
    expect(cloneAuthEnv("https://dev.azure.com/org/proj/_git/repo", "Basic x", { GIT_CONFIG_COUNT: "2" })?.GIT_CONFIG_KEY_2).toBe("http.https://dev.azure.com/.extraHeader");
    expect(cloneAuthEnv("git@ssh.dev.azure.com:v3/org/proj/repo", "Basic x", {})).toBeUndefined();
    expect(cloneAuthEnv("https://dev.azure.com/org/proj/_git/repo", undefined, {})).toBeUndefined();
  });
});

describe("skills install", () => {
  it("removes only the folders it emptied, never an empty folder of the user's own", () => {
    const dir = tmp("aihub-install-");
    installEntries(dir, [{ rel: "old-skill/SKILL.md", content: "old\n" }, { rel: "kept/SKILL.md", content: "k\n" }], "1.0.0");
    mkdirSync(join(dir, "my-own-draft-skill"));
    mkdirSync(join(dir, "my-notes", "drafts"), { recursive: true });
    installEntries(dir, [{ rel: "kept/SKILL.md", content: "k\n" }], "1.0.1");
    expect(existsSync(join(dir, "old-skill"))).toBe(false);
    expect(existsSync(join(dir, "my-own-draft-skill"))).toBe(true);
    expect(existsSync(join(dir, "my-notes", "drafts"))).toBe(true);
    expect(readFileSync(join(dir, "kept", "SKILL.md"), "utf8")).toBe("k\n");
  });
});

describe("chat status files", () => {
  it("an old status file is not read, and one older than a month is removed", () => {
    const cfg = tmp("aihub-chats-cfg-");
    const dir = join(cfg, "sessions");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "old.agent.json");
    writeFileSync(file, JSON.stringify({ directory: cfg, state: "working", updatedAt: new Date().toISOString() }));
    const old = (Date.now() - STALE_STATUS_MS - 60_000) / 1000;
    utimesSync(file, old, old);
    const repo = world(["repo-a"]).dirs[0];
    expect(otherChatsOnBranch({ AIHUB_CONFIG_HOME: cfg }, repo, Date.now())).toEqual([]);
    expect(existsSync(file)).toBe(false);
  });
});

describe("the story's set folder", () => {
  it("a story without a set walks the PC again only when the cached scan is older than 30 seconds", () => {
    const cfg = tmp("aihub-storyset-cfg-");
    const cwd = tmp("aihub-storyset-cwd-");
    const env = { AIHUB_CONFIG_HOME: cfg, AIHUB_COMMON_ROOTS: "" };
    const ctx = { cwd, env, now: () => 1_000_000 } as unknown as Parameters<typeof storySetFolder>[0];
    expect(storySetFolder(ctx, 777)).toBeUndefined();
    const cache = join(cfg, "scan-cache.json");
    const first = existsSync(cache) ? statSync(cache).mtimeMs : 0;
    // within 30 seconds: no new walk (the cache file is not written again)
    const ctx2 = { ...ctx, now: () => 1_010_000 } as typeof ctx;
    expect(storySetFolder(ctx2, 777)).toBeUndefined();
    expect(existsSync(cache) ? statSync(cache).mtimeMs : 0).toBe(first);
  });
});
