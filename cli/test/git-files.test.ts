import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { answerFromFiles } from "../src/lib/gitFiles.js";
import { makeRepo, sh, write } from "./helpers.js";

/**
 * The git reads aihub answers from the `.git` files must give exactly what git gives, or nothing (then aihub asks git).
 * Every case compares with git itself in the same folder.
 */
const READS = (branch: string): string[][] => [
  ["rev-parse", "--show-toplevel"],
  ["rev-parse", "--show-toplevel", "--git-common-dir"],
  ["rev-parse", "--path-format=absolute", "--git-common-dir"],
  ["rev-parse", "--absolute-git-dir"],
  ["rev-parse", "--git-path", "info/exclude"],
  ["rev-parse", "--git-path", "index"],
  ["rev-parse", "--git-path", "hooks"],
  ["rev-parse", "--abbrev-ref", "HEAD"],
  ["branch", "--show-current"],
  ["rev-parse", "HEAD"],
  ["rev-parse", "--verify", "--quiet", "origin/main"],
  ["rev-parse", "--verify", "--quiet", "main"],
  ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`],
  ["rev-parse", "--verify", "--quiet", "origin/no-such-branch"],
  ["rev-parse", "--verify", "--quiet", "v1"],
  ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
  ["config", "--get", "remote.origin.url"],
  ["config", "--get", `branch.${branch}.merge`],
  ["config", "--get", "branch.main.no-such-key"],
  ["log", "-g", "--format=%gs", `refs/heads/${branch}`],
  ["log", "-g", "--format=%gs", "-n", "500", "HEAD"],
];

const git = (cwd: string, args: string[]) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  return { status: r.status, stdout: r.stdout.replace(/\r\n/g, "\n") };
};
/** Paths compared the way callers use them: resolved, one kind of slash, one case on Windows. */
const norm = (s: string) => (process.platform === "win32" ? s.replace(/\\/g, "/").toLowerCase() : s);

/** Every read: the files' answer equals git's (status and output), or there is none. Returns the reads that were answered. */
function compare(dir: string, branch: string): string[] {
  const answered: string[] = [];
  for (const args of READS(branch)) {
    const mine = answerFromFiles(dir, args);
    if (!mine) continue;
    answered.push(args.join(" "));
    const theirs = git(dir, args);
    const pathAnswer = args.some((a) => a.startsWith("--show") || a.includes("dir") || a === "--git-path");
    const expected = pathAnswer ? theirs.stdout.split("\n").map((l) => (l ? norm(resolve(dir, l)) : l)) : [theirs.stdout];
    const got = pathAnswer ? mine.stdout.split("\n").map((l) => (l ? norm(resolve(dir, l)) : l)) : [mine.stdout];
    expect({ args: args.join(" "), status: mine.status, out: got }).toEqual({ args: args.join(" "), status: theirs.status, out: expected });
  }
  return answered;
}

function repoWithHistory() {
  const { dir } = makeRepo();
  sh(dir, ["checkout", "-b", "feature/7-orders"]);
  write(dir, "a.txt", "a\n");
  sh(dir, ["add", "."]);
  sh(dir, ["commit", "-m", "feat: a"]);
  sh(dir, ["push", "-u", "origin", "feature/7-orders"]);
  sh(dir, ["tag", "v1"]);
  return dir;
}

describe("git answers from the .git files", () => {
  it("equal git's in a clone, after the refs are packed, and in a linked worktree", () => {
    const dir = repoWithHistory();
    // the reads every aihub command asks are answered without git (others may still go to git, for example when the global
    // git config has an include)
    const always = (branch: string) => ["rev-parse --show-toplevel", "rev-parse --abbrev-ref HEAD", "branch --show-current", "rev-parse HEAD", "rev-parse --verify --quiet origin/main", `rev-parse --verify --quiet refs/remotes/origin/${branch}`, "symbolic-ref --short refs/remotes/origin/HEAD", "config --get remote.origin.url", `config --get branch.${branch}.merge`, "log -g --format=%gs -n 500 HEAD"];
    expect(compare(dir, "feature/7-orders")).toEqual(expect.arrayContaining(always("feature/7-orders")));
    sh(dir, ["pack-refs", "--all"]); // the refs now live in packed-refs only
    expect(compare(dir, "feature/7-orders")).toEqual(expect.arrayContaining(always("feature/7-orders")));
    const wt = join(dir, "..", "wt2");
    sh(dir, ["worktree", "add", "-b", "feature/8-second", wt, "origin/main"]);
    sh(wt, ["push", "-u", "origin", "feature/8-second"]);
    expect(compare(wt, "feature/8-second")).toEqual(expect.arrayContaining(always("feature/8-second")));
    write(wt, "sub/x.txt", "x\n");
    expect(compare(join(wt, "sub"), "feature/8-second")).toEqual(expect.arrayContaining(always("feature/8-second"))); // from a subfolder
  });

  it("a detached HEAD and a branch that is also a tag name: the same as git, or git is asked", () => {
    const dir = repoWithHistory();
    sh(dir, ["checkout", "--detach"]);
    expect(answerFromFiles(dir, ["rev-parse", "--abbrev-ref", "HEAD"])?.stdout).toBe("HEAD\n");
    expect(answerFromFiles(dir, ["branch", "--show-current"])?.stdout).toBe("");
    compare(dir, "feature/7-orders");
    sh(dir, ["checkout", "-b", "v1"]); // branch v1 next to tag v1: git prints heads/v1
    compare(dir, "v1");
    expect(answerFromFiles(dir, ["rev-parse", "--abbrev-ref", "HEAD"])).toBeUndefined();
  });

  it("asks git for what it does not follow: includes, worktree config, a revision expression, an object id", () => {
    const dir = repoWithHistory();
    expect(answerFromFiles(dir, ["rev-parse", "--verify", "--quiet", "HEAD~1"])).toBeUndefined();
    expect(answerFromFiles(dir, ["rev-parse", "--verify", "--quiet", "origin/main@{u}"])).toBeUndefined();
    expect(answerFromFiles(dir, ["rev-parse", "--verify", "--quiet", "abc1234"])).toBeUndefined();
    expect(answerFromFiles(dir, ["rev-parse", "--short", "HEAD"])).toBeUndefined();
    sh(dir, ["config", "core.hooksPath", ".githooks"]); // a hooks folder of the team: git says where it is
    expect(answerFromFiles(dir, ["rev-parse", "--git-path", "hooks"])).toBeUndefined();
    sh(dir, ["config", "--unset", "core.hooksPath"]);
    // set nowhere (also not in this machine's global config): answered from the files, the same as git (compare above)
    if (git(dir, ["config", "--get", "core.hooksPath"]).status === 1) expect(answerFromFiles(dir, ["rev-parse", "--git-path", "hooks"])).toBeDefined();
    sh(dir, ["config", "--add", "include.path", "../other.gitconfig"]);
    expect(answerFromFiles(dir, ["config", "--get", "remote.origin.url"])).toBeUndefined();
    expect(answerFromFiles(dir, ["rev-parse", "HEAD"])).toBeUndefined();
    sh(dir, ["config", "--unset", "include.path"]);
    sh(dir, ["config", "extensions.worktreeConfig", "true"]);
    expect(answerFromFiles(dir, ["rev-parse", "--abbrev-ref", "HEAD"])).toBeUndefined();
    sh(dir, ["config", "--unset", "extensions.worktreeConfig"]);
    appendFileSync(join(dir, ".git", "config"), '[remote "quoted"]\n\turl = "C:/a b/repo"\n');
    expect(answerFromFiles(dir, ["config", "--get", "remote.quoted.url"])).toBeUndefined();
    expect(answerFromFiles(dir, ["config", "--get", "remote.origin.url"])?.status).toBe(0); // the other keys still read
    expect(answerFromFiles(dir, ["rev-parse", "HEAD"], { ...process.env, GIT_DIR: join(dir, ".git") })).toBeUndefined();
  });
});
