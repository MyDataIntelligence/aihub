import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "../src/router.js";
import { decideBranch, type BranchFacts } from "../src/lib/branchCleanup.js";
import { observeSpawns } from "../src/lib/proc.js";
import { ctxFor, fakeFetch, makeRepo, sh, write, type Call, type Route } from "./helpers.js";

const ME = "me-1";
const ZERO = "0".repeat(40);

/** A branch from main with one commit, optionally pushed; main stays checked out. Returns its tip. */
function branch(dir: string, name: string, o: { push?: boolean; commit?: boolean } = {}): string {
  sh(dir, ["checkout", "-q", "-b", name, "main"]);
  if (o.commit !== false) {
    write(dir, `${name.replace(/\//g, "-")}.txt`, "work\n");
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-q", "-m", name]);
  }
  if (o.push !== false) sh(dir, ["push", "-q", "-u", "origin", name]);
  const tip = sh(dir, ["rev-parse", "HEAD"]);
  sh(dir, ["checkout", "-q", "main"]);
  return tip;
}

const commitOn = (dir: string, name: string, file: string) => {
  sh(dir, ["checkout", "-q", name]);
  write(dir, file, "more\n");
  sh(dir, ["add", "."]);
  sh(dir, ["commit", "-q", "-m", file]);
  sh(dir, ["checkout", "-q", "main"]);
};

interface Pr {
  id: number;
  status: string;
  commit: string;
  by?: string;
}

/** Azure DevOps over the bare repository: its branches, the pull requests given, and ref deletes that hold the old commit. */
function ado(bare: string, prs: Record<string, Pr>, creators: Record<string, string> = {}): Route[] {
  const heads = () => sh(bare, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"]).split("\n").filter(Boolean).map((l) => l.split(" "));
  return [
    { match: /_apis\/connectionData\?/, respond: () => ({ body: { authenticatedUser: { id: ME } } }) },
    { match: /\/refs\?/, respond: () => ({ body: { value: heads().map(([name, objectId]) => ({ name, objectId, creator: { id: creators[name.slice(11)] ?? ME } })) } }) },
    {
      method: "POST",
      match: /\/refs\?/,
      respond: (c) => ({
        body: {
          value: (c.body as { name: string; oldObjectId: string; newObjectId: string }[]).map((u) => {
            const now = heads().find(([n]) => n === u.name)?.[1];
            if (now !== u.oldObjectId || u.newObjectId !== ZERO) return { name: u.name, success: false, updateStatus: "staleOldObjectId" };
            sh(bare, ["update-ref", "-d", u.name]);
            return { name: u.name, success: true, updateStatus: "succeeded" };
          }),
        },
      }),
    },
    {
      match: /\/pullrequests\?/,
      respond: (c) => {
        const b = decodeURIComponent(/sourceRefName=([^&]+)/.exec(c.url)?.[1] ?? "").replace("refs/heads/", "");
        const p = prs[b];
        return { body: { value: p ? [{ pullRequestId: p.id, status: p.status, sourceRefName: `refs/heads/${b}`, targetRefName: "refs/heads/main", creationDate: "2026-11-20T10:00:00Z", createdBy: { id: p.by ?? ME }, lastMergeSourceCommit: { commitId: p.commit } }] : [] } };
      },
    },
  ];
}

const locals = (dir: string) => sh(dir, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]).split("\n");
const tracking = (dir: string) => sh(dir, ["for-each-ref", "--format=%(refname:short)", "refs/remotes/origin"]).split("\n");
const onOrigin = (bare: string) => sh(bare, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]).split("\n");
const writes = (calls: Call[]) => calls.filter((c) => c.method !== "GET");

async function run(dir: string, routes: Route[], args: string[] = []) {
  const f = fakeFetch(routes);
  const { ctx, lines, errs } = ctxFor(dir, f.fn);
  const code = await main(["branch", "cleanup", ...args], ctx);
  const out = lines.join("\n");
  const row = (b: string) => (JSON.parse(out) as { branches: { branch: string; localSide?: { action: string; why: string; hint?: string }; remoteSide?: { action: string; why: string; hint?: string }; deleted: { local: boolean; remote: boolean } }[] }).branches.find((r) => r.branch === b)!;
  return { code, out, errs, calls: f.calls, row };
}

