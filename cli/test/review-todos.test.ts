import { describe, expect, it } from "vitest";
import { main } from "../src/router.js";
import { ctxFor, fakeFetch, makeRepo, sh, type Route } from "./helpers.js";

/** Without a to-do list the threads are named in one line; on a list the user asked for they are points a reply closes or parks. */
describe("review threads and the to-do list", () => {
  it("no list: status and wait name the open threads, nothing is kept; a list the user asked for: status adds them in the reviewer's words, a reply resolves one and parks the question", async () => {
    const { dir } = makeRepo();
    sh(dir, ["checkout", "-b", "feature/7-csv"]);
    const pr = { pullRequestId: 5, title: "7 CSV", status: "active", isDraft: false, sourceRefName: "refs/heads/feature/7-csv", targetRefName: "refs/heads/main" };
    const fix = { id: 11, status: "active", threadContext: { filePath: "/src/export.py", rightFileStart: { line: 12 } }, comments: [{ id: 1, author: { displayName: "Anna Test" }, content: "Gebruik ; als scheidingsteken." }] };
    const ask = { id: 12, status: "active", comments: [{ id: 1, author: { displayName: "Ben Test" }, content: "Waarom geen kopregel?" }] };
    let threads: unknown[] = [fix, ask, { id: 13, status: "fixed", comments: [{ id: 1, author: { displayName: "Anna Test" }, content: "Typo" }] }];
    const posted: string[] = [];
    const routes: Route[] = [
      { match: /_apis\/wit\/workitems\/7\?/, respond: () => ({ body: { id: 7, fields: { "System.Title": "CSV export", "System.State": "Active" } } }) },
      { match: /pullrequests\?.*searchCriteria/, respond: () => ({ body: { value: [pr] } }) },
      { method: "POST", match: /pullrequests\/5\/threads\/\d+\/comments/, respond: (c) => (posted.push(`post ${c.url}`), { body: { id: 2 } }) },
      { method: "PATCH", match: /pullrequests\/5\/threads\/\d+/, respond: (c) => (posted.push(`patch ${c.url}`), { body: {} }) },
      { match: /pullrequests\/5\/threads/, respond: () => ({ body: { value: threads } }) },
      { match: /pullrequests\/5\?/, respond: () => ({ body: pr }) },
      { match: /build\/builds\?/, respond: () => ({ body: { value: [] } }) },
    ];
    const { ctx, lines } = ctxFor(dir, fakeFetch(routes).fn);
    const run = async (argv: string[]) => {
      lines.length = 0;
      expect(await main(argv, ctx)).toBe(0);
      return lines.join("\n");
    };

    // a chat without a list: the status's own next step names the threads, and nothing is written
    ctx.env = { ...ctx.env, OPENCODE_SESSION_ID: "ses_1" };
    const plain = await run(["status"]);
    expect(plain).toContain("Open threads: 2");
    expect(plain).toContain("process 2 open review thread(s) (aihub comments get): fix, commit, reply and resolve (skill review)");
    expect(plain).not.toContain("to-do");
    expect(await run(["pr", "threads", "--todo"])).toContain("review: 2 open thread(s) on PR !5 (thread 11, 12): aihub comments get, then fix, commit, reply and resolve them without asking (skill review).");
    expect(await run(["todo", "list"])).toMatch(/^to-do: off/);

    // the user asked for a list in this chat: from now on the threads are points
    await run(["todo", "add", "verwerk de review van PR 5"]);
    await run(["todo", "done", "1"]);
    const status = await run(["status"]);
    expect(status).toContain("Open threads: 2");
    expect(status).toMatch(/review: 2 open thread\(s\) of PR !5 are to-do point\(s\) 2, 3 .*without asking/);
    const list = await run(["todo", "list"]);
    expect(list).toContain("[ ] 2 review PR !5 thread 11 /src/export.py:12: Anna Test: Gebruik ; als scheidingsteken.");
    expect(list).toContain("[ ] 3 review PR !5 thread 12 (general): Ben Test: Waarom geen kopregel?");
    expect(list).not.toContain("Typo");
    // the same threads again: nothing new, nothing twice
    expect(await run(["status"])).not.toContain("review:");

    // the fix is resolved with what changed; the question is answered and stays open
    await run(["comments", "reply", "--pr", "5", "--reply", "11:fixed:Scheidingsteken is nu ; (commit abc1234)", "--reply", "12::Kopregel komt uit de template; zal ik hem toevoegen?"]);
    expect(posted.filter((p) => p.startsWith("patch")).length).toBe(1);
    const todo = await run(["todo", "list"]);
    expect(todo).toContain("[x] 2 review PR !5 thread 11");
    expect(todo).toMatch(/\[\?\] 3 review PR !5 thread 12 .* - waits: answered, waits for the reviewer: Kopregel komt uit de template/);

    threads = [{ ...fix, status: "fixed", comments: [...fix.comments, { id: 2, author: { displayName: "Agent" }, content: "Scheidingsteken is nu ;" }] }, { ...ask, comments: [...ask.comments, { id: 2, author: { displayName: "Agent" }, content: "Kopregel komt uit de template" }] }];
    const shown = await run(["pr", "threads", "--todo"]);
    expect(shown).toContain("PR !5: 1 open review thread(s), 1 resolved");
    expect(shown).toContain("[11] fixed /src/export.py:12 Anna Test: Gebruik ; als scheidingsteken. -> point 2 done: fixed: Scheidingsteken is nu ; (commit abc1234)");
    expect(shown).toContain("[12] active (general) Ben Test: Waarom geen kopregel? -> point 3 waiting: answered");

    // the reviewer answers the question: the point is open again with the new words
    threads = [threads[0], { ...ask, comments: [...(threads[1] as typeof ask).comments, { id: 3, author: { displayName: "Ben Test" }, content: "Ja, graag toevoegen." }] }];
    expect(await run(["status"])).toMatch(/review: new reply on PR !5 3/);
    expect(await run(["todo", "list"])).toContain("[ ] 3 review PR !5 thread 12 (general): Ben Test: Waarom geen kopregel? - new reply, Ben Test: Ja, graag toevoegen.");
  });
});
