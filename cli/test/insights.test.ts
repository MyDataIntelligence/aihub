import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { run as insights } from "../src/commands/insights.js";
import { DIGEST_VERSION, analyse, anonymise, digestSession, failCause, render, scrubber, type RawSession } from "../src/lib/insights.js";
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

  it("a digest kept by an older version is read again from opencode: it lacks the fields the report counts now", async () => {
    const { insightsDir } = await import("../src/lib/insightsWeekly.js");
    const t = world();
    const service = fakeService();
    const cache = join(insightsDir(t.ctx.env), "cache");
    mkdirSync(cache, { recursive: true });
    const kept = join(cache, "ses_b.json");
    writeFileSync(kept, JSON.stringify({ v: DIGEST_VERSION - 1, id: "ses_b", title: "", folder: "", created: T0, updated: T0 + 60 * MIN, steps: [], tools: [], users: [], compactions: [], names: [] }));
    await insights(["--days", "7"], t.ctx, service.api);
    expect(service.calls).toContain("GET /api/session/ses_b/export");
    const now = JSON.parse(readFileSync(kept, "utf8"));
    expect(now.v).toBe(DIGEST_VERSION);
    expect([now.wakes, now.places, now.rounds]).toEqual([[], [], []]);
  });
});

// ---- steps, waits and chats that cost time (found by hand in one working day, 2026-12-04) ----

const DAY = 24 * 60 * MIN;
const HOME = "C:\\Users\\tester";
const REPO = `${HOME}\\source\\repos\\test-project`;
const REPO_LARGE = `${HOME}\\source\\repos\\test-project-large`;
/** What the shell tool of opencode answers when a command goes on in the background. */
const MOVED = "Command moved to the background (shell ID: sh_1).\nOutput is streaming to a file.";

interface Tool {
  name: string;
  command?: string;
  ms?: number;
  exit?: number;
  output?: string;
  background?: boolean;
  workdir?: string;
}
const read: Tool = { name: "read" };
const sh = (command: string, o: Omit<Tool, "name" | "command"> = {}): Tool => ({ name: "shell", command, exit: 0, ...o });
/** A command the shell tool gave up on: it ran in the foreground until the time limit and went on in the background. */
const untilLimit = (command: string): Tool => sh(command, { ms: 120_000, output: MOVED, exit: undefined });
const inBackground = (command: string): Tool => sh(command, { ms: 50, output: MOVED, background: true, exit: undefined });

/** A conversation built step by step. A step is one answer of the model: it thinks first, then its tools run side by side. */
function chat(id: string, title: string, folder = REPO, o: { start?: number; parentID?: string } = {}) {
  const start = o.start ?? T0;
  let at = start;
  let dir = folder;
  const messages: Record<string, unknown>[] = [];
  return {
    raw: (): RawSession => ({ info: { id, title, ...(o.parentID ? { parentID: o.parentID } : {}), time: { created: start, updated: at }, location: { directory: dir } }, messages }),
    later(ms: number) {
      at += ms;
      return this;
    },
    user(text: string) {
      messages.push({ type: "user", time: { created: at }, text });
      at += 1000;
      return this;
    },
    step(tools: Tool[], s: { think?: number; context?: number } = {}) {
      const ran = at + (s.think ?? 4000);
      const longest = Math.max(0, ...tools.map((t) => t.ms ?? 1000));
      messages.push({
        type: "assistant",
        time: { created: at, completed: ran + longest },
        model: { providerID: "github-copilot", id: "gpt-6-luna" },
        cost: 0.01,
        tokens: { input: s.context ?? 20_000, cache: { read: 0, write: 0 } },
        content: tools.length
          ? tools.map((t) => ({
              type: "tool",
              name: t.name,
              state: {
                status: "completed",
                input: t.command === undefined ? {} : { command: t.command, timeout: 120_000, ...(t.workdir ? { workdir: t.workdir } : {}), ...(t.background ? { background: true } : {}) },
                content: [{ type: "text", text: `${t.output ?? "ok"}${t.exit === undefined ? "" : `\nCommand exited with code ${t.exit}.`}` }],
                metadata: t.exit === undefined ? { status: "running" } : { exit: t.exit },
              },
              time: { created: ran, ran, completed: ran + (t.ms ?? 1000) },
            }))
          : [{ type: "text", text: "Done." }],
      });
      at = ran + longest + 500;
      return this;
    },
    /** A background command ended: opencode wakes the chat with its result. */
    wake(result: string, command = "aihub pipeline follow --pr 4521") {
      messages.push({ type: "synthetic", time: { created: at }, metadata: { source: "shell", state: "completed" }, text: `<background-result kind="shell" id="sh_1" state="completed" command="${command}">\n${result}\n</background-result>` });
      at += 100;
      return this;
    },
    idle() {
      messages.push({ type: "idle", time: { created: at } });
      at += 100;
      return this;
    },
    moveTo(to: string) {
      messages.push({ type: "location-switched", time: { created: at }, location: { directory: to }, previous: { location: { directory: dir } } });
      dir = to;
      at += 100;
      return this;
    },
  };
}