afterEach(() => observeSpawns(undefined));

describe("branch cleanup decisions", () => {
  const base: BranchFacts = { local: "a1", remote: "a1", online: true, target: "main" };
  it("deletes only a completed pull request at once; abandoned waits for its flag; without a pull request never", () => {
    expect(decideBranch({ ...base, pr: { id: 5, status: "completed", mine: true, sourceCommit: "a1" } })).toEqual({ local: { action: "delete", why: "PR !5 completed" }, remote: { action: "delete", why: "PR !5 completed" } });
    expect(decideBranch({ ...base, pr: { id: 6, status: "abandoned", mine: true, sourceCommit: "a1" } }).local).toEqual({ action: "offer", why: "PR !6 abandoned (its commits are not merged)", hint: "aihub branch cleanup --abandoned" });
    expect(decideBranch({ ...base, pr: { id: 6, status: "abandoned", mine: true, sourceCommit: "a1" } }, { abandoned: true }).remote?.action).toBe("delete");
    expect(decideBranch(base, { abandoned: true })).toEqual({ local: { action: "keep", why: "no pull request" }, remote: { action: "keep", why: "no pull request" } });
    expect(decideBranch({ ...base, pr: { id: 7, status: "active", mine: true, sourceCommit: "a1" } })).toEqual({ local: { action: "keep", why: "PR !7 active" }, remote: { action: "keep", why: "PR !7 active" } });
    // a completed PR whose commits cannot be compared with the local branch: unknown is never a delete
    expect(decideBranch({ ...base, local: "b2", pr: { id: 5, status: "completed", mine: true, sourceCommit: "a1" } }).local?.action).toBe("keep");
  });
});

