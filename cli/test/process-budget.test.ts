import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/router.js";
import { observeSpawns } from "../src/lib/proc.js";
import { beginGitMemo } from "../src/lib/gitMemo.js";
import { currentBranch, git, repoRoot } from "../src/lib/git.js";
import { ctxFor, fakeFetch, makeRepo, sh, tmp, write, type Route } from "./helpers.js";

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

  it("commit: at most 3 git processes (add, one diff, commit; the hooks folder from the .git files), no fixed answer asked twice", async () => {
    const dir = storyRepo();
    write(dir, "src/orders/export.py", "def export(): return 1\n");
    const r = await counted(dir, ["commit", "--type", "feat", "--subject", "export orders"], (d) => ctxFor(d, fakeFetch([]).fn));
    expect(r.code, r.err).toBe(0);
    expect(duplicates(r.gits)).toEqual([]);
    expect(r.gits.filter((a) => a.startsWith("rev-parse"))).toEqual([]); // the hooks folder: core.hooksPath is set nowhere
    expect(r.gits.length, r.gits.join("\n")).toBeLessThanOrEqual(3);
  });

  it("test changed --run: at most 7 git processes, no fixed answer asked twice", async () => {
    const dir = storyRepo();
    write(dir, "src/orders/export.py", "def export(): return 1\n");
    write(dir, "tests/unit/test_export.py", "def test_e(): assert True\n");
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-m", "feat: export"]);
    const r = await counted(dir, ["test", "changed", "--run"], (d) => ctxFor(d, fakeFetch([]).fn));
    expect(r.code, r.err).toBe(0);
    expect(duplicates(r.gits)).toEqual([]);
    expect(r.gits.length, r.gits.join("\n")).toBeLessThanOrEqual(7);
    // `node ok.js <tests>` needs no shell: node itself is the one process (no cmd.exe or sh in between)
    expect(r.others, r.others.join("\n")).toHaveLength(1);
    expect(r.others[0]).toMatch(/[\\/]node(\.exe)?$/i);
    const { withoutShell } = await import("../src/lib/proc.js");
    expect(withoutShell("node ok.js | more", dir)).toBeUndefined(); // a pipe, quotes or a variable keep the shell
    expect(withoutShell('node "a b.js"', dir)).toBeUndefined();
  });

  it("bar --json: at most 2 git processes and no journal line", async () => {
    const dir = storyRepo();
    const before = journalLines(dir);
    const r = await counted(dir, ["bar", "--json"], (d) => {
      const c = ctxFor(d, fakeFetch([]).fn);
      c.ctx.tokenCache = join(tmp("auth-"), "token.json");
      return c;
    });
    expect(r.code, r.err).toBe(0);
    expect(duplicates(r.gits)).toEqual([]);
    expect(r.gits.length, r.gits.join("\n")).toBeLessThanOrEqual(2);
    expect(journalLines(dir)).toBe(before);
  });
});

