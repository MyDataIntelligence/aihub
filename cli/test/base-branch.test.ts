import { rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { cutElsewhereNote, deriveTarget, targetFor } from "../src/lib/baseBranch.js";
import { MISSING_SETTING_EXIT } from "../src/lib/team-guide.js";
import { main } from "../src/router.js";
import { ctxFor, fakeFetch, makeRepo, sh, write } from "./helpers.js";

vi.setConfig({ testTimeout: 30_000 });

function commit(dir: string, file: string, msg: string) {
  write(dir, file, `${msg}\n`);
  sh(dir, ["add", "."]);
  sh(dir, ["commit", "-m", msg]);
}

/** main with one commit, origin/develop two commits ahead of it (like bench-base-noteam on main). */
function world() {
  const { dir } = makeRepo();
  sh(dir, ["switch", "-c", "develop"]);
  commit(dir, "a.txt", "develop 1");
  commit(dir, "b.txt", "develop 2");
  sh(dir, ["push", "-u", "origin", "develop"]);
  sh(dir, ["switch", "main"]);
  return dir;
}

const env = () => ({ AIHUB_HOME: ctxFor(".", fakeFetch([]).fn).ctx.env.AIHUB_HOME });

describe("deriveTarget: the branch a feature branch was cut from", () => {
  it("cut from a branch that is not the default: that branch, from the merge-base (as in the world without team.yaml)", () => {
    const dir = world();
    sh(dir, ["switch", "develop"]);
    sh(dir, ["switch", "-c", "feature/7-csv"]);
    commit(dir, "c.txt", "feature");
    expect(deriveTarget({ env: env() }, dir, "feature/7-csv", {})).toEqual({ target: "develop", how: "branch point" });
  });

  it("the merge-base decides, not the reflog: cut from develop while the reflog only mentions main", () => {
    const dir = world();
    sh(dir, ["switch", "-c", "feature/8-x", "origin/develop"]);
    commit(dir, "c.txt", "feature");
    sh(dir, ["reflog", "expire", "--expire=now", "--all"]);
    // develop is known only as a protected branch of team.yaml; origin/HEAD is main
    expect(deriveTarget({ env: env() }, dir, "feature/8-x", { branches: { protected: ["main", "develop", "release/*"] } })?.target).toBe("develop");
  });

  it("cut from the default branch: the default branch, also when another candidate exists", () => {
    const dir = world();
    sh(dir, ["switch", "-c", "feature/9-y"]);
    commit(dir, "c.txt", "feature");
    expect(deriveTarget({ env: env() }, dir, "feature/9-y", { branches: { protected: ["develop"] } })).toEqual({ target: "main", how: "branch point" });
  });

  it("only the default branch: used silently (no note on the result line)", () => {
    const { dir } = makeRepo();
    sh(dir, ["switch", "-c", "feature/10-z"]);
    commit(dir, "c.txt", "feature");
    expect(deriveTarget({ env: env() }, dir, "feature/10-z", {})).toEqual({ target: "main", how: "default branch" });
  });

  it("a tie without local knowledge is asked, not guessed", () => {
    const { dir } = makeRepo();
    sh(dir, ["push", "origin", "main:refs/heads/develop"]);
    sh(dir, ["fetch", "origin"]);
    sh(dir, ["switch", "-c", "feature/11-t"]);
    commit(dir, "c.txt", "feature");
    sh(dir, ["reflog", "expire", "--expire=now", "--all"]);
    expect(() => deriveTarget({ env: env() }, dir, "feature/11-t", { branches: { protected: ["develop"] } })).toThrow(
      'missing team setting repositories[0].defaultTarget (found: main, develop): ask the user, then run: aihub team set repositories[0].defaultTarget "<value>" (or pass --target <branch> for this one call)',
    );
  });

  it("a branch that shares no history with the default branch is asked", () => {
    const { dir } = makeRepo();
    sh(dir, ["switch", "--orphan", "feature/12-o"]);
    commit(dir, "o.txt", "orphan");
    expect(() => deriveTarget({ env: env() }, dir, "feature/12-o", {})).toThrow(/missing team setting repositories\[0\]\.defaultTarget \(found: main\)/);
  });

  it("team.yaml wins and costs no git call", () => {
    expect(targetFor({ env: {} }, "/does/not/exist", "feature/1", { repositories: [{ name: "r", defaultTarget: "staging" }] }, "r")).toEqual({ target: "staging", how: "team.yaml" });
  });
});

const TEAM_FILE = ".agents/skills/_shared/references/team.yaml";
const RULES = { repositories: [{ name: "r", defaultTarget: "main" }], branches: { targets: { "feature/*": "staging", "hotfix/*": "main" } } };

/** main and staging (one commit ahead) on origin; team.yaml on both: defaultTarget main, feature/* -> staging, hotfix/* -> main. */
function flow() {
  const { dir } = makeRepo();
  write(dir, TEAM_FILE, 'repositories:\n  - name: test-repo\n    defaultTarget: main\nbranches:\n  targets:\n    "feature/*": staging\n    "hotfix/*": main\n');
  commit(dir, "base.txt", "team");
  sh(dir, ["push", "origin", "main"]);
  sh(dir, ["switch", "-c", "staging"]);
  commit(dir, "s.txt", "staging work");
  sh(dir, ["push", "-u", "origin", "staging"]);
  sh(dir, ["switch", "main"]);
  return dir;
}

describe("branches.targets: the target by the branch name", () => {
  it("the rule that fits wins over defaultTarget and costs no git call; a branch no rule fits keeps defaultTarget", () => {
    expect(targetFor({ env: {} }, "/does/not/exist", "feature/1-x", RULES, "r")).toEqual({ target: "staging", how: "team.yaml", rule: "feature/*" });
    expect(targetFor({ env: {} }, "/does/not/exist", "hotfix/2-y", RULES, "r")).toEqual({ target: "main", how: "team.yaml", rule: "hotfix/*" });
    expect(targetFor({ env: {} }, "/does/not/exist", "spike", RULES, "r")).toEqual({ target: "main", how: "team.yaml" });
  });

  it("without a rule that fits and without defaultTarget the branch point is derived as before", () => {
    const dir = world();
    sh(dir, ["switch", "develop"]);
    sh(dir, ["switch", "-c", "topic/7-csv"]);
    commit(dir, "c.txt", "topic");
    expect(targetFor({ env: env() }, dir, "topic/7-csv", { branches: { targets: { "feature/*": "staging" } } }, "r")).toEqual({ target: "develop", how: "branch point" });
  });

  it("the note: only when the branch was cut from another branch than the rule's target", () => {
    const dir = flow();
    sh(dir, ["switch", "-c", "feature/1-x", "origin/main"]);
    commit(dir, "c.txt", "feature");
    const t = targetFor({ env: env() }, dir, "feature/1-x", RULES, "r");
    expect(cutElsewhereNote({ env: env() }, dir, "feature/1-x", RULES, t)).toBe(
      'feature/1-x was cut from main, but team.yaml branches.targets sends "feature/*" to staging: the pull request goes to staging (another target for this one call: --target <branch>)',
    );
    // cut from the rule's target: nothing to say
    sh(dir, ["switch", "-c", "feature/2-y", "origin/staging"]);
    commit(dir, "d.txt", "feature");
    expect(cutElsewhereNote({ env: env() }, dir, "feature/2-y", RULES, targetFor({ env: env() }, dir, "feature/2-y", RULES, "r"))).toBe("");
    sh(dir, ["switch", "-c", "hotfix/3-z", "origin/main"]);
    commit(dir, "e.txt", "hotfix");
    expect(cutElsewhereNote({ env: env() }, dir, "hotfix/3-z", RULES, targetFor({ env: env() }, dir, "hotfix/3-z", RULES, "r"))).toBe("");
    // no rule (defaultTarget, or a derived target): never a note
    expect(cutElsewhereNote({ env: env() }, dir, "hotfix/3-z", {}, { target: "staging" })).toBe("");
  });

  it("a tie goes to the rule's target and is never a question: no note", () => {
    const { dir } = makeRepo();
    sh(dir, ["push", "origin", "main:refs/heads/staging"]);
    sh(dir, ["fetch", "origin"]);
    sh(dir, ["switch", "-c", "hotfix/4-t"]);
    commit(dir, "c.txt", "hotfix");
    sh(dir, ["reflog", "expire", "--expire=now", "--all"]);
    // main and staging are equally close and the branch itself says nothing: staging would win without the rule
    expect(deriveTarget({ env: env() }, dir, "hotfix/4-t", { branches: { protected: ["staging"] } })?.target).toBe("staging");
    expect(deriveTarget({ env: env() }, dir, "hotfix/4-t", { branches: { protected: ["staging"] } }, "main")?.target).toBe("main");
    const team = { ...RULES, branches: { ...RULES.branches, protected: ["staging"] } };
    expect(cutElsewhereNote({ env: env() }, dir, "hotfix/4-t", team, targetFor({ env: env() }, dir, "hotfix/4-t", team, "r"))).toBe("");
  });
});

describe("aihub pr create with branches.targets", () => {
  it("targets the rule's branch, says in one note line that the branch was cut elsewhere, and --target wins", async () => {
    const dir = flow();
    sh(dir, ["switch", "-c", "feature/csv", "origin/main"]);
    commit(dir, "c.txt", "add csv");
    const a = ctxFor(dir, fakeFetch([]).fn);
    expect(await main(["pr", "create", "--dry-run", "--summary-text", "Adds CSV"], a.ctx)).toBe(0);
    expect(a.lines[0].split("\n")[0]).toMatch(/^dry-run: 'Adds CSV' feature\/csv -> staging \(/);
    expect(a.lines[0]).not.toContain("derived from the branch point");
    expect(a.lines.filter((l) => l.startsWith("note: "))).toEqual([
      'note: feature/csv was cut from main, but team.yaml branches.targets sends "feature/*" to staging: the pull request goes to staging (another target for this one call: --target <branch>)',
    ]);
    // --json: the same text as a field, no extra line
    const j = ctxFor(dir, fakeFetch([]).fn);
    expect(await main(["pr", "create", "--dry-run", "--json", "--summary-text", "Adds CSV"], j.ctx)).toBe(0);
    expect(JSON.parse(j.lines[0])).toMatchObject({ target: "staging", note: expect.stringContaining("feature/csv was cut from main") });
    expect(j.lines.filter((l) => l.startsWith("note: "))).toEqual([]);
    // the user's --target wins over the rule, without a note
    const t = ctxFor(dir, fakeFetch([]).fn);
    expect(await main(["pr", "create", "--dry-run", "--target", "main", "--summary-text", "Adds CSV"], t.ctx)).toBe(0);
    expect(t.lines[0]).toContain("feature/csv -> main");
    expect(t.lines.join("\n")).not.toContain("note: ");
    // a hotfix from main goes to main, a feature from staging to staging: no note
    sh(dir, ["switch", "-c", "hotfix/fix", "origin/main"]);
    commit(dir, "h.txt", "hotfix");
    const h = ctxFor(dir, fakeFetch([]).fn);
    expect(await main(["pr", "create", "--dry-run", "--summary-text", "Fix"], h.ctx)).toBe(0);
    expect(h.lines[0]).toContain("hotfix/fix -> main");
    expect(h.lines.join("\n")).not.toContain("note: ");
    sh(dir, ["switch", "-c", "feature/ok", "origin/staging"]);
    commit(dir, "o.txt", "feature");
    const o = ctxFor(dir, fakeFetch([]).fn);
    expect(await main(["pr", "create", "--dry-run", "--summary-text", "Ok"], o.ctx)).toBe(0);
    expect(o.lines[0]).toContain("feature/ok -> staging");
    expect(o.lines.join("\n")).not.toContain("note: ");
  });
});

describe("aihub pr create without team.yaml", () => {
  it("targets the branch point and says so; a tie stops with exit code 3 before anything is pushed", async () => {
    const dir = world();
    sh(dir, ["switch", "develop"]);
    sh(dir, ["switch", "-c", "feature/csv"]);
    commit(dir, "c.txt", "add csv");
    const { ctx, lines } = ctxFor(dir, fakeFetch([]).fn);
    expect(await main(["pr", "create", "--dry-run", "--summary-text", "Adds CSV"], ctx)).toBe(0);
    // the title is the summary (what the PR does), no longer the first commit
    expect(lines[0].split("\n")[0]).toMatch(/^dry-run: 'Adds CSV' feature\/csv -> develop \(.*target: develop \(derived from the branch point\)\)$/);

    const t = makeRepo().dir;
    sh(t, ["push", "origin", "main:refs/heads/develop"]);
    sh(t, ["fetch", "origin"]);
    write(t, ".agents/skills/_shared/references/team.yaml", "branches:\n  protected: [develop]\n");
    sh(t, ["switch", "-c", "feature/tie"]);
    commit(t, "c.txt", "tie");
    sh(t, ["reflog", "expire", "--expire=now", "--all"]);
    const f = fakeFetch([]);
    const b = ctxFor(t, f.fn);
    expect(await main(["pr", "create", "--summary-text", "x"], b.ctx)).toBe(MISSING_SETTING_EXIT);
    expect(b.errs.join("\n")).toContain("aihub team set repositories[0].defaultTarget");
    expect(f.calls.filter((c) => c.method !== "GET")).toEqual([]);
    expect(sh(t, ["ls-remote", "--heads", "origin", "feature/tie"])).toBe("");
    // the answer works without a team.yaml: team set writes the proposal first, then the PR targets the answer
    const set = ctxFor(t, fakeFetch([]).fn);
    set.ctx.tokenCache = join(set.ctx.env.AIHUB_HOME!, "no-token");
    rmSync(join(t, ".agents"), { recursive: true, force: true });
    expect(await main(["team", "set", "repositories[0].defaultTarget", "develop"], set.ctx)).toBe(0);
    const after = ctxFor(t, fakeFetch([]).fn);
    expect(await main(["pr", "create", "--dry-run", "--summary-text", "x"], after.ctx)).toBe(0);
    expect(after.lines[0]).toContain("feature/tie -> develop");
    expect(after.lines[0]).not.toContain("derived from the branch point");
    // --target overrules the derivation
    const c = ctxFor(t, fakeFetch([]).fn);
    expect(await main(["pr", "create", "--dry-run", "--target", "develop", "--summary-text", "x"], c.ctx)).toBe(0);
    expect(c.lines[0]).toContain("feature/tie -> develop");
  });
});
