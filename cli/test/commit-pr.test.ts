import { chmodSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main, commands } from "../src/router.js";
import { ctxFor, fakeFetch, makeRepo, sh, write, type Route } from "./helpers.js";

// the fast path "fix it quickly and make a PR": one aihub call from a fix on the target branch to a filled pull request
const BLOCK = "Release metadata (required for feature/* -> staging)";
const STAGING = `## ${BLOCK}\n- Change type: <feature | bugfix | hotfix | config>\n- Release summary: <one sentence>\n- Required user actions: None|<...>\n`;
const PR_BASE = "/ferron-org/test-project/_apis/git/repositories/test-repo/pullrequests";
const TEAM = 'language: nl\nbranches:\n  protected: [main, staging]\nrepositories:\n  - name: test-repo\n    defaultTarget: staging\ntests:\n  command: "node rec.js pytest {tests}"\n';

function setup() {
  const { dir, bare } = makeRepo();
  sh(dir, ["config", "user.name", "Test"]);
  sh(dir, ["config", "user.email", "test@example.invalid"]);
  write(dir, ".azuredevops/pull_request_template.md", "## Samenvatting\n\n## Tests\n");
  write(dir, ".azuredevops/pull_request_template/branches/staging.md", STAGING);
  write(dir, ".agents/skills/_shared/references/team.yaml", TEAM);
  write(dir, "rec.js", "require('fs').appendFileSync('.git/ran-tests.txt', process.argv.slice(3).join(' ') + '\\n');\n");
  write(dir, "src/export.py", "def per_day(rows):\n    return rows\n\n\ndef total(rows):\n    return len(rows)\n");
  write(dir, "tests/test_export.py", "from src.export import per_day, total\n\n\ndef test_per_day():\n    assert per_day([]) == []\n\n\ndef test_total():\n    assert total([1]) == 1\n");
  // a pre-push hook that would run the whole suite: aihub runs the changed tests and skips only that hook
  write(dir, ".pre-commit-config.yaml", "repos:\n  - repo: local\n    hooks:\n      - id: unit-tests\n        entry: make test\n        language: system\n        pass_filenames: false\n        stages: [pre-push]\n");
  sh(dir, ["add", "."]);
  sh(dir, ["commit", "-m", "chore: base"]);
  sh(dir, ["push", "origin", "main"]);
  sh(dir, ["checkout", "-b", "staging"]);
  sh(dir, ["push", "origin", "staging"]);
  sh(dir, ["fetch", "origin"]);
  write(dir, ".git/hooks/pre-push", '#!/bin/sh\ncase ",$SKIP," in *,unit-tests,*) exit 0;; esac\necho suite >> .git/ran-hooks.txt\nexit 0\n');
  chmodSync(join(dir, ".git", "hooks", "pre-push"), 0o755);
  return { dir, bare };
}

const routes = (posted: any[], existing?: any): Route[] => [
  { match: new RegExp(PR_BASE + "\\?.*searchCriteria"), respond: () => ({ body: { value: existing ? [existing] : [] } }) },
  { method: "POST", match: new RegExp(PR_BASE + "\\?"), respond: (c) => (posted.push(c.body), { body: { pullRequestId: 43 } }) },
  { method: "PATCH", match: new RegExp(PR_BASE + "/\\d+"), respond: (c) => (posted.push({ patch: c.body }), { body: {} }) },
  { match: /repositories\/test-repo\?/, respond: () => ({ body: { id: "repo-1", project: { id: "proj-1" } } }) },
];