describe("aihub branch cleanup", () => {
  it("a completed pull request: the branch is deleted at once, local and on origin, without a flag", async () => {
    const { dir, bare } = makeRepo();
    const done = branch(dir, "feature/1-done");
    // completed before with 'delete source branch': gone on origin, the local branch and its remote-tracking ref are left
    const gone = branch(dir, "feature/2-gone");
    sh(bare, ["update-ref", "-d", "refs/heads/feature/2-gone"]);
    branch(dir, "feature/3-active");
    const r = await run(dir, ado(bare, { "feature/1-done": { id: 41, status: "completed", commit: done }, "feature/2-gone": { id: 42, status: "completed", commit: gone }, "feature/3-active": { id: 43, status: "active", commit: "x" } }), ["--json"]);
    expect(r.code).toBe(0);
    expect(locals(dir)).toEqual(["feature/3-active", "main"]);
    expect(onOrigin(bare)).toEqual(["feature/3-active", "main"]);
    expect(tracking(dir)).not.toContain("origin/feature/1-done");
    expect(tracking(dir)).not.toContain("origin/feature/2-gone");
    expect(r.row("feature/1-done")).toMatchObject({ deleted: { local: true, remote: true }, localSide: { why: "PR !41 completed" } });
    expect(r.row("feature/3-active")).toMatchObject({ deleted: { local: false, remote: false }, localSide: { action: "keep", why: "PR !43 active" } });
    // one request for origin, the ref only at the commit of its pull request
    expect(writes(r.calls).map((c) => c.body)).toEqual([[{ name: "refs/heads/feature/1-done", oldObjectId: done, newObjectId: ZERO }]]);
  });

  it("never a protected branch or the default branch, also when a pull request from it is completed (a release)", async () => {
    const { dir, bare } = makeRepo();
    write(dir, ".agents/skills/_shared/references/team.yaml", "branches:\n  protected: [release/*]\n");
    sh(dir, ["add", "."]);
    sh(dir, ["commit", "-q", "-m", "team"]);
    sh(dir, ["push", "-q", "origin", "main"]);
    const staging = branch(dir, "staging");
    const release = branch(dir, "release/1");
    const main_ = sh(dir, ["rev-parse", "main"]);
    const r = await run(dir, ado(bare, { staging: { id: 1, status: "completed", commit: staging }, "release/1": { id: 2, status: "completed", commit: release }, main: { id: 3, status: "completed", commit: main_ } }), ["--abandoned"]);
    expect(r.code).toBe(0);
    expect(locals(dir)).toEqual(["main", "release/1", "staging"]);
    expect(onOrigin(bare)).toEqual(["main", "release/1", "staging"]);
    expect(writes(r.calls)).toEqual([]);
    expect(r.calls.filter((c) => /pullrequests/.test(c.url))).toEqual([]);
  });

  it("never the branch checked out in a worktree: it says where, and names worktree cleanup when that worktree is clean", async () => {
    const { dir, bare } = makeRepo();
    const inWt = branch(dir, "feature/4-wt");
    const wt = join(dirname(dir), "wt4");
    sh(dir, ["worktree", "add", "-q", wt, "feature/4-wt"]);
    const here = branch(dir, "feature/5-here");
    sh(dir, ["checkout", "-q", "feature/5-here"]);
    const r = await run(dir, ado(bare, { "feature/4-wt": { id: 44, status: "completed", commit: inWt }, "feature/5-here": { id: 45, status: "completed", commit: here } }), ["--json"]);
    expect(locals(dir)).toEqual(["feature/4-wt", "feature/5-here", "main"]);
    const a = r.row("feature/4-wt").localSide!;
    expect(a.action).toBe("keep");
    expect(a.why).toContain("PR !44 completed, but checked out in ");
    expect(a.hint).toMatch(/^aihub worktree cleanup --remove ".*wt4" --delete-branch$/);
    expect(r.row("feature/5-here").localSide).toMatchObject({ action: "keep", hint: "git switch main, then again" });
    // origin has nothing checked out: the completed branch goes there
    expect(onOrigin(bare)).toEqual(["main"]);
  });

  it("never a local branch with commits after the completed pull request that are on no remote", async () => {
    const { dir, bare } = makeRepo();
    const pushed = branch(dir, "feature/6-more");
    commitOn(dir, "feature/6-more", "after.txt");
    const r = await run(dir, ado(bare, { "feature/6-more": { id: 46, status: "completed", commit: pushed } }), ["--json"]);
    expect(locals(dir)).toContain("feature/6-more");
    expect(r.row("feature/6-more").localSide).toEqual({ action: "keep", why: "PR !46 completed, but 1 local commit(s) came after it and are on no remote" });
    // origin still holds exactly the pull request's commit: that one goes
    expect(r.row("feature/6-more").deleted).toEqual({ local: false, remote: true });
  });

  it("a branch on origin that was pushed to after the completion is kept, and says why", async () => {
    const { dir, bare } = makeRepo();
    const atPr = branch(dir, "feature/7-pushed");
    commitOn(dir, "feature/7-pushed", "later.txt");
    sh(dir, ["push", "-q", "origin", "feature/7-pushed"]);
    const r = await run(dir, ado(bare, { "feature/7-pushed": { id: 47, status: "completed", commit: atPr } }), ["--json"]);
    expect(onOrigin(bare)).toContain("feature/7-pushed");
    expect(writes(r.calls)).toEqual([]);
    expect(r.row("feature/7-pushed").remoteSide?.why).toMatch(/^PR !47 completed, but pushed to afterwards \(origin [0-9a-f]{8}, pull request [0-9a-f]{8}\)$/);
    // the local commits are all on origin: nothing is lost with the local branch
    expect(locals(dir)).not.toContain("feature/7-pushed");
  });

  it("origin moved since it was read: Azure DevOps refuses the delete of that commit and the branch stays", async () => {
    const { dir, bare } = makeRepo();
    const atPr = branch(dir, "feature/8-race");
    const routes = ado(bare, { "feature/8-race": { id: 48, status: "completed", commit: atPr } });
    const post = routes.find((x) => x.method === "POST")!;
    const respond = post.respond;
    // a colleague pushes between the read and the delete
    post.respond = (c) => (sh(bare, ["update-ref", "refs/heads/feature/8-race", sh(dir, ["rev-parse", "main"])]), respond(c));
    const r = await run(dir, routes);
    expect(onOrigin(bare)).toContain("feature/8-race");
    expect(r.out).toContain("kept (origin refused the delete: staleOldObjectId)  feature/8-race (origin)");
  });

  it("never a colleague's branch on origin: only the signed-in user's own pull requests and branches", async () => {
    const { dir, bare } = makeRepo();
    const theirs = branch(dir, "feature/9-theirs");
    // on origin only, created by a colleague and merged: not even looked up
    const other = branch(dir, "feature/10-other", { commit: false });
    sh(dir, ["branch", "-q", "-D", "feature/10-other"]);
    const r = await run(dir, ado(bare, { "feature/9-theirs": { id: 49, status: "completed", commit: theirs, by: "colleague-2" }, "feature/10-other": { id: 50, status: "completed", commit: other, by: "colleague-2" } }, { "feature/10-other": "colleague-2" }), ["--json", "--abandoned"]);
    expect(onOrigin(bare)).toEqual(["feature/10-other", "feature/9-theirs", "main"]);
    expect(writes(r.calls)).toEqual([]);
    expect(r.row("feature/9-theirs").remoteSide).toEqual({ action: "keep", why: "PR !49 completed, a colleague's pull request" });
    expect(r.row("feature/10-other")).toBeUndefined();
    expect(r.calls.filter((c) => /pullrequests/.test(c.url) && /10-other/.test(c.url))).toEqual([]);
    // the local copy of a completed pull request is the user's own to drop
    expect(locals(dir)).toEqual(["main"]);
  });

  it("abandoned: listed with the reason and the command, deleted only with --abandoned", async () => {
    const { dir, bare } = makeRepo();
    const dropped = branch(dir, "feature/11-abandoned");
    const routes = () => ado(bare, { "feature/11-abandoned": { id: 51, status: "abandoned", commit: dropped } });
    const listed = await run(dir, routes());
    expect(locals(dir)).toEqual(["feature/11-abandoned", "main"]);
    expect(onOrigin(bare)).toEqual(["feature/11-abandoned", "main"]);
    expect(writes(listed.calls)).toEqual([]);
    expect(listed.out).toContain("can go  feature/11-abandoned (local): PR !51 abandoned (its commits are not merged)  -> aihub branch cleanup --abandoned");
    expect(listed.out).toContain("0 deleted, 2 can go (aihub branch cleanup --abandoned), 0 kept");

    await run(dir, routes(), ["--abandoned"]);
    expect(locals(dir)).toEqual(["main"]);
    expect(onOrigin(bare)).toEqual(["main"]);
  });

  it("never a branch without a pull request, also when merged and with --abandoned; listed only with --list-all or --json", async () => {
    const { dir, bare } = makeRepo();
    branch(dir, "feature/12-merged");
    sh(dir, ["merge", "-q", "--ff-only", "feature/12-merged"]);
    sh(dir, ["push", "-q", "origin", "main"]);
    branch(dir, "feature/13-wip");
    const plain = await run(dir, ado(bare, {}), ["--abandoned"]);
    expect(locals(dir)).toEqual(["feature/12-merged", "feature/13-wip", "main"]);
    expect(onOrigin(bare)).toEqual(["feature/12-merged", "feature/13-wip", "main"]);
    expect(writes(plain.calls)).toEqual([]);
    expect(plain.out).toBe("2 branch(es) without a completed or abandoned pull request left alone (aihub branch cleanup --list-all lists them)");
    const all = await run(dir, ado(bare, {}), ["--list-all"]);
    expect(all.out).toContain("kept  feature/12-merged (local): no pull request");
    expect(all.out).toContain("kept  feature/13-wip (origin): no pull request");
    expect((await run(dir, ado(bare, {}), ["--json"])).row("feature/12-merged").localSide).toEqual({ action: "keep", why: "no pull request" });
  });

  it("--dry-run writes nothing: no branch, no remote-tracking ref, no request", async () => {
    const { dir, bare } = makeRepo();
    const done = branch(dir, "feature/14-dry");
    const r = await run(dir, ado(bare, { "feature/14-dry": { id: 54, status: "completed", commit: done } }), ["--dry-run"]);
    expect(r.code).toBe(0);
    expect(locals(dir)).toContain("feature/14-dry");
    expect(tracking(dir)).toContain("origin/feature/14-dry");
    expect(onOrigin(bare)).toContain("feature/14-dry");
    expect(writes(r.calls)).toEqual([]);
    expect(r.out).toContain("would delete  feature/14-dry (local): PR !54 completed");
    expect(r.out).toContain("would delete  feature/14-dry (origin): PR !54 completed");
  });

  it("--offline: no request, nothing deleted, origin is not touched", async () => {
    const { dir, bare } = makeRepo();
    branch(dir, "feature/15-merged");
    sh(dir, ["merge", "-q", "--ff-only", "feature/15-merged"]);
    sh(dir, ["push", "-q", "origin", "main"]);
    const r = await run(dir, [], ["--offline", "--json"]);
    expect(r.calls).toEqual([]);
    expect(r.row("feature/15-merged")).toMatchObject({ localSide: { action: "keep", why: "pull request unknown (offline)" }, remoteSide: { action: "keep", why: "offline: origin is not touched" } });
    expect(locals(dir)).toContain("feature/15-merged");
    expect(onOrigin(bare)).toContain("feature/15-merged");
  });

  it("cost: the git processes and the delete request do not grow with the number of branches", async () => {
    const { dir, bare } = makeRepo();
    const prs: Record<string, Pr> = {};
    for (let i = 0; i < 6; i++) prs[`feature/2${i}-done`] = { id: 60 + i, status: "completed", commit: branch(dir, `feature/2${i}-done`) };
    const gits: string[] = [];
    observeSpawns((cmd, args) => void (/(^|[\\/])git(\.exe)?$/i.test(cmd) && gits.push(args.join(" "))));
    const r = await run(dir, ado(bare, prs));
    observeSpawns(undefined);
    expect(locals(dir)).toEqual(["main"]);
    expect(onOrigin(bare)).toEqual(["main"]);
    // worktree list, the refs, branch -D, branch -d -r; the rest are reads of where the repository is
    expect(gits.filter((g) => /^(for-each-ref|branch|worktree|rev-list|status)/.test(g)).length).toBe(4);
    expect(gits.length).toBeLessThanOrEqual(7);
    expect(writes(r.calls).length).toBe(1);
    expect(r.calls.filter((c) => /\/refs\?/.test(c.url) && c.method === "GET").length).toBe(1);
  });
});

