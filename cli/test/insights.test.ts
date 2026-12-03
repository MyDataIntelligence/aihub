import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { run as insights } from "../src/commands/insights.js";
import { weeklyOn, weeklyTick } from "../src/lib/insightsWeekly.js";
import type { ApiRunner } from "../src/lib/opencodeApi.js";
import { learn } from "../src/lib/workErrors.js";
import { main } from "../src/router.js";
import { ctxFor, fakeFetch } from "./helpers.js";

const NOW = Date.parse("2026-12-01T12:00:00Z");
const T0 = Date.parse("2026-11-30T10:00:00Z");
const MIN = 60_000;

/** Messages as opencode 2.4 exports them; `at` moves on with every message. */
function conversation() {
  let at = T0;
  const messages: Record<string, unknown>[] = [];
  const user = (text: string, afterMs = 5000) => {
    at += afterMs;
    messages.push({ type: "user", time: { created: at }, text });
  };
  const says = (text: string, o: { cost?: number; input?: number; model?: string } = {}) => {
    at += 2000;
    messages.push({ type: "assistant", time: { created: at, completed: at + 3000 }, model: { providerID: "github-copilot", id: o.model ?? "gpt-6-luna" }, cost: o.cost ?? 0.05, tokens: { input: o.input ?? 20_000, cache: { read: 0, write: 0 } }, content: [{ type: "text", text }], finish: "stop" });
    at += 3000;
  };
  const shell = (command: string, ms: number, exit: number, output: string) => {
    at += 1000;
    messages.push({
      type: "assistant",
      time: { created: at, completed: at + ms + 1000 },
      model: { providerID: "github-copilot", id: "gpt-6-luna" },
      cost: 0.02,
      tokens: { input: 20_000, cache: { read: 0, write: 0 } },
      content: [{ type: "tool", name: "shell", state: { status: "completed", input: { command }, content: [{ type: "text", text: `${output}\nCommand exited with code ${exit}.` }], metadata: { exit } }, time: { created: at, ran: at + 100, completed: at + 100 + ms } }],
      finish: "tool-calls",
    });
    at += ms + 1000;
  };
  return { messages, user, says, shell };
}

const TEST_ERROR = "AssertionError: orders total is 4521, expected 4500";

/** Two conversations and one subagent of the synthetic project, with everything the report must find. */
function sessions() {
  const a = conversation();
  a.user("Antwoord kort en in het Nederlands. Fix de orders export in test-project.");
  for (let i = 0; i < 3; i++) a.shell("cd C:\\Users\\tester\\source\\repos\\test-project && aihub test changed --run", 4 * MIN, 1, TEST_ERROR);
  a.shell("aihub wait --pr 4521", 5 * MIN, 0, "pipeline green");
  a.says("Dit mag ik niet pushen: de branch is geblokkeerd.");
  a.user("ga door");
  a.says("Gepusht. Zal ik ook de pull request bijwerken?");
  a.user("ja", 10 * MIN);
  a.says("Bijgewerkt.", { cost: 2.5, input: 260_000, model: "gpt-6-astra" });
  a.user("nee, ik zei: antwoord kort en in het Nederlands");
  a.says("Ok.");
  a.user("status?");
  a.says("Klaar.");
  a.user("status?");
  a.says("Nog steeds klaar.");

  const b = conversation();
  b.user("Antwoord kort en in het Nederlands. Kijk naar https://dev.azure.com/ferron-test/test-project/_git/test-project-large pull request 4521 van Tessa Tester.");
  b.shell("aihub test changed --run", 30_000, 1, TEST_ERROR);
  b.says("De test faalt.");

  const c = conversation();
  c.user("You are a subagent. Antwoord kort en in het Nederlands.");
  c.says("Gedaan.");

  const info = (id: string, title: string, folder: string, parentID?: string) => ({ id, title, ...(parentID ? { parentID } : {}), time: { created: T0, updated: T0 + 60 * MIN }, location: { directory: folder } });
  return [
    { info: info("ses_a", "Orders export repareren", "C:\\Users\\tester\\source\\repos\\test-project"), messages: a.messages },
    { info: info("ses_b", "Grote tabel controleren", "C:\\Users\\tester\\source\\repos\\test-project-large"), messages: b.messages },
    { info: info("ses_c", "subagent", "C:\\Users\\tester\\source\\repos\\test-project", "ses_a"), messages: c.messages },
  ];
}

