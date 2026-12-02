import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { folderKey } from "../src/lib/newChat.js";
import { otherChatsLine, otherChatsOnBranch } from "../src/lib/otherChats.js";
import { tmp } from "./helpers.js";

const NOW = Date.parse("2026-12-01T15:00:00Z");
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();

/** A clone as git leaves it on disk (only the files aihub reads: HEAD and the origin url). */
function clone(dir: string, branch: string, url = "https://dev.azure.com/ferron-test/test-project/_git/test-project") {
  mkdirSync(join(dir, ".git"), { recursive: true });
  writeFileSync(join(dir, ".git", "HEAD"), `ref: refs/heads/${branch}\n`);
  writeFileSync(join(dir, ".git", "config"), `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`);
  return dir;
}

/** The agent status file the opencode plugin writes for a folder. */
function chat(home: string, directory: string, o: Record<string, unknown>) {
  mkdirSync(join(home, "sessions"), { recursive: true });
  writeFileSync(join(home, "sessions", `${folderKey(directory)}.agent.json`), JSON.stringify({ schema: 1, directory, ...o }));
}

describe("another chat on the same branch (analysis 1-12: three chats on one PR branch in three copies)", () => {
  it("names an active chat in another copy of the repository on the same branch, not one on another branch, another repository or long gone", () => {
    const base = tmp("aihub-chats-");
    const home = join(base, "cfg");
    const env = { AIHUB_CONFIG_HOME: home } as NodeJS.ProcessEnv;
    const mine = clone(join(base, "a", "test-project"), "feature/4711-links");
    const copy = clone(join(base, "b", "test-project"), "feature/4711-links");
    const tempCopy = clone(join(base, "tmp", "test-project"), "feature/4711-links", "https://dev.azure.com/ferron-test/test-project/_git/test-project.git");
    const other = clone(join(base, "c", "test-project"), "feature/4800-other");
    const otherRepo = clone(join(base, "d", "test-consumer"), "feature/4711-links", "https://dev.azure.com/ferron-test/test-project/_git/test-consumer");
    const old = clone(join(base, "e", "test-project"), "feature/4711-links");
    chat(home, copy, { session: "ses_b", state: "working", updatedAt: ago(3) });
    chat(home, tempCopy, { session: "ses_t", state: "done", updatedAt: ago(20) });
    chat(home, other, { session: "ses_c", state: "working", updatedAt: ago(1) });
    chat(home, otherRepo, { session: "ses_d", state: "working", updatedAt: ago(1) });
    chat(home, old, { session: "ses_e", state: "done", updatedAt: ago(180) });
    chat(home, mine, { session: "ses_a", state: "working", updatedAt: ago(0) });
    // from a subfolder of my copy: the repository is found above it; my own folder is not another chat
    mkdirSync(join(mine, "src"), { recursive: true });
    const found = otherChatsOnBranch(env, join(mine, "src"), NOW);
    expect(found.map((c) => [c.directory, c.state, c.minutes])).toEqual([
      [copy, "working", 3],
      [tempCopy, "done", 20],
    ]);
    const line = otherChatsLine(env, mine, NOW);
    expect(line).toContain("note: another chat works on feature/4711-links too: ");
    expect(line).toContain(`${copy} (working, 3 min ago)`);
    expect(line).toContain("Fetch and look at its commits before you commit or push");
  });

  it("another chat in this same folder counts only when opencode says which chat this is (OPENCODE_SESSION_ID)", () => {
    const base = tmp("aihub-chats-");
    const home = join(base, "cfg");
    const mine = clone(join(base, "a", "test-project"), "feature/4711-links");
    chat(home, mine, { session: "ses_other", state: "waiting", updatedAt: ago(2) });
    expect(otherChatsOnBranch({ AIHUB_CONFIG_HOME: home } as NodeJS.ProcessEnv, mine, NOW)).toEqual([]);
    expect(otherChatsOnBranch({ AIHUB_CONFIG_HOME: home, OPENCODE_SESSION_ID: "ses_other" } as NodeJS.ProcessEnv, mine, NOW)).toEqual([]);
    const env = { AIHUB_CONFIG_HOME: home, OPENCODE_SESSION_ID: "ses_me" } as NodeJS.ProcessEnv;
    expect(otherChatsOnBranch(env, mine, NOW)).toEqual([{ directory: mine, session: "ses_other", state: "waiting", minutes: 2 }]);
    expect(otherChatsLine(env, mine, NOW)).toContain("this folder (waiting, 2 min ago)");
  });

  it("a subagent does not see its own orchestrator (or its other subagents) as another chat", () => {
    const base = tmp("aihub-chats-");
    const home = join(base, "cfg");
    const orchestrator = clone(join(base, "set", "test-project"), "feature/4711-links");
    const worktree = clone(join(base, "wt", "test-project"), "feature/4711-links");
    chat(home, orchestrator, { session: "ses_boss", state: "working", updatedAt: ago(1), children: [{ session: "ses_kid1", state: "running" }, { session: "ses_kid2", state: "running" }] });
    const kid = { AIHUB_CONFIG_HOME: home, OPENCODE_SESSION_ID: "ses_kid1", AIHUB_JOB: "T1" } as NodeJS.ProcessEnv;
    expect(otherChatsLine(kid, worktree, NOW)).toBe("");
    // a chat that is not its orchestrator is still named
    expect(otherChatsLine({ AIHUB_CONFIG_HOME: home, OPENCODE_SESSION_ID: "ses_someone" } as NodeJS.ProcessEnv, worktree, NOW)).toContain(`${orchestrator} (working, 1 min ago)`);
  });

  it("nothing outside a repository, on a detached HEAD, or without status files", () => {
    const base = tmp("aihub-chats-");
    const env = { AIHUB_CONFIG_HOME: join(base, "cfg") } as NodeJS.ProcessEnv;
    expect(otherChatsOnBranch(env, base, NOW)).toEqual([]);
    const repo = clone(join(base, "r"), "main");
    expect(otherChatsLine(env, repo, NOW)).toBe("");
    writeFileSync(join(repo, ".git", "HEAD"), "0123456789abcdef0123456789abcdef01234567\n");
    chat(join(base, "cfg"), clone(join(base, "s"), "main"), { session: "ses_s", state: "working", updatedAt: ago(1) });
    expect(otherChatsOnBranch(env, repo, NOW)).toEqual([]);
  });
});