describe("aihub pr complete and the branch", () => {
  function completeRoutes(source: string, commit: string, patched: unknown[]): Route[] {
    const pr = (status: string) => ({ pullRequestId: 5, title: "t", status, sourceRefName: `refs/heads/${source}`, targetRefName: "refs/heads/main", lastMergeSourceCommit: { commitId: commit }, createdBy: { id: ME } });
    return [
      { method: "PATCH", match: /pullrequests\/5\?/, respond: (c) => (patched.push(c.body), { body: pr("completed") }) },
      { match: /pullrequests\/5\?/, respond: () => ({ body: pr(patched.length ? "completed" : "active") }) },
    ];
  }
  async function complete(dir: string, source: string, commit: string, args: string[] = []) {
    const patched: any[] = [];
    const { ctx, lines, errs } = ctxFor(dir, fakeFetch(completeRoutes(source, commit, patched)).fn);
    const code = await main(["pr", "complete", "--pr", "5", ...args], ctx);
    return { code, out: lines.join("\n"), errs, patched };
  }

  it("asks Azure DevOps to delete the source branch by default and deletes the local branch with it", async () => {
    const { dir } = makeRepo();
    const tip = branch(dir, "feature/30-done");
    const r = await complete(dir, "feature/30-done", tip);
    expect(r.errs).toEqual([]);
    expect(r.patched[0].completionOptions).toEqual({ deleteSourceBranch: true, bypassPolicy: false });
    expect(r.out).toContain("PR !5: completed; local branch feature/30-done deleted (");
    expect(locals(dir)).toEqual(["main"]);
    expect(tracking(dir)).not.toContain("origin/feature/30-done");
  });

  it("--keep-branch leaves the branch on origin and the local branch", async () => {
    const { dir } = makeRepo();
    const tip = branch(dir, "feature/31-keep");
    const r = await complete(dir, "feature/31-keep", tip, ["--keep-branch"]);
    expect(r.patched[0].completionOptions.deleteSourceBranch).toBe(false);
    expect(r.out).toMatch(/^PR !5: completed \(/);
    expect(locals(dir)).toContain("feature/31-keep");
  });

  it("a protected or usual target branch as source (a release) is never deleted", async () => {
    const { dir } = makeRepo();
    const tip = branch(dir, "staging");
    const r = await complete(dir, "staging", tip);
    expect(r.patched[0].completionOptions.deleteSourceBranch).toBe(false);
    expect(locals(dir)).toContain("staging");
  });

  it("the local branch is kept when it is checked out or has commits after the pull request", async () => {
    const { dir } = makeRepo();
    const tip = branch(dir, "feature/32-more");
    commitOn(dir, "feature/32-more", "after.txt");
    const more = await complete(dir, "feature/32-more", tip);
    expect(more.out).toContain("local branch feature/32-more kept: 1 commit(s) came after the pull request");
    expect(locals(dir)).toContain("feature/32-more");

    const here = branch(dir, "feature/33-here");
    sh(dir, ["checkout", "-q", "feature/33-here"]);
    const out = await complete(dir, "feature/33-here", here);
    expect(out.patched[0].completionOptions.deleteSourceBranch).toBe(true);
    expect(out.out).toContain("local branch feature/33-here kept: checked out in ");
    expect(locals(dir)).toContain("feature/33-here");
  });
});

describe("aihub status cleans up by itself", () => {
  /** status reads on main: the story and pipeline reads answer empty, the branch cleanup routes are the ones of `ado`. */
  function setup() {
    const { dir, bare } = makeRepo();
    const done = branch(dir, "feature/40-done");
    const abandoned = branch(dir, "feature/41-abandoned");
    branch(dir, "feature/42-merged");
    sh(dir, ["merge", "-q", "--ff-only", "feature/42-merged"]);
    sh(dir, ["push", "-q", "origin", "main"]);
    const f = fakeFetch([...ado(bare, { "feature/40-done": { id: 70, status: "completed", commit: done }, "feature/41-abandoned": { id: 71, status: "abandoned", commit: abandoned } }), { match: /./, respond: () => ({ body: { value: [] } }) }]);
    const c = ctxFor(dir, f.fn);
    const status = async (now: number) => {
      c.lines.length = 0;
      const before = f.calls.length;
      expect(await main(["status"], { ...c.ctx, now: () => now })).toBe(0);
      return { out: c.lines.join("\n"), calls: f.calls.slice(before) };
    };
    return { dir, bare, f, c, status };
  }
  const T0 = Date.parse("2026-12-01T09:00:00Z");
  const HOUR = 3_600_000;
  // status reads the pull requests of its own branch (main) itself: the cleanup's lookups are the ones of the other branches
  const lookups = (calls: Call[]) => calls.filter((c) => /searchCriteria\.status=all/.test(c.url) && /feature/.test(c.url));

  it("the first status deletes the completed branch and says so; within 24 hours no lookup; after that again", async () => {
    const { dir, bare, status } = setup();
    const first = await status(T0);
    expect(first.out).toContain('branch cleanup: deleted feature/40-done (local and origin, PR !70): the pull request is completed (off: "autoBranchCleanup": false in settings.json)');
    // abandoned (needs the command and --abandoned) and merged without a pull request (never) stay
    expect(locals(dir)).toEqual(["feature/41-abandoned", "feature/42-merged", "main"]);
    expect(onOrigin(bare)).toEqual(["feature/41-abandoned", "feature/42-merged", "main"]);
    expect(lookups(first.calls).length).toBe(3);
    // origin is judged from the remote-tracking refs: no listing of every branch on the server
    expect(first.calls.filter((c) => c.method === "GET" && /\/refs\?/.test(c.url))).toEqual([]);

    const later = branch(dir, "feature/43-later");
    void later;
    const second = await status(T0 + 23 * HOUR);
    expect(lookups(second.calls)).toEqual([]);
    expect(writes(second.calls)).toEqual([]);
    expect(second.out).not.toContain("branch cleanup");

    const third = await status(T0 + 25 * HOUR);
    expect(lookups(third.calls).length).toBe(3);
    expect(third.out).not.toContain("branch cleanup");
  });

  it("the run costs one git process more than a status without it", async () => {
    const { status } = setup();
    const count = async (now: number) => {
      const gits: string[] = [];
      observeSpawns((cmd, args) => void (/(^|[\\/])git(\.exe)?$/i.test(cmd) && gits.push(args.join(" "))));
      await status(now);
      observeSpawns(undefined);
      return gits;
    };
    // nothing to delete on the second day: the refs are read once, nothing else
    await status(T0);
    const quiet = await count(T0 + HOUR);
    const run = await count(T0 + 25 * HOUR);
    expect(run.filter((g) => !quiet.includes(g))).toEqual([expect.stringMatching(/^for-each-ref /)]);
  });

  it("the opt-out does nothing: no lookup, no delete", async () => {
    const { dir, bare, c, status } = setup();
    writeFileSync(join(c.ctx.env.AIHUB_CONFIG_HOME!, "settings.json"), JSON.stringify({ autoBranchCleanup: false }));
    const r = await status(T0);
    expect(lookups(r.calls)).toEqual([]);
    expect(writes(r.calls)).toEqual([]);
    expect(locals(dir)).toContain("feature/40-done");
    expect(onOrigin(bare)).toContain("feature/40-done");
  });

  it("status --json (the editor bar polls it) never cleans up", async () => {
    const { dir, c, f } = setup();
    expect(await main(["status", "--json"], { ...c.ctx, now: () => T0 })).toBe(0);
    expect(lookups(f.calls)).toEqual([]);
    expect(locals(dir)).toContain("feature/40-done");
  });

  it("not signed in: nothing is looked up or deleted, and the day is not used up", async () => {
    const { dir, c, f, status } = setup();
    const pat = c.ctx.env.AIHUB_ADO_PAT;
    c.ctx.env.AIHUB_ADO_PAT = "";
    c.ctx.exec = () => {
      throw new Error("az: not signed in");
    };
    await status(T0);
    expect(f.calls).toEqual([]);
    expect(locals(dir)).toContain("feature/40-done");
    c.ctx.env.AIHUB_ADO_PAT = pat;
    c.ctx.exec = undefined;
    expect((await status(T0 + HOUR)).out).toContain("branch cleanup: deleted feature/40-done");
  });

  it("a failing cleanup never fails status", async () => {
    const { dir, bare } = makeRepo();
    branch(dir, "feature/44-x");
    void bare;
    const f = fakeFetch([{ match: /searchCriteria\.status=all|connectionData/, respond: () => ({ status: 500, body: { message: "boom" } }) }, { match: /./, respond: () => ({ body: { value: [] } }) }]);
    const c = ctxFor(dir, f.fn);
    expect(await main(["status"], c.ctx)).toBe(0);
    expect(c.errs).toEqual([]);
    expect(locals(dir)).toContain("feature/44-x");
  });
});