describe("aihub commit --pr: from a fix to a filled PR in one call", { timeout: 60_000 }, () => {
  it("on staging: a feature branch, only the touched test, the suite hook skipped, the PR filled with the release level; one line back", async () => {
    const { dir, bare } = setup();
    write(dir, "src/export.py", "def per_day(rows):\n    return [r for r in rows if r]\n\n\ndef total(rows):\n    return len(rows)\n");
    const posted: any[] = [];
    const { ctx, lines, errs } = ctxFor(dir, fakeFetch(routes(posted)).fn);
    const code = await main(["commit", "--pr", "--subject", "lege rijen overslaan", "--summary-text", "Een export per dag slaat lege rijen over."], ctx, commands);
    expect(errs).toEqual([]);
    expect(code).toBe(0);
    const out = lines.join("\n");
    expect(out).toContain("on staging: made feature/lege-rijen-overslaan for this fix (PR to staging)");
    // only the test that names the changed function, never the suite
    expect(readFileSync(join(dir, ".git", "ran-tests.txt"), "utf8").trim()).toBe("tests/test_export.py::test_per_day");
    expect(sh(dir, ["branch", "--show-current"])).toBe("feature/lege-rijen-overslaan");
    expect(sh(bare, ["log", "-1", "--format=%s", "feature/lege-rijen-overslaan"])).toBe("fix(src): lege rijen overslaan");
    expect(() => readFileSync(join(dir, ".git", "ran-hooks.txt"), "utf8")).toThrow();
    const pr = posted.find((p) => p.sourceRefName);
    expect(pr.targetRefName).toBe("refs/heads/staging");
    expect(pr.title).toMatch(/^\[Release patch\] /);
    expect(pr.description).toContain("Een export per dag slaat lege rijen over.");
    expect(pr.description).toContain("- Change type: bugfix");
    expect(pr.description).not.toContain("<one sentence>");
    // the last line: link, what was tested, what not
    const last = lines[lines.length - 1];
    expect(last).toMatch(/^PR !43 created: https:\/\/dev\.azure\.com\/.+\/pullrequest\/43 \| tested: 1 test\(s\) of the changed files \(test_export\.py::test_per_day\): .+ \| not tested: the whole suite \(CI runs it\)/);
  });

  it("on a feature branch with an open PR: commits there and updates that PR; no test touched is said honestly", async () => {
    const { dir } = setup();
    sh(dir, ["checkout", "-b", "feature/readme"]);
    write(dir, "README.md", "# export\n");
    const posted: any[] = [];
    const existing = { pullRequestId: 50, title: "[Release patch] Readme", sourceRefName: "refs/heads/feature/readme", targetRefName: "refs/heads/staging", status: "active" };
    const { ctx, lines, errs } = ctxFor(dir, fakeFetch(routes(posted, existing)).fn);
    expect(await main(["commit", "--pr", "--subject", "readme", "--type", "docs"], ctx, commands)).toBe(0);
    expect(errs).toEqual([]);
    expect(lines.join("\n")).not.toContain("made feature/");
    expect(posted.some((p) => p.sourceRefName)).toBe(false);
    expect(posted.find((p) => p.patch)?.patch.description).toBeTruthy();
    expect(lines[lines.length - 1]).toMatch(/^PR !50 updated: .+ \| tested: none: no test touches the changed files \| not tested: /);
  });
});

describe("aihub commit --pr: a push without a sign-in", { timeout: 60_000 }, () => {
  it("is no hook failure: the commit stays, one line says to sign in and gives the same --pr command again", async () => {
    const { dir } = setup();
    // a remote that asks for a password git cannot give here
    write(dir, ".git/hooks/pre-push", '#!/bin/sh\necho "fatal: could not read Password for \'https://dev.azure.com/x\': terminal prompts disabled" >&2\nexit 1\n');
    chmodSync(join(dir, ".git", "hooks", "pre-push"), 0o755);
    write(dir, "src/export.py", "def per_day(rows):\n    return list(rows)\n\n\ndef total(rows):\n    return len(rows)\n");
    const { ctx, errs } = ctxFor(dir, fakeFetch(routes([])).fn);
    expect(await main(["commit", "--pr", "per dag als lijst"], ctx, commands)).toBe(1);
    const said = errs.join("\n");
    expect(said).toContain("git has no sign-in for origin here: sign in once");
    expect(said).toContain('aihub commit --type fix --subject "per dag als lijst" --pr');
    expect(said).not.toContain("hook stopped it");
  });
});