/** A fake `opencode api` of opencode 2.4: the session list in pages of two, and the export of each session. */
function fakeService() {
  const all = sessions();
  const calls: string[] = [];
  const api: ApiRunner = (args) => {
    const [, method, path] = args;
    calls.push(`${method} ${path}`);
    const answer = (v: unknown) => ({ status: 0, stdout: JSON.stringify(v), stderr: "" });
    if (path === "/api/session") return answer({ data: all.slice(0, 2).map((s) => s.info), cursor: { next: "page2" } });
    if (path === "/api/session?cursor=page2") return answer({ data: all.slice(2).map((s) => s.info), cursor: { next: null } });
    const exported = /^\/api\/session\/(ses_[a-z])\/export$/.exec(path);
    if (exported) return answer({ data: all.find((s) => s.info.id === exported[1]) });
    return { status: 1, stdout: "", stderr: "HTTP 404 Not Found" };
  };
  return { api, calls };
}

function world() {
  const t = ctxFor(mkdtempSync(join(tmpdir(), "aihub-insights-")), fakeFetch([]).fn);
  t.ctx.now = () => NOW;
  t.ctx.env.USERNAME = "tester";
  return t;
}

const fileOf = (lines: string[], word: string) => lines.find((l) => l.includes(word))!.split(": ").pop()!.trim();

