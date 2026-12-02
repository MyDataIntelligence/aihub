import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Ctx } from "../src/lib/context.js";
import { compact, errorsDir, fingerprint, learn, readIndex, readSummary, recordErrors, renderFaq, settingsOf, teamFiles, updateIndex, type ErrorEntry, type TeamEntry } from "../src/lib/workErrors.js";
import { commands, main } from "../src/router.js";
import { fakeFetch, sh, type Route } from "./helpers.js";

// Functional tests of the work error log: what the user sees when a pipeline, a Robot test or a team's known error comes by.
// Every test works in one temporary folder that is removed afterwards.

const NOW = Date.parse("2026-12-01T10:00:00Z");
const DAY = 86_400_000;
const bases: string[] = [];

afterEach(() => {
  for (const b of bases.splice(0)) rmSync(b, { recursive: true, force: true, maxRetries: 3 });
});

function world(routes: Route[] = []) {
  const base = mkdtempSync(join(tmpdir(), "aihub-errlog-"));
  bases.push(base);
  const cwd = join(base, "work");
  mkdirSync(cwd);
  const f = fakeFetch(routes);
  const lines: string[] = [];
  const errs: string[] = [];
  const env: NodeJS.ProcessEnv = { AIHUB_ADO_PAT: "synthetic-pat", AIHUB_ADO_ORG: "ferron-org", AIHUB_HOME: join(base, "home"), AIHUB_CONFIG_HOME: join(base, "config"), AIHUB_REPEAT_FILE: join(base, "repeat.json") };
  const ctx: Ctx = { cwd, env, fetch: f.fn, out: (l) => lines.push(l), err: (l) => errs.push(l), sleep: async () => {}, now: () => NOW };
  const run = async (...argv: string[]) => {
    lines.length = 0;
    errs.length = 0;
    const code = await main(argv, ctx, commands);
    return { code, out: lines.join("\n"), err: errs.join("\n") };
  };
  return { base, cwd, env, ctx, run, calls: f.calls };
}

const link = (run: number) => `https://dev.azure.com/ferron-org/test-project/_build/results?buildId=${run}`;