/** The report of these conversations, and its anonymised copy. */
function reportOf(chats: { raw: () => RawSession }[], lang: "nl" | "en" = "en") {
  const digests = chats.map((c) => digestSession(c.raw()));
  const report = analyse(digests, { since: T0 - DAY, until: NOW });
  return { report, text: render(report, lang).markdown, shared: render(anonymise(report, scrubber(digests, ["tester"])), lang, { shared: true }).markdown };
}

/** Nothing of the work may be in the copy to hand over. */
const SECRETS = ["test-project", "ferron-test", "tester", "Orders", "4521", "4530", "9001", "9002", "9003", "C:\\", "repos/"];
const expectNoSecrets = (shared: string) => {
  for (const secret of SECRETS) expect(shared).not.toContain(secret);
};

/** Three waits that ran into the time limit of the shell, and what does not count: a wait in the background, a short one, long work. */
function waitsChat() {
  const c = chat("ses_w", "Orders export wait");
  c.user("Wait for the pipeline of pull request 4521.");
  c.step([untilLimit("aihub wait --run 9001 --max 90m")]);
  c.step([untilLimit("aihub pipeline follow --pr 4521")]);
  c.step([untilLimit("aihub pr requeue --pr 4521 --policy build; aihub pipeline follow --pr 4521")]); // ends in a wait
  c.step([inBackground("aihub wait --run 9002 --max 90m")]);
  c.step([sh("aihub wait --run 9003", { ms: 100_000, output: "run 9003 succeeded" })]);
  c.step([sh("python -m pytest tests", { ms: 300_000, output: "3 passed" })]);
  return c;
}

/** Two conversations that both commit in one folder in the same forty minutes; the second one names the folder per command. */
function folderChats() {
  const there = { workdir: "c:/users/tester/source/repos/test-project/" }; // the same folder, written another way
  const a = chat("ses_a", "Orders export");
  a.user("Fix the orders export.").step([sh("git status")]).later(40 * MIN).step([sh('git commit -am "orders export"')]).later(40 * MIN).step([sh("git push")]);
  const b = chat("ses_b", "Orders totals", HOME, { start: T0 + 20 * MIN });
  b.user("Fix the orders totals.").step([sh("aihub status")]).step([sh("git status", there)]).later(40 * MIN).step([sh('git commit -am "orders totals"', there)]);
  return [a, b];
}