describe("aihub insights", () => {
  it("reads the conversations from opencode and reports time, repeats, needless stops and questions, recurring errors and cost, with a proposal per point", async () => {
    const t = world();
    const service = fakeService();
    learn(t.ctx.env, { error: TEST_ERROR, source: "test", cause: "The orders fixture is out of date.", fix: "Run the fixture refresh first." }, NOW);
    await insights(["--days", "7"], t.ctx, service.api);

    const report = readFileSync(fileOf(t.lines, "rapport"), "utf8");
    expect(report).toContain("2 gesprekken en 1 subagents");
    expect(report).toMatch(/\| 30-11 \| 2 \| .* \| \$\d+\.\d\d \| 260K \| 0 \|/);
    // where the time went
    expect(report).toMatch(/`aihub test changed`: samen 1[23] min \(4 keer, langste 4 min, 4 mislukt\)/);
    expect(report).toContain("Wachten (aihub wait): 5 min in 1 keer");
    expect(report).toMatch(/Zelfde commando 3 keer in één gesprek .*3 keer mislukt/);
    // what the user had to repeat or correct
    expect(report).toContain('gezegd (in 2 gesprekken): "Antwoord kort en in het Nederlands."');
    expect(report).toContain("1 keer bijgestuurd");
    expect(report).toContain("2 keer zelf om de status gevraagd");
    // a stop the user overruled, a question answered with only "ja"
    expect(report).toContain('1 keer stopte de agent waar jij daarna "ga door" zei');
    expect(report).toContain('1 van de 1 vragen beantwoordde je alleen met "ja"');
    expect(report).toContain("Zal ik ook de pull request bijwerken?");
    // the recurring error, with what the work error log knows about it
    expect(report).toMatch(/4 keer \(in 2 gesprekken\) bij `aihub test changed`: AssertionError: orders total is 4521/);
    expect(report).toContain("The orders fixture is out of date. Oplossing: Run the fixture refresh first.");
    // cost and context
    expect(report).toContain('"Orders export repareren" groeide tot 260K context zonder samenvatting');
    expect(report).toMatch(/\d\d% van de kosten \(\$2\.50\) kwam van github-copilot\/gpt-6-astra/);
    expect(report.match(/Voorstel: /g)!.length).toBeGreaterThanOrEqual(9);
    // the chat gets a few lines, not the report
    expect(t.lines.length).toBeLessThanOrEqual(8);

    // a second run asks opencode only for the list: unchanged conversations are not read again
    const before = service.calls.length;
    await insights(["--days", "7"], t.ctx, service.api);
    expect(service.calls.slice(before)).toEqual(["GET /api/session", "GET /api/session?cursor=page2"]);
  });

  it("--share writes a copy without names, links, paths or numbers of the work", async () => {
    const t = world();
    await insights(["--days", "7", "--share"], t.ctx, fakeService().api);
    const shared = readFileSync(fileOf(t.lines, "geanonimiseerde"), "utf8");
    for (const secret of ["test-project", "ferron-test", "tester", "Tessa", "dev.azure.com", "4521", "Orders export", "Grote tabel", "C:\\"]) expect(shared).not.toContain(secret);
    // the findings are still there
    expect(shared).toContain("`aihub test changed`");
    expect(shared).toContain('gezegd (in 2 gesprekken): "Antwoord kort en in het Nederlands."');
    expect(shared).toContain('"chat 1" groeide tot 260K context');
    expect(shared).toContain("AssertionError: orders total is #, expected #");
  });

  it("weekly: nothing runs while it is off; on, one report a week is started and shows as one line until it is opened", async () => {
    const t = world();
    const started: string[][] = [];
    t.ctx.spawnReaper = (args) => void started.push(args);
    expect(weeklyOn(t.ctx.env)).toBe(false);

    await insights(["weekly", "on"], t.ctx);
    expect(weeklyTick(t.ctx)).toBeUndefined();
    expect(weeklyTick(t.ctx)).toBeUndefined();
    expect(started).toEqual([["insights", "--days", "7", "--weekly"]]); // once, not at every call of the bar

    // the detached run: the report, and one line for the bar (an event) and for aihub status
    await insights(["--days", "7", "--weekly"], t.ctx, fakeService().api);
    expect(weeklyTick(t.ctx)).toBe("weekrapport klaar: aihub insights show");
    expect(started.length).toBe(1);
    t.lines.length = 0;
    expect(await main(["watch", "events", "--json"], t.ctx)).toBe(0);
    expect(JSON.parse(t.lines.join("\n")).map((e: { message: string }) => e.message)).toEqual(["weekrapport klaar: aihub insights show"]);

    t.lines.length = 0;
    await insights(["show"], t.ctx);
    expect(t.lines.join("\n")).toContain("2 gesprekken en 1 subagents");
    expect(weeklyTick(t.ctx)).toBeUndefined();
    t.lines.length = 0;
    await main(["watch", "events", "--json"], t.ctx);
    expect(JSON.parse(t.lines.join("\n"))).toEqual([]);

    // a week later the next one is started
    t.ctx.now = () => NOW + 8 * 24 * 60 * MIN;
    weeklyTick(t.ctx);
    expect(started.length).toBe(2);

    await insights(["weekly", "off"], t.ctx);
    expect(weeklyOn(t.ctx.env)).toBe(false);
    expect(existsSync(join(t.ctx.env.AIHUB_CONFIG_HOME!, "insights", "weekly.json"))).toBe(false);
  });

  it("weekly: when the bar and status tick at the same moment, the week is claimed once (audit 2026-12-03)", async () => {
    const t = world();
    const started: string[][] = [];
    t.ctx.spawnReaper = (args) => void started.push(args);
    await insights(["weekly", "on"], t.ctx);
    const file = join(t.ctx.env.AIHUB_CONFIG_HOME!, "insights", "weekly.json");
    const at = t.ctx.now!();
    let other = true;
    // the other tick claims the week right after this one read the file
    t.ctx.now = () => {
      if (other) writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), startedAt: at }));
      other = false;
      return at;
    };
    weeklyTick(t.ctx);
    expect(started).toEqual([]);
  });
});

describe("aihub insights: the digests kept on this PC (audit 2026-12-03)", () => {
  it("a digest no period reaches any more is removed; the recent ones and other files stay", async () => {
    const { mkdirSync, utimesSync, writeFileSync } = await import("node:fs");
    const { insightsDir } = await import("../src/lib/insightsWeekly.js");
    const t = world();
    const cache = join(insightsDir(t.ctx.env), "cache");
    mkdirSync(cache, { recursive: true });
    const old = join(cache, "ses_gone.json");
    const recent = join(cache, "ses_recent.json");
    const other = join(cache, "notes.txt");
    for (const f of [old, recent, other]) writeFileSync(f, "{}");
    const at = (f: string, ms: number) => utimesSync(f, new Date(ms), new Date(ms));
    at(old, NOW - 200 * 86_400_000);
    at(other, NOW - 200 * 86_400_000);
    at(recent, NOW - 10 * 86_400_000);
    await insights(["--days", "7"], t.ctx, fakeService().api);
    expect([existsSync(old), existsSync(recent), existsSync(other)]).toEqual([false, true, true]);
  });
});