describe("the git memo of one command", () => {
  // the memo itself, for what the .git files cannot answer: those reads go to git here
  beforeEach(() => void (process.env.AIHUB_GIT_FROM_FILES = "0"));
  afterEach(() => void delete process.env.AIHUB_GIT_FROM_FILES);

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

describe("process budget: commands that asked the same thing twice (A4)", () => {
  it("guidelines check: one diff for names, status and lines; at most 5 git processes", async () => {
    const dir = storyRepo();
    write(dir, "src/orders/export.py", "def export():\n    return 1\n");
    write(dir, "tests/unit/test_orders.py", "x = 1\n"); // the test is gone: the switched-off note still comes from the same diff
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-m", "feat: export"]);
    const r = await counted(dir, ["guidelines", "check"], (d) => ctxFor(d, fakeFetch([]).fn));
    expect(r.out).toContain("2 changed file(s) against main");
    expect(r.out).toMatch(/note: 1 test change\(s\) that switch tests off: tests\/unit\/test_orders\.py: test removed: test_o/);
    expect(r.gits.filter((a) => a.startsWith("diff ")).length, r.gits.join("\n")).toBeLessThanOrEqual(2);
    expect(r.gits.length, r.gits.join("\n")).toBeLessThanOrEqual(5);
  });

  it("pr create --dry-run: one merge-base and one read of the work item; at most 4 git processes", async () => {
    const dir = storyRepo();
    write(dir, "src/orders/export.py", "def export(): return 1\n");
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-m", "feat: export"]);
    const f = fakeFetch([
      { match: /_apis\/wit\/workitems\/77\?/, respond: () => ({ body: { fields: { "System.Title": "Export orders", "System.WorkItemType": "User Story" }, relations: [] } }) },
      { match: /pullrequests\?/, respond: () => ({ body: { value: [] } }) },
    ]);
    const r = await counted(dir, ["pr", "create", "--summary-text", "Exports the orders.", "--dry-run"], () => ctxFor(dir, f.fn));
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("77 Export orders");
    expect(f.calls.filter((c) => /wit\/workitems\/77/.test(c.url))).toHaveLength(1);
    expect(r.gits.filter((a) => a.startsWith("merge-base "))).toHaveLength(1);
    expect(r.gits.length, r.gits.join("\n")).toBeLessThanOrEqual(4);
  });

  it("status reads the pull requests of the branch once and finds a completed one in that answer", async () => {
    const dir = storyRepo();
    const f = fakeFetch([
      { match: /_apis\/wit\/workitems\/77/, respond: () => ({ body: { id: 77, fields: { "System.Title": "Export orders", "System.State": "Active" } } }) },
      { match: /pullrequests\?/, respond: () => ({ body: { value: [{ pullRequestId: 5, title: "Export", status: "completed" }] } }) },
    ]);
    const r = await counted(dir, ["status", "--json"], () => ctxFor(dir, f.fn));
    expect(r.code, r.err).toBe(0);
    expect(JSON.parse(r.out).pr).toMatchObject({ id: 5, status: "completed" });
    expect(f.calls.filter((c) => /\/pullrequests\?/.test(c.url))).toHaveLength(1);
    // the folders, the branch and the remote come from the .git files: one git status, plus the count of unpushed commits
    // while the branch has no upstream yet
    expect(r.gits.length, r.gits.join("\n")).toBeLessThanOrEqual(2);
    sh(dir, ["push", "-u", "origin", "feature/77-export"]);
    const pushed = await counted(dir, ["status", "--json"], () => ctxFor(dir, f.fn));
    expect(pushed.gits, pushed.gits.join("\n")).toHaveLength(1);
    expect(pushed.gits[0]).toMatch(/^status --porcelain=v2 --branch/);
  });

  it("wait --max 5s never sleeps longer than --max (it waited the whole 30 s interval)", async () => {
    const dir = storyRepo();
    const c = ctxFor(dir, fakeFetch([{ match: /./, respond: () => ({ body: { value: [] } }) }]).fn);
    const slept: number[] = [];
    let t = 0;
    c.ctx.now = () => t;
    c.ctx.sleep = async (ms: number) => void slept.push(ms, (t += ms));
    expect(await main(["wait", "--branch", "feature/77-export", "--max", "5s"], c.ctx)).toBe(6);
    expect(slept.length).toBeGreaterThan(0);
    expect(Math.max(...slept)).toBeLessThanOrEqual(5000);
    expect(t).toBeLessThanOrEqual(7000);
  });

  it("doctor: at most 4 git processes; the template through one file list", async () => {
    const dir = storyRepo();
    const h = tmp("aihub-home-");
    const r = await counted(dir, ["doctor", "--json"], () => {
      const c = ctxFor(dir, fakeFetch([]).fn);
      c.ctx.env = { HOME: h, USERPROFILE: h, AIHUB_HOME: join(h, ".aihub"), AIHUB_OPENCODE_VERSION: "", AIHUB_ADO_PAT: "synthetic-pat" };
      return c;
    });
    expect(r.gits.filter((a) => a.startsWith("show "))).toEqual([]);
    expect(r.gits.length, r.gits.join("\n")).toBeLessThanOrEqual(4);
  });
});

describe("opencode is asked its version once per installed version", () => {
  it("a second aihub process reads the remembered answer; a new opencode is asked again", async () => {
    const { vi } = await import("vitest");
    const { chmodSync, writeFileSync, utimesSync } = await import("node:fs");
    const bin = tmp("aihub-oc-bin-");
    const unix = join(bin, "opencode");
    writeFileSync(unix, "#!/bin/sh\necho 1.2.3\n");
    chmodSync(unix, 0o755);
    writeFileSync(join(bin, "opencode.cmd"), "@echo 1.2.3\r\n");
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}${process.platform === "win32" ? ";" : ":"}${oldPath}`;
    const env = { ...process.env, AIHUB_HOME: tmp("aihub-home-") };
    delete env.AIHUB_OPENCODE_VERSION;
    const ask = async () => {
      vi.resetModules(); // a new aihub process: nothing in memory
      const proc = await import("../src/lib/proc.js");
      const clients = await import("../src/lib/clients.js");
      const started: string[] = [];
      proc.observeSpawns((c) => started.push(c));
      try {
        return { version: clients.opencodeVersion(env), started: started.filter((c) => c === "opencode").length };
      } finally {
        proc.observeSpawns(undefined);
      }
    };
    try {
      expect(await ask()).toEqual({ version: "1.2.3", started: 1 });
      expect(await ask()).toEqual({ version: "1.2.3", started: 0 });
      const later = new Date(Date.now() + 60_000);
      for (const f of [unix, join(bin, "opencode.cmd")]) utimesSync(f, later, later); // opencode was updated
      expect((await ask()).started).toBe(1);
    } finally {
      process.env.PATH = oldPath;
    }
  });
});

describe("network git (A2)", () => {
  it("commit --push and a push before a pull request ask origin nothing first (no ls-remote); the upstream is origin/<branch>", async () => {
    const dir = storyRepo();
    write(dir, "src/orders/export.py", "def export(): return 1\n");
    const r = await counted(dir, ["commit", "--type", "feat", "--subject", "export orders", "--push"], (d) => ctxFor(d, fakeFetch([]).fn));
    expect(r.code, r.err).toBe(0);
    expect(r.out).toMatch(/pushed/);
    expect(r.gits.filter((a) => a.startsWith("ls-remote"))).toEqual([]);
    expect(r.gits.length, r.gits.join("\n")).toBeLessThanOrEqual(4); // add, diff, commit, push
    expect(sh(dir, ["rev-parse", "--abbrev-ref", "@{u}"])).toBe("origin/feature/77-export");
    // nothing new: no second push
    const again = await counted(dir, ["commit", "--type", "feat", "--subject", "nothing", "--push"], (d) => ctxFor(d, fakeFetch([]).fn));
    expect(again.gits.filter((a) => a.startsWith("push") || a.startsWith("ls-remote"))).toEqual([]);
    // the push of pr create
    write(dir, "src/orders/more.py", "x = 2\n");
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-m", "feat: more"]);
    // imported together: a test above starts a fresh module graph (a new aihub process)
    const [{ pushIfNeededAsync }, proc] = await Promise.all([import("../src/lib/parallel.js"), import("../src/lib/proc.js")]);
    const calls: string[] = [];
    proc.observeSpawns((_c, a) => calls.push(a.join(" ")));
    expect(await pushIfNeededAsync(dir, "feature/77-export")).toBe(true);
    expect(await pushIfNeededAsync(dir, "feature/77-export")).toBe(false);
    proc.observeSpawns(undefined);
    expect(calls.filter((a) => a.startsWith("ls-remote"))).toEqual([]);
    expect(calls.filter((a) => a.startsWith("push"))).toHaveLength(1);
    // HEAD and the upstream come from the .git files: the push is the only git process
    expect(calls, calls.join("\n")).toHaveLength(1);
    sh(dir, ["branch", "--unset-upstream"]); // on origin already, without its upstream: pushed again only to set it
    expect(await pushIfNeededAsync(dir, "feature/77-export")).toBe(false);
    expect(sh(dir, ["rev-parse", "--abbrev-ref", "@{u}"])).toBe("origin/feature/77-export");
  });

  it("with gitSignInWithAihubToken git gets aihub's token in its environment only, for origin's Azure DevOps host", async () => {
    const { gitSignInEnv, resetGitSignIn } = await import("../src/lib/gitSignIn.js");
    const dir = storyRepo(); // origin is an Azure DevOps URL (rewritten to a local bare repository)
    const cfg = tmp("aihub-cfg-");
    const env = { AIHUB_CONFIG_HOME: cfg, AIHUB_ADO_PAT: "synthetic-pat" };
    resetGitSignIn();
    expect(gitSignInEnv(dir, ["fetch", "origin"], env)).toBeUndefined(); // off by default
    write(cfg, "settings.json", JSON.stringify({ gitSignInWithAihubToken: true }));
    resetGitSignIn();
    const on = gitSignInEnv(dir, ["fetch", "--quiet", "origin"], env)!;
    expect(on).toEqual({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.https://dev.azure.com/.extraHeader", GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(":synthetic-pat").toString("base64")}` });
    expect(gitSignInEnv(dir, ["status"], env)).toBeUndefined(); // not a network call
    expect(gitSignInEnv(dir, ["fetch"], { ...env, AIHUB_GIT_SIGN_IN_WITH_AIHUB_TOKEN: "0" })).toBeUndefined();
    sh(dir, ["config", "remote.origin.url", "https://example.invalid/team/repo.git"]);
    expect(gitSignInEnv(dir, ["fetch"], env)).toBeUndefined(); // not Azure DevOps: no header

    // through aihub: a push works, and the token is in no argument and not in .git/config
    sh(dir, ["config", "remote.origin.url", "https://dev.azure.com/ferron-org/test-project/_git/test-repo"]);
    const old = { pat: process.env.AIHUB_ADO_PAT, on: process.env.AIHUB_GIT_SIGN_IN_WITH_AIHUB_TOKEN };
    process.env.AIHUB_ADO_PAT = "synthetic-pat";
    process.env.AIHUB_GIT_SIGN_IN_WITH_AIHUB_TOKEN = "1";
    try {
      write(dir, "src/orders/export.py", "def export(): return 1\n");
      const r = await counted(dir, ["commit", "--type", "feat", "--subject", "export orders", "--push"], (d) => ctxFor(d, fakeFetch([]).fn));
      expect(r.code, r.err).toBe(0);
      expect(r.gits.join("\n")).not.toMatch(/Authorization|synthetic-pat|extraHeader/i);
      expect(readFileSync(join(dir, ".git", "config"), "utf8")).not.toMatch(/Authorization|extraHeader/i);
    } finally {
      for (const [k, v] of [["AIHUB_ADO_PAT", old.pat], ["AIHUB_GIT_SIGN_IN_WITH_AIHUB_TOKEN", old.on]] as const) if (v === undefined) delete process.env[k];
      else process.env[k] = v;
      resetGitSignIn();
    }
  });
});

