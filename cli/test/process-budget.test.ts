import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "../src/router.js";
import { observeSpawns } from "../src/lib/proc.js";
import { beginGitMemo } from "../src/lib/gitMemo.js";
import { currentBranch, git, repoRoot } from "../src/lib/git.js";
import { ctxFor, fakeFetch, makeRepo, sh, tmp, write } from "./helpers.js";

/**
 * The process budget per command: starting git costs about three processes on the target laptop, so each command has a
 * ceiling for the git processes it starts. A later change that asks git more must raise the number here, visibly.
 */
const STABLE_READS = /^(rev-parse (--show-toplevel|--git-common-dir|--git-path .*)|config --get remote\.\S+\.url)$/;

async function counted(cwd: string, argv: string[], ctxOf: (dir: string) => ReturnType<typeof ctxFor>) {
  const c = ctxOf(cwd);
  const gits: string[] = [];
  const others: string[] = [];
  observeSpawns((cmd, args) => (/(^|[\\/])git(\.exe)?$/i.test(cmd) ? gits.push(args.join(" ")) : others.push(cmd)));
  try {
    const code = await main(argv, c.ctx);
    return { code, gits, others, out: c.lines.join("\n"), err: c.errs.join("\n") };
  } finally {
    observeSpawns(undefined);
  }
}

const duplicates = (calls: string[]) => calls.filter((a, i) => STABLE_READS.test(a) && calls.indexOf(a) !== i);
const journalLines = (dir: string) => {
  const f = join(dir, ".git", "aihub", "journal.md");
  return existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).length : 0;
};

function storyRepo() {
  const { dir } = makeRepo();
  write(dir, ".agents/skills/_shared/references/team.yaml", 'repositories:\n  - name: test-repo\n    defaultTarget: main\ntests:\n  command: "node ok.js {tests}"\nbranches:\n  protected: [main]\ncommits:\n  format: "{type}({scope}): {subject} (AB#{storyId})"\n  types: [feat, fix, docs]\n');
  write(dir, "ok.js", "process.exit(0);\n");
  write(dir, "tests/unit/test_orders.py", "def test_o(): assert True\n");
  sh(dir, ["add", "."]);
  sh(dir, ["commit", "-m", "chore: team"]);
  sh(dir, ["push", "origin", "main"]);
  sh(dir, ["checkout", "-b", "feature/77-export"]);
  sh(dir, ["config", "user.name", "Test"]);
  sh(dir, ["config", "user.email", "test@example.invalid"]);
  return dir;
}

afterEach(() => observeSpawns(undefined));

describe("process budget per command (git processes started)", () => {
  it("jobs and session status: the board and the journal need no git", async () => {
    const dir = storyRepo();
    const cfg = tmp("aihub-cfg-");
    const ctxOf = (d: string) => {
      const c = ctxFor(d, fakeFetch([]).fn);
      c.ctx.env = { ...c.ctx.env, AIHUB_CONFIG_HOME: cfg };
      return c;
    };
    const before = journalLines(dir);
    const add = await counted(dir, ["jobs", "add", "--board", "b1", "--task", "repo a: module", "--agent", "aihub-repo", "--folder", dir], ctxOf);
    expect(add.code).toBe(0);
    expect(add.gits.length).toBeLessThanOrEqual(1);
    expect(journalLines(dir)).toBe(before + 1); // a change to the board is journaled, without git
    for (const sub of ["start", "update"]) {
      const r = await counted(dir, ["jobs", sub, "--board", "b1", "--job", "T1", ...(sub === "update" ? ["--note", "half way"] : [])], ctxOf);
      expect(r.code, r.err).toBe(0);
      expect(r.gits.length, `jobs ${sub}: ${r.gits.join(" | ")}`).toBeLessThanOrEqual(1);
    }
    const journaled = journalLines(dir);
    for (const argv of [["jobs", "list", "--board", "b1"], ["jobs", "card", "--board", "b1"], ["session", "status", "--folder", dir]]) {
      const r = await counted(dir, argv, ctxOf);
      expect(r.gits, argv.join(" ")).toEqual([]);
    }
    expect(journalLines(dir)).toBe(journaled); // reads write no journal line
  });

  it("commit: at most 11 git processes, no fixed answer asked twice", async () => {
    const dir = storyRepo();
    write(dir, "src/orders/export.py", "def export(): return 1\n");
    const r = await counted(dir, ["commit", "--type", "feat", "--subject", "export orders"], (d) => ctxFor(d, fakeFetch([]).fn));
    expect(r.code, r.err).toBe(0);
    expect(duplicates(r.gits)).toEqual([]);
    expect(r.gits.length, r.gits.join("\n")).toBeLessThanOrEqual(11);
  });

  it("test changed --run: at most 16 git processes, no fixed answer asked twice", async () => {
    const dir = storyRepo();
    write(dir, "src/orders/export.py", "def export(): return 1\n");
    write(dir, "tests/unit/test_export.py", "def test_e(): assert True\n");
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-m", "feat: export"]);
    const r = await counted(dir, ["test", "changed", "--run"], (d) => ctxFor(d, fakeFetch([]).fn));
    expect(r.code, r.err).toBe(0);
    expect(duplicates(r.gits)).toEqual([]);
    expect(r.gits.length, r.gits.join("\n")).toBeLessThanOrEqual(16);
  });

  it("bar --json: at most 4 git processes and no journal line", async () => {
    const dir = storyRepo();
    const before = journalLines(dir);
    const r = await counted(dir, ["bar", "--json"], (d) => {
      const c = ctxFor(d, fakeFetch([]).fn);
      c.ctx.tokenCache = join(tmp("auth-"), "token.json");
      return c;
    });
    expect(r.code, r.err).toBe(0);
    expect(duplicates(r.gits)).toEqual([]);
    expect(r.gits.length, r.gits.join("\n")).toBeLessThanOrEqual(4);
    expect(journalLines(dir)).toBe(before);
  });
});

describe("the git memo of one command", () => {
  it("asks the branch again after a checkout or a commit in the same command; the top folder once", () => {
    const dir = storyRepo();
    const calls: string[] = [];
    observeSpawns((_c, a) => calls.push(a.join(" ")));
    const end = beginGitMemo();
    try {
      expect(currentBranch(dir)).toBe("feature/77-export");
      expect(currentBranch(dir)).toBe("feature/77-export");
      repoRoot(dir);
      repoRoot(dir);
      git(dir, ["checkout", "-b", "feature/78-next"]);
      expect(currentBranch(dir)).toBe("feature/78-next");
      const head = git(dir, ["rev-parse", "HEAD"]);
      write(dir, "x.txt", "x\n");
      git(dir, ["add", "x.txt"]);
      git(dir, ["-c", "commit.gpgsign=false", "commit", "-m", "x"]);
      expect(git(dir, ["rev-parse", "HEAD"])).not.toBe(head);
      repoRoot(dir);
    } finally {
      end();
    }
    expect(calls.filter((a) => a === "rev-parse --abbrev-ref HEAD")).toHaveLength(2);
    expect(calls.filter((a) => a === "rev-parse --show-toplevel")).toHaveLength(1);
    expect(calls.filter((a) => a === "rev-parse HEAD")).toHaveLength(2);
  });

  it("is off outside a command: a library call always asks git", () => {
    const dir = storyRepo();
    const calls: string[] = [];
    observeSpawns((_c, a) => calls.push(a.join(" ")));
    currentBranch(dir);
    sh(dir, ["checkout", "-b", "feature/79-other"]);
    expect(currentBranch(dir)).toBe("feature/79-other");
    expect(calls).toHaveLength(2);
  });
});