/** Failed runs of a synthetic pipeline; each run id has its own log text. */
const pipelineRoutes = (logs: Record<number, string>): Route[] => [
  { match: /_apis\/build\/builds\/\d+\/timeline/, respond: () => ({ body: { records: [{ id: "t1", type: "Task", name: "Run tests", result: "failed", order: 1, log: { id: 9 } }] } }) },
  { match: /_apis\/build\/builds\/\d+\/logs\/9/, respond: (c) => ({ text: logs[Number(/builds\/(\d+)\//.exec(c.url)![1])] }) },
  { match: /_apis\/build\/builds\/\d+\?/, respond: (c) => ({ body: { id: Number(/builds\/(\d+)\?/.exec(c.url)![1]), status: "completed", result: "failed", sourceBranch: "refs/heads/feature/12-orders", definition: { id: 7, name: "ci" } } }) },
  { match: /_apis\/build\/builds\?/, respond: () => ({ body: { value: [] } }) },
];

// the same error on two days: another date, agent folder, table suffix and line number
const LOG_1 = "2026-12-01T09:58:00.000Z collected 4 items\n2026-12-01T09:58:01.000Z ##[error]KeyError: 'orders_20261201' in /home/vsts/work/1/s/jobs/load.py line 41\n2026-12-01T09:58:02.000Z ##[error]Bash exited with code '1'.";
const LOG_2 = "2026-12-02T07:10:00.000Z collected 4 items\n2026-12-02T07:10:01.000Z ##[error]KeyError: 'orders_20261202' in /home/vsts/work/7/s/jobs/load.py line 43\n2026-12-02T07:10:02.000Z ##[error]Bash exited with code '1'.";
const LOG_3 = LOG_2.replace("20261202", "20261203");

describe("a failed pipeline run is logged and recognised the next time", () => {
  it("logs the error on this PC, says 'seen before' on the next run, and the known cause and fix after errors learn", async () => {
    const w = world(pipelineRoutes({ 501: LOG_1, 502: LOG_2, 503: LOG_3 }));

    // the first time: logged, nothing extra to read
    let r = await w.run("pipeline", "logs", "--failed", "--run", link(501));
    expect(r.code).toBe(0);
    expect(r.out).toContain("error (quote it as is): KeyError: 'orders_20261201'");
    expect(r.out).not.toMatch(/seen before|known error/);
    const list = JSON.parse((await w.run("errors", "list", "--json")).out);
    expect(list.total).toBe(1);
    expect(list.errors[0]).toMatchObject({ source: "pipeline", count: 1, status: "new", branch: "feature/12-orders", story: 12 });
    const id: string = list.errors[0].id;
    // the generic "exited with code 1" is no error of its own
    expect(readdirSync(errorsDir(w.env)).sort()).toEqual(["2026-12.jsonl", "index.json"]);
    expect(readFileSync(join(errorsDir(w.env), "2026-12.jsonl"), "utf8").trim().split("\n")).toHaveLength(1);

    // the same failed run read again counts once
    await w.run("pipeline", "logs", "--failed", "--run", link(501));
    expect(JSON.parse((await w.run("errors", "show", id, "--json")).out).count).toBe(1);

    // another run with the same error (other date, folder, table suffix, line): one line under it
    r = await w.run("pipeline", "logs", "--failed", "--run", link(502));
    expect(r.out).toContain(`seen before [${id}]: 2x since 2026-12-01, no fix written down yet`);
    expect(r.out).toContain(`aihub errors learn ${id}`);

    // the fix is written down (a draft on this PC), without an id: the error logged last
    r = await w.run("errors", "learn", "--cause", "The load job reads the table of today before the copy job made it.", "--fix", "Run the copy job first, or let load.py wait for it.", "--link", "https://dev.azure.com/ferron-org/test-project/_git/test-repo/pullrequest/9");
    expect(r.code).toBe(0);
    expect(r.out).toContain(`written down for error ${id}`);
    expect(r.out).toContain("only when the user says so");

    // the next run: cause and fix at once, also as JSON
    r = await w.run("pipeline", "logs", "--failed", "--run", link(503));
    expect(r.out).toContain(`known error [${id}, your draft]: The load job reads the table of today before the copy job made it. Fix: Run the copy job first, or let load.py wait for it. (see https://dev.azure.com/ferron-org/test-project/_git/test-repo/pullrequest/9)`);
    const json = JSON.parse((await w.run("pipeline", "logs", "--failed", "--run", link(503), "--json")).out);
    expect(json.known[0]).toContain("known error");

    // found again by its words, shown with everything that is known
    expect((await w.run("errors", "search", "keyerror orders")).out).toContain(id);
    const shown = (await w.run("errors", "show", id)).out;
    expect(shown).toContain("seen: 3x, first 2026-12-01");
    expect(shown).toContain("links: https://dev.azure.com/ferron-org/test-project/_git/test-repo/pullrequest/9, AB#12");
    expect(w.calls.every((c) => c.method === "GET")).toBe(true); // nothing left this PC
  });

  it("never logs an error of aihub itself, a generic line or a secret", async () => {
    const w = world(pipelineRoutes({}));
    // aihub's own failure: a usage error
    const r = await w.run("pipeline", "logs");
    expect(r.code).not.toBe(0);
    expect(existsSync(errorsDir(w.env))).toBe(false);
    expect(recordErrors(w.env, [{ source: "pipeline", message: "aihub: unknown command 'pipline'" }, { source: "pipeline", message: "Bash exited with code '1'." }, { source: "pytest", message: "Error" }], NOW)).toEqual([]);
    expect(existsSync(errorsDir(w.env))).toBe(false);
    // a secret in an error line never reaches the log
    recordErrors(w.env, [{ source: "notebook", message: "Login failed for user loader; password=Synthetic-Pw-123; server sql-test" }], NOW);
    const raw = readFileSync(join(errorsDir(w.env), "2026-12.jsonl"), "utf8") + readFileSync(join(errorsDir(w.env), "index.json"), "utf8");
    expect(raw).not.toContain("Synthetic-Pw-123");
    expect(raw).toContain("password=<redacted>");
    // switched off: nothing is written
    const off = world();
    expect(recordErrors({ ...off.env, AIHUB_ERROR_LOG: "off" }, [{ source: "dbt", message: "Database Error in model orders: relation missing" }], NOW)).toEqual([]);
    expect(existsSync(errorsDir(off.env))).toBe(false);
  });

  it("a failing Robot test of a run is logged with its message and recognised in the next run", async () => {
    const w = world([
      { match: /_apis\/test\/runs\?/i, respond: () => ({ body: { value: [{ id: 1, totalTests: 2, passedTests: 1 }] } }) },
      { match: /_apis\/test\/Runs\/1\/results/i, respond: () => ({ body: { value: [{ testCaseTitle: "Orders are loaded", errorMessage: "Table 'dbo.orders_load' was not found in lakehouse lh_test after 120 seconds" }] } }) },
    ]);
    sh(w.cwd, ["init", "-b", "main"]);
    sh(w.cwd, ["config", "remote.origin.url", "https://dev.azure.com/ferron-org/test-project/_git/test-repo"]);
    let r = await w.run("robot", "logs", "--run", "601");
    expect(r.out).toContain("FAIL Orders are loaded: Table 'dbo.orders_load' was not found");
    expect(r.out).not.toContain("seen before");
    r = await w.run("robot", "logs", "--run", "602");
    expect(r.out).toMatch(/seen before \[[0-9a-f]{10}\]: 2x since 2026-12-01/);
    expect(JSON.parse((await w.run("errors", "list", "--source", "robot", "--json")).out).errors[0]).toMatchObject({ source: "robot", count: 2 });
  });
});

describe("the log stays small when it grows", () => {
  it("a raw month older than 90 days becomes counts; an unsolved error not seen for a year leaves the index, a solved one stays", () => {
    const w = world();
    const old = NOW - 400 * DAY;
    recordErrors(w.env, [{ source: "pipeline", message: "ModuleNotFoundError: No module named 'orders_lib'", ref: "run 1" }], old);
    recordErrors(w.env, [{ source: "pipeline", message: "ModuleNotFoundError: No module named 'orders_lib'", ref: "run 2" }], old + DAY);
    recordErrors(w.env, [{ source: "dbt", message: "Database Error in model stg_orders: column order_ts does not exist", ref: "run 3" }], old + DAY);
    const solved = fingerprint("Database Error in model stg_orders: column order_ts does not exist");
    learn(w.env, { id: solved, cause: "The source renamed order_ts.", fix: "Use ordered_at in stg_orders." }, old + DAY);
    const month = new Date(old).toISOString().slice(0, 7);
    expect(existsSync(join(errorsDir(w.env), `${month}.jsonl`))).toBe(true);

    // a year later the next error comes by: the write summarises the old month, once
    const noted = recordErrors(w.env, [{ source: "pipeline", message: "TimeoutError: the agent pool test-pool did not answer", ref: "run 9" }], NOW);
    expect(noted).toHaveLength(1);
    expect(existsSync(join(errorsDir(w.env), `${month}.jsonl`))).toBe(false);
    const months = readSummary(w.env);
    expect(months[month].total).toBe(3);
    expect(months[month].bySource).toEqual({ pipeline: 2, dbt: 1 });
    const index = readIndex(w.env);
    expect(Object.keys(index.entries).sort()).toEqual([solved, noted[0].id].sort());
    expect(index.entries[solved]).toMatchObject({ status: "draft", count: 1 });
    // a second pass in the same month does nothing
    expect(updateIndex(w.env, (i) => compact(w.env, i, NOW))).toEqual({ summarised: [], dropped: 0 });
  });
});

// ---- the team repository ---------------------------------------------------------------------------------------------

const HEAD = "a".repeat(40);
const REPO = "/_apis/git/repositories/team-knowledge";
const itemPath = (url: string) => decodeURIComponent(/[?&]path=([^&]+)/.exec(url)?.[1] ?? "").replace(/\+/g, " ");

/** A synthetic team repository in Azure DevOps: its files by path; pushes and pull requests are collected. */
function teamRepoRoutes(files: Record<string, string>, got: { pushes: any[]; prs: any[] }): Route[] {
  return [
    { match: new RegExp(`${REPO}/refs\\?.*filter=heads%2Fmain`), respond: () => ({ body: { value: [{ name: "refs/heads/main", objectId: HEAD }] } }) },
    { match: new RegExp(`${REPO}/refs\\?`), respond: () => ({ body: { value: [] } }) },
    { match: new RegExp(`${REPO}/items\\?`), respond: (c) => (files[itemPath(c.url)] === undefined ? { status: 404, body: { message: "not found" } } : { body: { path: itemPath(c.url), content: files[itemPath(c.url)] } }) },
    { method: "POST", match: new RegExp(`${REPO}/pushes\\?`), respond: (c) => (got.pushes.push(c.body), { body: { commits: [{ commitId: "c".repeat(40) }] } }) },
    { method: "POST", match: new RegExp(`${REPO}/pullrequests\\?`), respond: (c) => (got.prs.push(c.body), { body: { pullRequestId: 31 } }) },
    { match: new RegExp(`${REPO}\\?`), respond: () => ({ body: { id: "r1", defaultBranch: "refs/heads/main" } }) },
  ];
}

const TEAM_NL = "language: nl\nknownErrors:\n  folderInTeamRepository: kennis/fouten\n  faqFileInTeamRepository: docs/FAQ.md\n";

describe("errors approve: only what the user approves goes to the team repository, as one pull request", () => {
  it("proposes the item, the index of its area, the machine index and the FAQ, in the team's language and folders", async () => {
    const got = { pushes: [] as any[], prs: [] as any[] };
    const w = world([...pipelineRoutes({ 501: LOG_1, 502: LOG_2 }), ...teamRepoRoutes({ "/.agents/skills/_shared/references/team.yaml": TEAM_NL }, got)]);
    await w.run("pipeline", "logs", "--failed", "--run", link(501));
    await w.run("pipeline", "logs", "--failed", "--run", link(502));
    const id: string = JSON.parse((await w.run("errors", "list", "--json")).out).errors[0].id;

    // no cause and fix yet: refused with what to do, nothing is sent
    let r = await w.run("errors", "approve", id, "--team-repo", "test-project/team-knowledge");
    expect(r.code).toBe(1);
    expect(r.err).toContain(`aihub errors learn ${id} --cause`);
    // no team repository named or set: a choice, nothing is sent
    await w.run("errors", "learn", id, "--title", "Tabel orders van vandaag ontbreekt", "--when", "Bij de eerste run van de dag.", "--cause", "De laadjob leest de tabel voordat de kopieerjob hem heeft gemaakt.", "--fix", "Draai eerst de kopieerjob.");
    r = await w.run("errors", "approve", id);
    expect(r.code).toBe(1);
    expect(r.err).toContain("aihub team init --team-repo <project>/<repository>");
    expect(got.pushes).toHaveLength(0);

    r = await w.run("errors", "approve", id, "--team-repo", "test-project/team-knowledge");
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain("https://dev.azure.com/ferron-org/test-project/_git/team-knowledge/pullrequest/31");
    expect(r.out).toContain("kennis/fouten/pipeline/tabel-orders-van-vandaag-ontbreekt.md");
    expect(got.pushes).toHaveLength(1);
    const push = got.pushes[0];
    expect(push.refUpdates[0].name).toBe("refs/heads/feature/known-error-tabel-orders-van-vandaag-ontbreekt");
    expect(push.commits[0].parents).toEqual([HEAD]);
    const changed: Record<string, string> = Object.fromEntries(push.commits[0].changes.map((c: any) => [c.item.path, c.newContent.content]));
    expect(push.commits[0].changes.every((c: any) => c.changeType === "add")).toBe(true);
    expect(Object.keys(changed).sort()).toEqual(["/docs/FAQ.md", "/kennis/fouten/index.json", "/kennis/fouten/pipeline/INDEX.md", "/kennis/fouten/pipeline/tabel-orders-van-vandaag-ontbreekt.md"]);
    const item = changed["/kennis/fouten/pipeline/tabel-orders-van-vandaag-ontbreekt.md"];
    for (const h of ["# Tabel orders van vandaag ontbreekt", "## Wanneer", "## Oorzaak", "## Oplossing", "## Gezien", "## Status", "## Links"]) expect(item).toContain(h);
    expect(item).toContain("eerste: 2026-12-01, laatste: 2026-12-01, aantal: 2");
    expect(item).toContain("- AB#12");
    expect(changed["/docs/FAQ.md"]).toContain("# FAQ: bekende fouten");
    expect(changed["/docs/FAQ.md"]).toContain("(kennis/fouten/pipeline/tabel-orders-van-vandaag-ontbreekt.md)");
    expect(changed["/kennis/fouten/pipeline/INDEX.md"]).toContain("| Tabel orders van vandaag ontbreekt |");
    expect(JSON.parse(changed["/kennis/fouten/index.json"]).entries[0]).toMatchObject({ id, area: "pipeline", slug: "tabel-orders-van-vandaag-ontbreekt", count: 2 });
    expect(got.prs[0]).toMatchObject({ sourceRefName: push.refUpdates[0].name, targetRefName: "refs/heads/main", title: "Bekende fout: Tabel orders van vandaag ontbreekt" });
    expect((await w.run("errors", "show", id)).out).toContain("proposed to the team: https://dev.azure.com/ferron-org/test-project/_git/team-knowledge/pullrequest/31");
  });

  it("the index of an area and the FAQ list the most seen error first; an error the team has keeps its file", () => {
    const s = settingsOf({});
    const entry = (id: string, title: string, count: number): TeamEntry => ({ id, source: "pipeline", area: "pipeline", slug: title.toLowerCase().replace(/ /g, "-"), title, error: `${title} failed`, cause: `cause of ${title}`, fix: `fix of ${title}`, first: "2026-11-01", last: "2026-11-20", count, approved: "2026-11-21" });
    const draft = (id: string, title: string, count: number): ErrorEntry => ({ id, source: "pipeline", message: `${title} failed`, first: "2026-11-25T08:00:00Z", last: "2026-12-01T08:00:00Z", count, status: "draft", title, cause: `new cause of ${title}`, fix: `new fix of ${title}` });
    const made = teamFiles([entry("aaaaaaaaaa", "Rare error", 2), entry("bbbbbbbbbb", "Old name", 9)], [draft("cccccccccc", "Common error", 30), draft("bbbbbbbbbb", "New name", 3)], s, false, "2026-12-01");
    const index = made.files["known-errors/pipeline/INDEX.md"];
    expect(index.indexOf("Common error")).toBeLessThan(index.indexOf("New name"));
    expect(index.indexOf("New name")).toBeLessThan(index.indexOf("Rare error"));
    // approved again: the same file, the new text, never fewer sightings than the team counted, the earliest first date
    expect(Object.keys(made.files).sort()).toEqual(["FAQ.md", "known-errors/index.json", "known-errors/pipeline/INDEX.md", "known-errors/pipeline/common-error.md", "known-errors/pipeline/old-name.md"]);
    expect(made.entries.find((e) => e.id === "bbbbbbbbbb")).toMatchObject({ slug: "old-name", title: "New name", count: 9, first: "2026-11-01", cause: "new cause of New name" });
    const faq = renderFaq(made.entries, s, false);
    expect(faq.indexOf("### Common error")).toBeLessThan(faq.indexOf("### New name"));
    expect(faq).toContain("- Fix: new fix of Common error");
  });
});

describe("errors publish --wiki: the FAQ of the team repository onto an existing wiki page", () => {
  const FAQ = "# FAQ: known errors\n\n## pipeline\n\n### Orders table missing\n\n- Fix: Run the copy job first.\n- Seen: 2x ([details](known-errors/pipeline/orders-table-missing.md))\n";
  const routes = (pageExists: boolean, puts: any[]): Route[] => [
    ...teamRepoRoutes({ "/.agents/skills/_shared/references/team.yaml": "language: en\nknownErrors:\n  wikiPage: /Fabric FAQ\n", "/FAQ.md": FAQ, "/known-errors/index.json": JSON.stringify({ version: 1, entries: [{ id: "aaaaaaaaaa", cause: "c", fix: "f" }] }) }, { pushes: [], prs: [] }),
    { match: /_apis\/wiki\/wikis\?/, respond: () => ({ body: { value: [{ id: "w1", name: "test-project.wiki", type: "projectWiki", projectId: "p1", repositoryId: "wr1" }] } }) },
    { match: /_apis\/projects\?/, respond: () => ({ body: { value: [{ id: "p1", name: "test-project" }] } }) },
    { method: "PUT", match: /wikis\/w1\/pages\?/, respond: (c) => (puts.push(c), { body: { path: "/Fabric FAQ" }, headers: { etag: '"e2"' } }) },
    { match: /wikis\/w1\/pages\?/, respond: () => (pageExists ? { body: { path: "/Fabric FAQ", content: "old text" }, headers: { etag: '"e1"' } } : { status: 404, body: { message: "page not found" } }) },
  ];

  it("overwrites the page named in team.yaml with the FAQ; links to the items get the whole address", async () => {
    const puts: any[] = [];
    const w = world(routes(true, puts));
    const r = await w.run("errors", "publish", "--wiki", "--team-repo", "test-project/team-knowledge");
    expect(r.err).toBe("");
    expect(r.out).toContain("FAQ published (1 known error(s)) on /Fabric FAQ of wiki test-project.wiki");
    expect(puts).toHaveLength(1);
    expect(puts[0].headers["If-Match"]).toBe('"e1"');
    expect(puts[0].body.content).toContain("### Orders table missing");
    expect(puts[0].body.content).toContain("](https://dev.azure.com/ferron-org/test-project/_git/team-knowledge?path=/known-errors/pipeline/orders-table-missing.md)");
  });

  it("a page that does not exist is never created: the message says what to do", async () => {
    const puts: any[] = [];
    const w = world(routes(false, puts));
    const r = await w.run("errors", "publish", "--wiki", "/Fabric FAQ", "--team-repo", "test-project/team-knowledge");
    expect(r.code).toBe(1);
    expect(r.err).toContain("wiki page '/Fabric FAQ' does not exist");
    expect(r.err).toContain("aihub never creates this page");
    expect(puts).toHaveLength(0);
  });
});

describe("the team's approved errors are known on a PC that never saw them", () => {
  const TEAM_INDEX = JSON.stringify({ version: 1, entries: [{ id: fingerprint("KeyError: 'orders_1' in /x/load.py line 2"), source: "pipeline", area: "pipeline", slug: "orders-table-missing", title: "Orders table missing", error: "KeyError: 'orders_1' in /x/load.py line 2", cause: "The load job runs before the copy job.", fix: "Run the copy job first.", first: "2026-11-01", last: "2026-11-20", count: 7, links: ["AB#7"], approved: "2026-11-21" }] });

  it("errors sync reads a team repository that is a folder; the first failure shows the team's cause and fix", async () => {
    const w = world(pipelineRoutes({ 501: LOG_1 }));
    mkdirSync(join(w.base, "team", "known-errors"), { recursive: true });
    writeFileSync(join(w.base, "team", "known-errors", "index.json"), TEAM_INDEX, "utf8");
    mkdirSync(w.env.AIHUB_CONFIG_HOME!, { recursive: true });
    writeFileSync(join(w.env.AIHUB_CONFIG_HOME!, "team-source.json"), JSON.stringify({ default: { localPath: join(w.base, "team") } }), "utf8");
    expect((await w.run("errors", "sync")).out).toContain("1 approved error(s) of the team");
    const r = await w.run("pipeline", "logs", "--failed", "--run", link(501));
    expect(r.out).toMatch(/known error \[[0-9a-f]{10}\]: The load job runs before the copy job\. Fix: Run the copy job first\. \(see AB#7\)/);
    expect((await w.run("errors", "list", "--status", "team")).out).toContain("Orders table missing");
  });

  it("with a team repository set on this PC the copy is fetched on a failure, at most once a day", async () => {
    const w = world([...pipelineRoutes({ 501: LOG_1, 502: LOG_2 }), ...teamRepoRoutes({ "/known-errors/index.json": TEAM_INDEX }, { pushes: [], prs: [] })]);
    mkdirSync(w.env.AIHUB_CONFIG_HOME!, { recursive: true });
    writeFileSync(join(w.env.AIHUB_CONFIG_HOME!, "team-source.json"), JSON.stringify({ default: { project: "test-project", repo: "team-knowledge" } }), "utf8");
    const r = await w.run("pipeline", "logs", "--failed", "--run", link(501));
    expect(r.out).toContain("known error [");
    expect(r.out).toContain("Fix: Run the copy job first.");
    await w.run("pipeline", "logs", "--failed", "--run", link(502));
    expect(w.calls.filter((c) => c.url.includes("known-errors")).length).toBe(1);
  });
});