describe("process budget: a set of repositories", () => {
  it("worktree open with two repositories: at most 6 git processes (per repository a fetch, its worktrees and the worktree add)", async () => {
    const { makeNamedRepo, newParent } = await import("./parity-helpers.js");
    const parent = newParent();
    const [a, b] = ["repo-a", "repo-b"].map((n) => makeNamedRepo(parent, n));
    sh(a.dir, ["push", "origin", "main:refs/heads/feature/shared"]);
    sh(b.dir, ["branch", "feature/shared", "main"]);
    const r = await counted(a.dir, ["worktree", "open", "--repos", "repo-a,repo-b", "--branch", "feature/shared", "--window", "none", "--json"], (d) => ctxFor(d, fakeFetch([]).fn));
    expect(r.code, r.err).toBe(0);
    expect(JSON.parse(r.out).repos.map((x: { ok: boolean }) => x.ok)).toEqual([true, true]);
    expect(r.gits.length, r.gits.join("\n")).toBeLessThanOrEqual(6);
  });
});

/**
 * REST round trips one after the other per command: every request waits a fixed latency, and a request's round is one more
 * than the latest round that finished before it started. Reads that do not depend on each other go side by side.
 */
describe("round trips per command (Azure DevOps requests one after the other)", () => {
  const LATENCY = 25;
  function timedFetch(routes: Route[]) {
    const f = fakeFetch(routes);
    const log: { method: string; url: string; s: number; e: number }[] = [];
    const fn = (async (input: any, init: any = {}) => {
      const s = performance.now();
      await new Promise((r) => setTimeout(r, LATENCY));
      const res = await f.fn(input, init);
      log.push({ method: init.method ?? "GET", url: String(input), s, e: performance.now() });
      return res;
    }) as unknown as typeof fetch;
    const rounds = () => {
      const sorted = [...log].sort((a, b) => a.s - b.s);
      const d: number[] = [];
      sorted.forEach((c, i) => (d[i] = 1 + Math.max(0, ...sorted.map((o, j) => (j < i && o.e <= c.s ? d[j] : 0)))));
      return Math.max(0, ...d);
    };
    return { fn, log, rounds };
  }
  const wi = (id: number) => ({
    id,
    rev: 3,
    fields: { "System.Title": "Export orders", "System.State": "New", "System.WorkItemType": "User Story", "System.TeamProject": "test-project", "Microsoft.VSTS.Common.AcceptanceCriteria": "<ul><li>CSV has a header</li></ul>" },
    relations: [42, 43].map((n) => ({ rel: "ArtifactLink", url: `vstfs:///Git/PullRequestId/proj-1%2Frepo-1%2F${n}` })),
  });
  const PRS = "/_apis/git/repositories/[^/]+/pull[rR]equests";
  const pr = { pullRequestId: 42, title: "77 Export orders", status: "active", sourceRefName: "refs/heads/feature/77-export", targetRefName: "refs/heads/main", description: "## Beschrijving\n\nx\n\n## Tests\n\nnog niet\n", repository: { id: "repo-1", name: "test-repo", project: { id: "proj-1", name: "test-project" } } };
  const routes = (): Route[] => [
    { match: /_apis\/wit\/workitems\/(\d+)\?/, respond: (c) => ({ body: wi(Number(/workitems\/(\d+)/.exec(c.url)![1])) }) },
    { method: "PATCH", match: /_apis\/wit\/workitems\/\d+\?/, respond: () => ({ body: wi(77) }) },
    { match: /_apis\/wit\/workitemtypes\/[^/]+\/states/i, respond: () => ({ body: { value: [{ name: "New", category: "Proposed" }, { name: "Active", category: "InProgress" }, { name: "Closed", category: "Completed" }] } }) },
    { match: /_apis\/wit\/workitemtypes\/[^/]+\/fields/i, respond: () => ({ body: { value: [{ referenceName: "System.Title" }, { referenceName: "Microsoft.VSTS.Common.AcceptanceCriteria" }] } }) },
    { match: /_apis\/wit\/workitemtypes\?/i, respond: () => ({ body: { value: [{ name: "User Story" }, { name: "Task" }, { name: "Bug" }] } }) },
    { match: /_apis\/wit\/workItems\/\d+\/comments/i, respond: () => ({ body: { comments: [] } }) },
    { match: /_apis\/work\/boards/, respond: () => ({ body: { value: [] } }) },
    { match: /_apis\/wit\/templates/, respond: () => ({ body: { value: [] } }) },
    { match: /_apis\/connectionData/, respond: () => ({ body: { authenticatedUser: { id: "me", providerDisplayName: "Me" } } }) },
    { match: /_apis\/git\/repositories\/([^/?]+)\?/, respond: () => ({ body: { id: "repo-1", name: "test-repo", project: { id: "proj-1" }, defaultBranch: "refs/heads/main" } }) },
    { match: /_apis\/git\/pullrequests\/4[23]\?/, respond: () => ({ body: pr }) },
    { match: new RegExp(PRS + "\\?"), respond: () => ({ body: { value: [] } }) },
    { method: "POST", match: new RegExp(PRS + "\\?"), respond: () => ({ body: pr }) },
    { match: new RegExp(PRS + "/42\\?"), respond: () => ({ body: pr }) },
    { method: "PATCH", match: new RegExp(PRS + "/42\\?"), respond: () => ({ body: pr }) },
    { match: new RegExp(PRS + "/42/workitems"), respond: () => ({ body: { value: [{ id: "77" }] } }) },
    { match: new RegExp(PRS + "/42/properties"), respond: () => ({ body: { value: {} } }) },
    { method: "PATCH", match: new RegExp(PRS + "/42/properties"), respond: () => ({ body: {} }) },
    { match: new RegExp(PRS + "/42/(commits|threads|iterations)"), respond: () => ({ body: { value: [] } }) },
    { match: /_apis\/policy\/evaluations/, respond: () => ({ body: { value: [] } }) },
    { match: /_apis\/build\/builds/, respond: () => ({ body: { value: [] } }) },
  ];
  async function rest(dir: string, argv: string[]) {
    const t = timedFetch(routes());
    const c = ctxFor(dir, t.fn);
    const gits: string[] = [];
    observeSpawns((cmd, args) => void (/(^|[\\/])git(\.exe)?$/i.test(cmd) && gits.push(args.join(" "))));
    try {
      const code = await main(argv, c.ctx);
      return { code, err: c.errs.join("\n"), calls: t.log.map((l) => `${l.method} ${l.url}`), rounds: t.rounds(), gits };
    } finally {
      observeSpawns(undefined);
    }
  }
  function prRepo() {
    const dir = storyRepo();
    write(dir, ".azuredevops/pull_request_template.md", "## Beschrijving\n\n## Tests\n");
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-m", "chore: template"]);
    sh(dir, ["push", "origin", "HEAD:main"]);
    sh(dir, ["checkout", "-B", "feature/77-export", "HEAD"]);
    write(dir, "src/orders/export.py", "def export(): return 1\n");
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-m", "feat: export"]);
    sh(dir, ["push", "-u", "origin", "feature/77-export"]);
    return dir;
  }
  const one = (calls: string[], re: RegExp) => calls.filter((c) => re.test(c));

  it("pr update: the reads before and after the write side by side; the project id from the PR (was 9 one after the other)", async () => {
    const dir = prRepo();
    write(dir, "add.md", "Exported by hand.\n");
    const r = await rest(dir, ["pr", "update", "--pr", "42", "--section", "Tests", "--append-file", join(dir, "add.md")]);
    expect(r.code, r.err).toBe(0);
    expect(one(r.calls, /git\/repositories\/test-repo\?/)).toEqual([]);
    expect(r.calls.length, r.calls.join("\n")).toBeLessThanOrEqual(8);
    expect(r.rounds, r.calls.join("\n")).toBeLessThanOrEqual(4); // the PR; commits, story, stored title; the write; the rest
  });

  it("pr create: the story and the open PR side by side, the link check and the stored title side by side; no git for HEAD or the upstream", async () => {
    const dir = prRepo();
    const r = await rest(dir, ["pr", "create", "--summary-text", "Exports the orders.", "--anyway"]);
    expect(r.code, r.err).toBe(0);
    expect(r.rounds, r.calls.join("\n")).toBeLessThanOrEqual(3); // was 5
    expect(r.gits.filter((a) => a.startsWith("rev-parse")), r.gits.join("\n")).toEqual([]); // was rev-parse HEAD and @{u}
    expect(r.gits.length, r.gits.join("\n")).toBeLessThanOrEqual(5);
  });

  it("pr fill: the stored title next to the story; story start: the repository next to the work item", async () => {
    const dir = prRepo();
    const fill = await rest(dir, ["pr", "fill", "--pr", "42"]);
    expect(fill.code, fill.err).toBe(0);
    expect(fill.rounds, fill.calls.join("\n")).toBeLessThanOrEqual(2); // was 3
    sh(dir, ["checkout", "main"]);
    const start = await rest(dir, ["story", "start", "--id", "78"]);
    expect(start.code, start.err).toBe(0);
    expect(start.rounds, start.calls.join("\n")).toBeLessThanOrEqual(4); // was 5: the repository's id is read with the work item
  });

  it("story context and story recall read the work item once; the prompt of a story run reads side by side", async () => {
    const dir = prRepo();
    for (const argv of [["story", "context", "--id", "77"], ["story", "recall", "--id", "77"]]) {
      const r = await rest(dir, argv);
      expect(r.code, r.err).toBe(0);
      expect(one(r.calls, /wit\/workitems\/77\?/), argv.join(" ")).toHaveLength(1); // was 2
      expect(r.rounds, `${argv.join(" ")}\n${r.calls.join("\n")}`).toBeLessThanOrEqual(argv[1] === "context" ? 3 : 4); // was 5 and 6
    }
    const p = await rest(dir, ["prompt", "render", "story-run", "--id", "77"]);
    expect(p.code, p.err).toBe(0);
    expect(p.rounds, p.calls.join("\n")).toBeLessThanOrEqual(6); // was 12
    expect(one(p.calls, /workitemtypes\/User%20Story\/fields/), p.calls.join("\n")).toHaveLength(1); // read once, also side by side
  });
});
