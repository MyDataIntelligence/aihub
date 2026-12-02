import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/router.js";
import { ctxFor, fakeFetch, makeRepo, sh, type Route } from "./helpers.js";

/** SonarCloud comments in a PR become to-do points; a false positive is never closed silently; frequent rules reach the guidelines. */
describe("Sonar comments in a pull request", () => {
  it("recognises the bot, makes points, names the gate, keeps a false positive open, remembers a declined rule and learns the rules", async () => {
    const { dir } = makeRepo();
    sh(dir, ["checkout", "-b", "feature/7-csv"]);
    const link = (key: string, pr = 5) => `https://sonarcloud.io/project/issues?id=ferron-test_test-project&pullRequest=${pr}&issues=${key}&open=${key}`;
    // the bot's issue comment: badges, the message, a link (no rule id), posted by the service connection's identity
    const dup = { id: 21, status: "active", threadContext: { filePath: "/src/export.py", rightFileStart: { line: 12 } }, comments: [{ id: 1, author: { displayName: "SonarCloud" }, content: `![](https://sonarcloud.io/images/rules/CODE_SMELL.png) ![](https://sonarcloud.io/images/severity/MAJOR.png) Define a constant instead of duplicating this literal "orders.csv" 3 times. [See it in SonarCloud](${link("AYdup")})` }] };
    // recognised by its form only (rule id, severity, link), whatever the author's name
    const todoRule = { id: 22, status: "active", threadContext: { filePath: "/src/load.py", rightFileStart: { line: 4 } }, comments: [{ id: 1, author: { displayName: "Build Service" }, content: `**Code smell** • **INFO** • python:S1135 Complete the task associated to this "TODO" comment. [See it](${link("AYtodo")})` }] };
    const gate = { id: 23, status: "active", comments: [{ id: 1, author: { displayName: "SonarCloud" }, content: "Quality Gate failed: 2 New issues, 0.0% Coverage on New Code. [See analysis details on SonarCloud](https://sonarcloud.io/dashboard?id=ferron-test_test-project&pullRequest=5)" }] };
    const person = { id: 24, status: "active", comments: [{ id: 1, author: { displayName: "Anna Test" }, content: "Graag een docstring." }] };
    const pr5 = { pullRequestId: 5, title: "7 CSV", status: "active", isDraft: false, sourceRefName: "refs/heads/feature/7-csv", targetRefName: "refs/heads/main" };
    let threads: unknown[] = [dup, todoRule, gate, person];
    const writes: string[] = [];
    const sonarApi: string[] = [];
    const routes: Route[] = [
      { match: /sonarcloud\.io\/api\/issues\/search/, respond: (c) => (sonarApi.push(c.url), { body: { issues: [{ key: "AYdup", rule: "python:S1192", severity: "MAJOR", message: 'Define a constant instead of duplicating this literal "orders.csv" 3 times.', component: "ferron-test_test-project:src/export.py", line: 12 }] } }) },
      { match: /_apis\/wit\/workitems\/7\?/, respond: () => ({ body: { id: 7, fields: { "System.Title": "CSV export", "System.State": "Active" } } }) },
      { match: /pullrequests\?.*(%24|\$)top=10/,respond: () => ({ body: { value: [{ pullRequestId: 5 }, { pullRequestId: 3 }] } }) },
      { match: /pullrequests\?.*searchCriteria/, respond: () => ({ body: { value: [pr5] } }) },
      { method: "POST", match: /pullrequests\/5\/threads\/\d+\/comments/, respond: (c) => (writes.push(`reply ${c.url.match(/threads\/(\d+)/)![1]}`), { body: { id: 2 } }) },
      { method: "PATCH", match: /pullrequests\/5\/threads\/\d+/, respond: (c) => (writes.push(`status ${c.url.match(/threads\/(\d+)/)![1]} ${(c.body as { status: string }).status}`), { body: {} }) },
      { match: /pullrequests\/5\/threads/, respond: () => ({ body: { value: threads } }) },
      { match: /pullrequests\/3\/threads/, respond: () => ({ body: { value: [{ ...dup, id: 31, comments: [{ ...dup.comments[0], content: dup.comments[0].content.replace(/AYdup/g, "AYold") }] }] } }) },
      { match: /pullrequests\/5\?/, respond: () => ({ body: pr5 }) },
      { match: /build\/builds\?/, respond: () => ({ body: { value: [] } }) },
    ];
    const { ctx, lines } = ctxFor(dir, fakeFetch(routes).fn);
    const run = async (argv: string[]) => {
      lines.length = 0;
      expect(await main(argv, ctx)).toBe(0);
      return lines.join("\n");
    };

    // aihub status: two Sonar points with rule, severity and link; the gate named, not a point; the person's thread as before
    const status = await run(["status"]);
    expect(status).toMatch(/sonar: 2 Sonar finding\(s\) of PR !5 are to-do point\(s\) 1, 2\. Without asking: a small fix .*--push.*fixed in <sha>.*A false positive: do not close it; tell the user in one line why/);
    expect(status).toContain("sonar: Quality Gate failed on PR !5");
    expect(status).toMatch(/review: 1 open thread\(s\) of PR !5 are to-do point\(s\) 3 /);
    const list = await run(["todo", "list"]);
    expect(list).toContain('[ ] 1 sonar PR !5 thread 21 /src/export.py:12: python:S1192 MAJOR: Define a constant instead of duplicating this literal "orders.csv" 3 times.');
    expect(list).toContain("[ ] 2 sonar PR !5 thread 22 /src/load.py:4: python:S1135 INFO:");
    expect(list).not.toContain("Quality Gate");

    // the agent fixes the duplicate and resolves it; the TODO finding it judges a false positive: answered, left open
    await run(["comments", "reply", "--pr", "5", "--reply", "21:fixed:fixed in abc1234: EXPORT_FILE constant", "--reply", "22::False positive: the TODO names work item 12. Close it as won't fix?"]);
    expect(writes).toEqual(["reply 21", "status 21 fixed", "reply 22"]);
    const after = await run(["todo", "list"]);
    expect(after).toContain("[x] 1 sonar PR !5 thread 21");
    expect(after).toMatch(/\[\?\] 2 sonar PR !5 thread 22 .*waits: answered/);

    // the user says: won't fix; aihub remembers the reason for that rule
    await run(["comments", "reply", "--pr", "5", "--reply", "22:wontFix:the TODO names its work item"]);
    // a new finding of that rule later: the agent is told the earlier decision instead of a fix
    threads = [{ ...dup, status: "fixed" }, { ...todoRule, status: "wontFix" }, gate, person, { ...todoRule, id: 25, threadContext: { filePath: "/src/other.py", rightFileStart: { line: 9 } } }];
    const again = await run(["status"]);
    expect(again).toContain('sonar: point 4 (python:S1135): the user declined this rule before (the TODO names its work item): aihub comments reply --pr 5 --reply "25:wontFix:the TODO names its work item"');
    expect(again).not.toMatch(/Sonar finding\(s\) of PR !5 are to-do point\(s\) 4/);

    // learning: the duplicate-literal rule came back in PR 3 too, so it reaches the guidelines of Python files
    expect(await run(["sonar", "learn", "--prs", "10"])).toMatch(/2x python:S1192: A string literal used 3 or more times becomes one named constant/);
    writeFileSync(join(dir, "export.py"), "x = 1\n");
    const g = await run(["guidelines", "show", "--paths", "export.py"]);
    expect(g).toContain("[aihub:sonar-python]");
    expect(g).toContain("A string literal used 3 or more times becomes one named constant. (Sonar python:S1192, 2x in earlier PRs)");
    // a declined rule is no guideline
    expect(g).not.toContain("S1135");

    // without a token: only the threads; with one: the SonarCloud API for this PR (project key from the bot's link)
    expect(await run(["sonar", "issues", "--pr", "5"])).toContain("only the PR threads (set AIHUB_SONAR_TOKEN");
    expect(sonarApi).toEqual([]);
    ctx.env.AIHUB_SONAR_TOKEN = "synthetic-sonar-token";
    const api = await run(["sonar", "issues", "--pr", "5"]);
    expect(sonarApi[0]).toContain("componentKeys=ferron-test_test-project&pullRequest=5&resolved=false");
    expect(api).toContain("SonarCloud (ferron-test_test-project): 1 open issue(s)");
    expect(api).toContain("python:S1192 MAJOR src/export.py:12 Define a constant");
  });
});