describe("aihub insights: steps, waits and chats that cost time", () => {
  it("a normal day stays quiet: none of these points", () => {
    const out = reportOf(sessions().map((s) => ({ raw: () => s })), "en");
    for (const line of ["steps that ran tools", "by context size", "failed `aihub` calls", "help text", "ran in the foreground", "woke the chat", "same folder", "pipeline runs waited on"]) expect(out.text).not.toContain(line);
    expect(out.report.steps).toEqual({ withTools: 5, single: 5, medianMs: 3000 });
    expect(out.report.aihub).toMatchObject({ calls: 5, failed: 4, help: 0 });
  });

  it("steps with one tool call: the share and what a step takes the model itself, from 100 steps with tools of which 60% ran one", () => {
    const busy = chat("ses_s", "Orders export");
    busy.user("Fix the orders export.");
    for (let i = 0; i < 96; i++) busy.step([read], { think: 5000 });
    for (let i = 0; i < 24; i++) busy.step([read, { name: "grep" }], { think: 5000 });
    const out = reportOf([busy]);
    expect(out.report.steps).toEqual({ withTools: 120, single: 96, medianMs: 5000 });
    expect(out.text).toContain("- 96 of the 120 steps that ran tools ran exactly one (80%); a step takes the model itself a median of 5.0 s, the time of its tools not counted.");
    expect(out.text).toContain("Proposal: combine independent reads in one step and use the one `aihub` command that does several things (`aihub commit` already runs lint, the guidelines and the changed tests).");
    expect(reportOf([busy], "nl").text).toContain("- 96 van de 120 beurten met tools deden precies één aanroep (80%); een beurt kost het model zelf mediaan 5.0 s");
    expect(out.shared).toContain("96 of the 120 steps that ran tools ran exactly one (80%)");
    expectNoSecrets(out.shared);

    // a short day, and a day on which most steps ran several tools: no line
    const short = chat("ses_t", "Orders export");
    for (let i = 0; i < 99; i++) short.step([read]);
    const combined = chat("ses_u", "Orders export");
    for (let i = 0; i < 50; i++) combined.step([read]);
    for (let i = 0; i < 70; i++) combined.step([read, { name: "grep" }]);
    for (const quiet of [short, combined]) expect(reportOf([quiet]).text).not.toContain("steps that ran tools");
  });

  it("step time by context size: the line of a big chat also gives the median per size, from five steps in two sizes", () => {
    const big = chat("ses_big", "Orders export");
    big.user("Fix the orders export.");
    for (let i = 0; i < 6; i++) big.step([read], { think: 3000, context: 20_000 });
    for (let i = 0; i < 4; i++) big.step([read], { think: 5000, context: 150_000 }); // too few steps to say anything
    for (let i = 0; i < 6; i++) big.step([read], { think: 8000, context: 450_000 });
    const out = reportOf([big]);
    expect(out.report.bigChats[0].bands).toEqual([
      { band: "<50K", steps: 6, medianMs: 3000 },
      { band: ">400K", steps: 6, medianMs: 8000 },
    ]);
    expect(out.text).toContain('- "Orders export" grew to 450K of context without a summary, $0.16; median time of the model per step by context size: <50K 3.0 s, >400K 8.0 s.');
    expect(out.text.match(/grew to 450K/g)).toHaveLength(1); // the same point, not a second one
    expect(reportOf([big], "nl").text).toContain("$0.16; mediane tijd van het model per beurt naar contextgrootte: <50K 3.0 s, >400K 8.0 s.");
    expect(out.shared).toContain('- "chat 1" grew to 450K of context without a summary, $0.16; median time of the model per step by context size: <50K 3.0 s, >400K 8.0 s.');
    expectNoSecrets(out.shared);

    // one size with enough steps: nothing to compare, the line stays as it was
    const flat = chat("ses_flat", "Orders totals");
    for (let i = 0; i < 3; i++) flat.step([read], { context: 20_000 });
    for (let i = 0; i < 6; i++) flat.step([read], { context: 300_000 });
    expect(reportOf([flat]).text).toContain('- "Orders totals" grew to 300K of context without a summary, $0.09.\n');
  });

  it("failed aihub calls by cause and the help texts asked for: a line per cause from three calls, one for --help from ten", () => {
    const c = chat("ses_f", "Orders export");
    c.user("Fix the orders export.");
    const fail = (command: string, output: string) => c.step([sh(command, { exit: 1, output })]);
    for (let i = 0; i < 3; i++) fail(`aihub pr explain --pr 452${i + 1}`, "aihub: aihub pr explain needs a repository of the project and this folder is none: pass the link (it names the project), or cd into a clone of the project first");
    fail("aihub pipeline logs --run 9001 --context 10", "aihub: Unknown option '--context'\nusage: aihub pipeline logs --run N [--failed] [--tail N]");
    fail("aihub branch status", "aihub: unknown subcommand 'status' of aihub branch; subcommands: update, switch, cleanup");
    fail("cd test-project; aihub pr list --top 5", "aihub: Unknown option '--top'\nusage: aihub pr list [--mine]");
    fail("aihub pipeline def show --pipeline orders-ci", "aihub: pipeline 'orders-ci' not found in project test-project; see: aihub pipeline def list");
    fail("aihub fabric jobs --item orders", "aihub: item 'orders' not found in this workspace; did you mean: orders_raw?");
    fail('aihub commit --type fix --subject "orders"', "ruff on 1 changed Python file(s): clean\naihub: not committed: 1 guideline violation(s) on the lines of this commit:\n- guideline: a script needs a docstring");
    fail("aihub pipeline artifacts list --run nine", "aihub: --run must be a number");
    fail('git commit -m "aihub insights"', "error: nothing to commit"); // the word in a text: no aihub call
    for (let i = 0; i < 10; i++) c.step([sh(i < 6 ? "aihub pipeline logs --help" : "aihub pr update --help; aihub pr fill --help")]);
    c.step([sh("aihub status")]);
    const out = reportOf([c]);
    expect(out.report.aihub).toEqual({
      calls: 21,
      failed: 10,
      causes: [
        { cause: "repo", count: 3 },
        { cause: "usage", count: 3 },
        { cause: "name", count: 2 },
        { cause: "stop", count: 1 },
        { cause: "other", count: 1 },
      ],
      help: 10,
      helpTop: [
        { label: "aihub pipeline logs", count: 6 },
        { label: "aihub pr update", count: 4 },
      ],
    });
    expect(out.text).toContain("- 3 of the 10 failed `aihub` calls (21 in total) ran outside a repository.\n  Proposal: start the chat in the repository, or pass the link of the pull request or the run (it names the project).");
    expect(out.text).toContain("- 3 of the 10 failed `aihub` calls (21 in total) named an unknown option or subcommand.\n  Proposal: the option is missing from the skill text: hand this report over (`aihub insights --share`) so it gets added.");
    expect(out.text).toContain("- A help text of `aihub` was asked for 10 times (`--help`; most: `aihub pipeline logs` 6, `aihub pr update` 4): the agent had to look up an option.\n  Proposal: the options it looked up are missing from the skill text");
    // two calls or one of a cause: no line
    expect(out.text).not.toContain("a name that was not found");
    expect(out.text).not.toContain("stopped by a guideline");
    const nl = reportOf([c], "nl").text;
    expect(nl).toContain("- 3 van de 10 mislukte `aihub`-aanroepen (21 in totaal) draaiden buiten een repository.\n  Voorstel: begin het gesprek in de repository");
    expect(nl).toContain("- 10 keer een helptekst van `aihub` gevraagd (`--help`; meest: `aihub pipeline logs` 6, `aihub pr update` 4): de agent moest een optie opzoeken.");
    expect(out.shared).toContain("3 of the 10 failed `aihub` calls (21 in total) ran outside a repository.");
    expect(out.shared).toContain("most: `aihub pipeline logs` 6, `aihub pr update` 4");
    expectNoSecrets(out.shared);

    // nine help texts and two failures of one cause: nothing
    const few = chat("ses_g", "Orders export");
    for (let i = 0; i < 2; i++) few.step([sh("aihub pr explain --pr 4521", { exit: 1, output: "aihub: this folder is no repository: pass the run link (it names the project)" })]);
    for (let i = 0; i < 9; i++) few.step([sh("aihub pipeline logs --help")]);
    const quiet = reportOf([few]).text;
    expect(quiet).not.toContain("failed `aihub` calls");
    expect(quiet).not.toContain("help text");

    // the cause is read from aihub's own lines, not from the output of what it ran
    expect(failCause("FAILED tests/test_orders.py - fixture 'orders' not found\naihub: 1 of 3 tests failed")).toBe("other");
    expect(failCause("aihub: PR not updated: 1 line(s) are process noise")).toBe("stop");
    expect(failCause("aihub: unknown command 'pipelines'; did you mean: pipeline? (aihub --help lists them all)")).toBe("usage");
  });

  it("waits that blocked the chat: a waiting command in the foreground until the time limit of the shell, from three of them", () => {
    const out = reportOf([waitsChat()]);
    expect(out.report.blockedWaits).toEqual({ count: 3, ms: 360_000, moved: 3, label: "aihub wait" });
    expect(out.text).toContain("- 3 waiting commands (`aihub wait`) ran in the foreground, 6 min in total; 3 went on in the background only when the time limit of the shell was up.\n  Proposal: start a wait in the background at once (the background option of the shell tool); the chat is woken when it ends.");
    expect(reportOf([waitsChat()], "nl").text).toContain("- 3 wachtcommando's (`aihub wait`) draaiden op de voorgrond, samen 6 min; 3 gingen pas op de achtergrond verder toen de tijdslimiet van de shell om was.\n  Voorstel: start een wachtcommando meteen op de achtergrond");
    expect(out.shared).toContain("3 waiting commands (`aihub wait`) ran in the foreground, 6 min in total");
    expectNoSecrets(out.shared);

    // a wait that ended by itself in the foreground blocked the chat too, but was not moved
    const own = chat("ses_x", "Orders export");
    own.step([untilLimit("aihub wait --run 9001 --max 90m")]).step([untilLimit("aihub wait --run 9002 --max 90m")]);
    expect(reportOf([own]).text).not.toContain("ran in the foreground"); // two: no line
    own.step([sh("aihub wait --run 9003 --max 5m", { ms: 180_000, output: "run 9003 failed" })]);
    expect(reportOf([own]).text).toContain("- 3 waiting commands (`aihub wait`) ran in the foreground, 7 min in total; 2 went on in the background only when the time limit of the shell was up.");
  });

  it("wake-ups without news: a background wait that timed out and a chat that changed nothing after it, from three of them", () => {
    const TIMEOUT = "[10:05] orders-ci (run 9001): inProgress\naihub: timeout after 30m: still inProgress";
    const c = chat("ses_k", "Orders export");
    c.user("Wait for the pipeline of pull request 4521.");
    const emptyWake = (result: string) => {
      c.step([inBackground("aihub pipeline follow --pr 4521")]).idle().later(30 * MIN).wake(result);
      c.step([sh("aihub pipeline status --run 9001; aihub pr checks --pr 4521")]).step([read]).idle();
    };
    emptyWake(TIMEOUT);
    emptyWake("aihub: still waiting on run 9001 after 100 s; run the same aihub wait again");
    // a timeout after which the chat fixed something, and a result with news: no empty wake-up
    c.wake(TIMEOUT).step([sh('git commit -am "retry the orders step"')]).idle();
    c.wake("run 9001 (orders-ci) failed on refs/pull/4521/merge", "aihub wait --run 9001").step([sh("aihub pipeline logs --run 9001 --failed")]).idle();
    expect(reportOf([c]).report.wakeups).toEqual({ count: 4, empty: 2, steps: 4 });
    expect(reportOf([c]).text).not.toContain("woke the chat"); // two: no line

    emptyWake(TIMEOUT);
    const out = reportOf([c]);
    expect(out.report.wakeups).toEqual({ count: 5, empty: 3, steps: 6 });
    expect(out.text).toContain("- 3 of the 5 times a background command woke the chat there was no news: the wait had timed out and the chat changed nothing after it (6 steps).\n  Proposal: start one wait with a limit that covers the whole pipeline (`aihub wait --run <id> --max 90m`, in the background) instead of a short one that starts again and again.");
    expect(reportOf([c], "nl").text).toContain("- 3 van de 5 keer dat een achtergrondcommando de chat wekte was er geen nieuws: het wachten was verlopen en de chat veranderde daarna niets (6 beurten).\n  Voorstel: start één wachtcommando met een limiet die de hele pipeline dekt");
    expect(out.shared).toContain("3 of the 5 times a background command woke the chat there was no news");
    expectNoSecrets(out.shared);
  });

  it("two chats in one folder: once per pair, when both changed something there for half an hour in the same period", () => {
    const [a, b] = folderChats();
    // only reads there; a subagent of the first; one that came when the others were nearly done: no pair
    const reader = chat("ses_c", "Orders question", REPO, { start: T0 + 10 * MIN });
    reader.step([sh("git log -5")]).later(45 * MIN).step([sh("git diff --stat")]);
    const sub = chat("ses_d", "Orders subagent", REPO, { parentID: "ses_a" });
    sub.step([sh('git commit -am "orders part"')]).later(40 * MIN).step([sh("git push")]);
    const late = chat("ses_e", "Orders late", REPO, { start: T0 + 70 * MIN });
    late.step([sh('git commit -am "orders late"')]).later(45 * MIN).step([sh("git push")]);
    // a second pair: one chat started in the home folder and moved to the repository
    const moved = chat("ses_f", "Orders large", HOME, { start: T0 + 5 * MIN });
    moved.step([sh("aihub status")]).moveTo(REPO_LARGE).step([sh("git status")]).later(35 * MIN).step([sh('aihub commit --type fix --subject "orders large"')]);
    const other = chat("ses_g", "Orders large totals", REPO_LARGE);
    other.step([{ name: "patch" }]).later(50 * MIN).step([sh("git status")]);

    const out = reportOf([a, b, reader, sub, late, moved, other]);
    expect(out.report.sameFolder.map((x) => [x.a, x.b, x.folder, Math.round(x.overlapMs / MIN)])).toEqual([
      ["Orders export", "Orders totals", "C:/Users/tester/source/repos/test-project", 40],
      ["Orders large", "Orders large totals", "C:/Users/tester/source/repos/test-project-large", 35],
    ]);
    expect(out.text).toContain('- "Orders export" and "Orders totals" worked in the same folder at the same time for 40 min (repos/test-project).\n  Proposal: one chat per branch: hand the work over to one of them (`aihub handoff`) and close the other.');
    expect(reportOf([a, b], "nl").text).toContain('- "Orders export" en "Orders totals" werkten 40 min tegelijk in dezelfde map (repos/test-project).\n  Voorstel: één chat per branch: draag het werk over aan één van beide (`aihub handoff`) en sluit de andere.');
    expect(out.shared).toContain('- "chat 1" and "chat 2" worked in the same folder at the same time for 40 min.\n');
    expect(out.shared).toContain('- "chat 3" and "chat 4" worked in the same folder at the same time for 35 min.\n');
    expectNoSecrets(out.shared);

    // the home folder is where every chat may start: two chats there are no pair
    const home1 = chat("ses_h", "Orders one", HOME);
    const home2 = chat("ses_i", "Orders two", HOME);
    for (const h of [home1, home2]) h.step([sh("git init scratch")]).later(45 * MIN).step([sh("mkdir notes")]);
    expect(reportOf([home1, home2]).report.sameFolder).toEqual([]);
  });

  it("pipeline rounds per pull request: the runs waited on for one pull request, from three", () => {
    const a = chat("ses_a", "Orders export");
    a.user("Get pull request 4521 green.");
    a.step([sh("aihub wait --run 8999")]); // no pull request named yet: not counted
    a.step([sh("aihub pr checks --pr 4521")]);
    a.step([sh("aihub wait --run 9001 --run 9002 --max 90m")]);
    a.step([sh("aihub pipeline logs --run 9007 --failed")]); // looked at, not waited on
    const b = chat("ses_b", "Orders totals", REPO, { start: T0 + 120 * MIN });
    b.user("Pull request 4521 again.");
    b.step([sh("aihub pipeline follow --pr https://dev.azure.com/ferron-test/test-project/_git/test-project/pullrequest/4521")]);
    b.step([sh("aihub wait --run 9002")]).step([sh("aihub wait --run 9003")]);
    b.step([sh("aihub pr show --pr 4530")]).step([sh("aihub wait --run 9010")]).step([sh("aihub wait --run 9011")]); // two rounds: no line
    const out = reportOf([a, b]);
    expect(out.report.rounds).toEqual([{ pr: "!4521", runs: 3, conversations: 2 }]);
    expect(out.text).toContain("- Pull request !4521: 3 pipeline runs waited on (in 2 conversations).\n  Proposal: prove the cause with the cheapest check first (the one failing test locally, or the log of the failed step) before the next full run.");
    expect(reportOf([a, b], "nl").text).toContain("- Pull request !4521: op 3 pipeline-runs gewacht (in 2 gesprekken).\n  Voorstel: bewijs de oorzaak eerst met de goedkoopste controle");
    expect(out.shared).toContain("- Pull request 1: 3 pipeline runs waited on (in 2 conversations).\n");
    expectNoSecrets(out.shared);
  });

  it("--json gives the new measures and --share a copy of them without a title, folder, pull request or run", async () => {
    const t = world();
    const exported = mkdtempSync(join(tmpdir(), "aihub-insights-export-"));
    [waitsChat(), ...folderChats()].forEach((c, i) => writeFileSync(join(exported, `session-${i}.json`), JSON.stringify(c.raw())));
    await insights(["--from", exported, "--lang", "en", "--share", "--json"], t.ctx);
    const out = JSON.parse(t.lines[0]);
    expect(out.report.steps).toEqual({ withTools: 12, single: 12, medianMs: 4000 });
    expect(out.report.aihub).toMatchObject({ calls: 6, failed: 0, help: 0 });
    expect(out.report.blockedWaits).toEqual({ count: 3, ms: 360_000, moved: 3, label: "aihub wait" });
    expect(out.report.wakeups).toEqual({ count: 0, empty: 0, steps: 0 });
    expect(out.report.sameFolder).toHaveLength(1);
    expect(out.report.rounds).toEqual([]);
    const shared = readFileSync(out.shareFile, "utf8");
    expect(shared).toContain("3 waiting commands (`aihub wait`) ran in the foreground");
    expect(shared).toContain('"chat 1" and "chat 2" worked in the same folder at the same time for 40 min.');
    expectNoSecrets(shared);
  });
});
