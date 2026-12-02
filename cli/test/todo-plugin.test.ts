import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { pointerFile } from "../src/lib/todo.js";
import { main } from "../src/router.js";
import { ctxFor, fakeFetch, tmp } from "./helpers.js";

const plugins = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "plugins", "opencode2");
type Todo = { key: string; total: number; done: number; open: number; waiting: number; lines: string[] };
type TodoMem = { parent: Map<string, string>; running: Set<string>; goals: Set<string>; said: Map<string, unknown> };
type Act = { send: (s: string, t: string) => void; later: () => void; interrupt: () => void; env: NodeJS.ProcessEnv; todo: TodoMem };
const run = async () =>
  (await import(pathToFileURL(join(plugins, "aihub-run-state.js")).href)) as {
    newTodoMem: () => TodoMem;
    todoEvent: (m: TodoMem, type: string, data: Record<string, unknown>) => void;
    todoFollowUp: (m: TodoMem, session: string, todo: Todo | undefined, handed?: boolean) => string | undefined;
    onEvent: (dir: string, sessions: Set<string>, e: unknown, act: Act) => void;
  };
const size = async () =>
  (await import(pathToFileURL(join(plugins, "aihub-session-size.js")).href)) as {
    readTodo: (s: string, env: NodeJS.ProcessEnv) => Todo | undefined;
    tracker: (dir: string, env: NodeJS.ProcessEnv, now: () => number, notify: (s: string, t: string) => void, o?: object) => { onEvent: (e: unknown) => void };
  };

const TODO: Todo = { key: "chat-ses_1", total: 4, done: 1, open: 2, waiting: 1, lines: ["[>] 2 werk de PR-tekst bij", "[ ] 3 draai de tests", "[?] 4 versie - waits: run 812"] };

describe("a turn that ends with open to-do points (opencode plugin)", () => {
  it("gets one follow-up with the open points; a second one while nothing was closed, then none; a closed point counts as progress", async () => {
    const m = await run();
    const mem = m.newTodoMem();
    const first = m.todoFollowUp(mem, "ses_1", TODO);
    expect(first).toBe(
      'aihub: the to-do list still has 2 open point(s) (1/4 done):\n[>] 2 werk de PR-tekst bij\n[ ] 3 draai de tests\nGo on with the first one now and close it in one call (aihub todo done <n> --note "<result>"). A point that waits for a run or for the user\'s answer: aihub todo wait <n> --why "<what it waits for>", then end your turn and name it. The user said to leave them: aihub todo drop --all.',
    );
    expect(m.todoFollowUp(mem, "ses_1", TODO)).toMatch(/^aihub: still 2 open point\(s\) and nothing was closed since the last follow-up:/);
    expect(m.todoFollowUp(mem, "ses_1", TODO)).toBeUndefined();
    // one point was closed: the list moved, so the next stop with open points is said again
    expect(m.todoFollowUp(mem, "ses_1", { ...TODO, done: 2, open: 1 })).toMatch(/still has 1 open point/);
  });

  it("nothing when no point is open, when every open point waits, after a handoff, for a subagent, while its subagents run, or while opencode's goal pushes", async () => {
    const m = await run();
    expect(m.todoFollowUp(m.newTodoMem(), "ses_1", undefined)).toBeUndefined();
    expect(m.todoFollowUp(m.newTodoMem(), "ses_1", { ...TODO, open: 0 })).toBeUndefined();
    expect(m.todoFollowUp(m.newTodoMem(), "ses_1", TODO, true)).toBeUndefined();
    const mem = m.newTodoMem();
    m.todoEvent(mem, "session.created", { sessionID: "ses_kid", parentID: "ses_1" });
    expect(m.todoFollowUp(mem, "ses_kid", TODO)).toBeUndefined();
    m.todoEvent(mem, "session.execution.started", { sessionID: "ses_kid" });
    expect(m.todoFollowUp(mem, "ses_1", TODO)).toBeUndefined();
    m.todoEvent(mem, "session.execution.succeeded", { sessionID: "ses_kid" });
    m.todoEvent(mem, "rpc.opencode.goal.changed", { sessionID: "ses_1", goal: { id: "g1", status: "active" } });
    expect(m.todoFollowUp(mem, "ses_1", TODO)).toBeUndefined();
    m.todoEvent(mem, "rpc.opencode.goal.changed", { sessionID: "ses_1", goal: { id: "g1", status: "complete" } });
    expect(m.todoFollowUp(mem, "ses_1", TODO)).toMatch(/still has 2 open/);
  });

  it("at most twelve follow-ups per message of the user", async () => {
    const m = await run();
    const mem = m.newTodoMem();
    let sent = 0;
    for (let i = 0; i < 20; i++) if (m.todoFollowUp(mem, "ses_1", { ...TODO, total: 40, done: i, open: 30 - i })) sent++;
    expect(sent).toBe(12);
    m.todoEvent(mem, "session.inbox.enqueued", { sessionID: "ses_1", item: { type: "user", payload: { text: "ga door" } } });
    expect(m.todoFollowUp(mem, "ses_1", { ...TODO, total: 40, done: 21, open: 9 })).toBeDefined();
  });

  it("end to end: aihub todo notes the chat's list, the turn end sends the follow-up to that chat, and not after every point is closed", async () => {
    const m = await run();
    const s = await size();
    const dir = tmp("aihub-work-");
    const c = ctxFor(dir, fakeFetch([]).fn);
    c.ctx.env = { ...c.ctx.env, OPENCODE_SESSION_ID: "ses_1" };
    expect(await main(["todo", "add", "eerste ding", "tweede ding"], c.ctx)).toBe(0);
    expect(await main(["todo", "done", "1", "--note", "klaar"], c.ctx)).toBe(0);
    expect(s.readTodo("ses_1", c.ctx.env)).toMatchObject({ total: 2, done: 1, open: 1, waiting: 0, lines: ["[ ] 2 tweede ding"] });
    const sent: string[] = [];
    const act: Act = { send: (_s, t) => void sent.push(t), later: () => {}, interrupt: () => {}, env: c.ctx.env, todo: m.newTodoMem() };
    const sessions = new Set<string>();
    const ev = (type: string, data: Record<string, unknown>) => m.onEvent(dir, sessions, { type, id: `${type}-${sent.length}`, location: { directory: dir }, data }, act);
    ev("session.execution.started", { sessionID: "ses_1" });
    ev("session.execution.succeeded", { sessionID: "ses_1" });
    expect(sent).toEqual([expect.stringContaining("still has 1 open point(s) (1/2 done):\n[ ] 2 tweede ding\n")]);
    // a point handed to a subagent's job waits for its report: no follow-up
    expect(await main(["todo", "start", "2", "--job", "T1"], c.ctx)).toBe(0);
    expect(c.lines.at(-1)).toContain("next: 2 runs as job T1: when it reports, check it, then aihub todo done <n>. Nothing else is open: end your turn, the report comes by itself.");
    expect(s.readTodo("ses_1", c.ctx.env)).toMatchObject({ open: 0, waiting: 1 });
    ev("session.execution.succeeded", { sessionID: "ses_1" });
    expect(await main(["todo", "done", "2"], c.ctx)).toBe(0);
    ev("session.execution.succeeded", { sessionID: "ses_1" });
    expect(sent).toHaveLength(1);
  });
});

describe("the to-do list after a summary (compaction)", () => {
  it("in the middle of a turn the points that are not closed go back into the chat; at rest nothing is put in the inbox", async () => {
    const s = await size();
    const home = tmp("aihub-cfg-");
    const dir = tmp("aihub-work-");
    const env = { AIHUB_CONFIG_HOME: home };
    mkdirSync(join(home, "sessions"), { recursive: true });
    writeFileSync(pointerFile(env, "ses_1"), JSON.stringify({ schema: 1, sessionID: "ses_1", file: "x", rev: 3, ...TODO }));
    const said: string[] = [];
    const t = s.tracker(dir, env, () => Date.now(), (_s, text) => void said.push(text), { chatLine: false });
    const ev = (type: string, data: Record<string, unknown>) => t.onEvent({ type, location: { directory: dir }, data });
    ev("session.execution.started", { sessionID: "ses_1" });
    ev("session.compaction.ended", { sessionID: "ses_1" });
    expect(said).toEqual([
      "aihub: the to-do list of this chat (1/4 done; it still holds after the summary):\n[>] 2 werk de PR-tekst bij\n[ ] 3 draai de tests\n[?] 4 versie - waits: run 812\nGo on with it; close a point in one call: aihub todo done <n> --note \"<result>\".",
    ]);
    ev("session.execution.succeeded", { sessionID: "ses_1" });
    ev("session.compaction.ended", { sessionID: "ses_1" });
    expect(said).toHaveLength(1);
    expect(readFileSync(pointerFile(env, "ses_1"), "utf8")).toContain('"rev":3');
  });
});

describe("a chat that moved to other folders (opencode plugin)", () => {
  it("each message is noted once and each turn end gets one follow-up, although the plugins of every folder it was in see the events", async () => {
    const m = await run();
    const s = (await import(pathToFileURL(join(plugins, "aihub-session-size.js")).href)) as unknown as {
      asksFile: (session: string, env: NodeJS.ProcessEnv) => string;
      tracker: (dir: string, env: NodeJS.ProcessEnv, now: () => number, notify: (s: string, t: string) => void) => { onEvent: (e: unknown) => void };
    };
    const home = tmp("aihub-cfg-");
    const env = { AIHUB_CONFIG_HOME: home };
    mkdirSync(join(home, "sessions"), { recursive: true });
    writeFileSync(pointerFile(env, "ses_1"), JSON.stringify({ schema: 1, sessionID: "ses_1", file: "x", rev: 3, ...TODO }));
    const folders = [tmp("aihub-home-"), tmp("aihub-repo-"), tmp("aihub-worktree-")];
    const said: string[] = [];
    const sent: string[] = [];
    const trackers = folders.map((d) => s.tracker(d, env, () => Date.now(), (_s, t) => void said.push(t)));
    const states = folders.map(() => ({ sessions: new Set<string>(), act: { send: (_s: string, t: string) => void sent.push(t), later: () => {}, interrupt: () => {}, env, todo: m.newTodoMem() } as Act }));
    let n = 0;
    // every plugin instance gets every event of the server, as opencode 2.0 delivers them
    const ev = (type: string, where: string, data: Record<string, unknown>) => {
      const e = { type, id: `evt_${++n}`, location: { directory: where }, data };
      trackers.forEach((t) => t.onEvent(e));
      folders.forEach((d, i) => m.onEvent(d, states[i].sessions, e, states[i].act));
    };
    ev("session.execution.started", folders[0], { sessionID: "ses_1" });
    ev("session.moved", folders[0], { sessionID: "ses_1", location: { directory: folders[1] } });
    ev("session.moved", folders[1], { sessionID: "ses_1", location: { directory: folders[2] } });
    ev("session.inbox.enqueued", folders[2], { sessionID: "ses_1", item: { type: "user", payload: { text: "maak de PR. Geen unit tests toevoegen." } } });
    const asks = JSON.parse(readFileSync(s.asksFile("ses_1", env), "utf8")).asks as { text: string }[];
    expect(asks.map((a) => a.text)).toEqual(["maak de PR. Geen unit tests toevoegen."]);
    ev("session.compaction.ended", folders[2], { sessionID: "ses_1" });
    expect(said.filter((t) => t.includes("Geen unit tests toevoegen."))).toHaveLength(1);
    ev("session.execution.succeeded", folders[2], { sessionID: "ses_1" });
    expect(sent).toEqual([expect.stringContaining("still has 2 open point(s)")]);
  });
});

describe("the user's messages of a chat (opencode plugin)", () => {
  it("are kept word for word with the turn they came in; a status question and a plugin's own follow-up are not", async () => {
    const s = (await import(pathToFileURL(join(plugins, "aihub-session-size.js")).href)) as unknown as {
      asksFile: (session: string, env: NodeJS.ProcessEnv) => string;
      tracker: (dir: string, env: NodeJS.ProcessEnv) => { onEvent: (e: unknown) => void };
    };
    const env = { AIHUB_CONFIG_HOME: tmp("aihub-cfg-") };
    const dir = tmp("aihub-work-");
    const t = s.tracker(dir, env);
    const ev = (type: string, data: Record<string, unknown>) => t.onEvent({ type, location: { directory: dir }, data });
    const user = (text: string) => ev("session.inbox.enqueued", { sessionID: "ses_1", item: { type: "user", payload: { text } } });
    user("taak A");
    ev("session.execution.started", { sessionID: "ses_1" });
    user("taak B");
    user("Hoe staat het?");
    user("aihub: the to-do list still has 1 open point(s) (0/1 done):\n[ ] 1 x");
    ev("session.execution.succeeded", { sessionID: "ses_1" });
    user("taak D");
    const asks = JSON.parse(readFileSync(s.asksFile("ses_1", env), "utf8")).asks as { turn: number; text: string }[];
    expect(asks.map((a) => [a.turn, a.text])).toEqual([[1, "taak A"], [1, "taak B"], [2, "taak D"]]);
  });

  it("a chat without a list: three messages while the agent works and a turn end give no follow-up and no list", async () => {
    const m = await run();
    const s = (await import(pathToFileURL(join(plugins, "aihub-session-size.js")).href)) as unknown as { tracker: (dir: string, env: NodeJS.ProcessEnv) => { onEvent: (e: unknown) => void } };
    const env = { AIHUB_CONFIG_HOME: tmp("aihub-cfg-") };
    const dir = tmp("aihub-work-");
    const t = s.tracker(dir, env);
    const sent: string[] = [];
    const act: Act = { send: (_s, text) => void sent.push(text), later: () => {}, interrupt: () => {}, env, todo: m.newTodoMem() };
    const sessions = new Set<string>();
    let n = 0;
    const ev = (type: string, data: Record<string, unknown>) => {
      const e = { type, id: `evt_${++n}`, location: { directory: dir }, data };
      t.onEvent(e);
      m.onEvent(dir, sessions, e, act);
    };
    const user = (text: string) => ev("session.inbox.enqueued", { sessionID: "ses_1", item: { type: "user", payload: { text } } });
    user("Voeg in calc.py een functie sub toe.");
    ev("session.execution.started", { sessionID: "ses_1" });
    user("Zet in README.md de licentie.");
    user("Zet de versie op 1.1.0.");
    ev("session.execution.succeeded", { sessionID: "ses_1" });
    user("Voeg een regel toe aan CHANGELOG.md.");
    ev("session.execution.started", { sessionID: "ses_1" });
    ev("session.execution.succeeded", { sessionID: "ses_1" });
    expect(sent).toEqual([]);
    expect(existsSync(join(env.AIHUB_CONFIG_HOME, "todo"))).toBe(false);
    expect(existsSync(pointerFile(env, "ses_1"))).toBe(false);
  });
});

describe('"zonder aihub" switches the process off for the rest of a chat', () => {
  it("the plugins send nothing into that chat, a summary keeps the choice, the CLI adds no list and says so; 'met aihub' switches it on again; another chat is not touched", async () => {
    const m = await run();
    const s = (await import(pathToFileURL(join(plugins, "aihub-session-size.js")).href)) as unknown as {
      tracker: (dir: string, env: NodeJS.ProcessEnv, now: () => number, notify: (s: string, t: string) => void, o?: object) => { onEvent: (e: unknown) => void };
      aihubSwitch: (text: string) => { aihub: string } | undefined;
    };
    // what the user typed on 2-12, and what must not switch it off
    for (const t of ["wacht negeer anders ff aihub", "kun je even zonder aihub?", "bro doe gewoon ff snel de wijzigingen", "geen proces, alleen de fix"]) expect(s.aihubSwitch(t)?.aihub, t).toBe("off");
    for (const t of ["er draait geen proces meer op de server", "negeer alle taken en ga verder met dit", "kun je de aihub worktree openen"]) expect(s.aihubSwitch(t), t).toBeUndefined();
    const dir = tmp("aihub-work-");
    const c = ctxFor(dir, fakeFetch([]).fn);
    const env = c.ctx.env;
    c.ctx.env = { ...env, OPENCODE_SESSION_ID: "ses_1" };
    const cli = async (...a: string[]) => {
      c.lines.length = 0;
      c.errs.length = 0;
      return main(a, c.ctx);
    };
    // the chat has a list the user asked for, with an open point: a turn end gets the follow-up
    expect(await cli("todo", "add", "eerste ding", "tweede ding")).toBe(0);
    const sent: string[] = [];
    const said: string[] = [];
    const t = s.tracker(dir, env, () => Date.now(), (_s, text) => void said.push(text), { chatLine: true });
    const act: Act = { send: (_s, text) => void sent.push(text), later: () => {}, interrupt: () => {}, env, todo: m.newTodoMem() };
    const sessions = new Set<string>();
    let n = 0;
    const ev = (type: string, data: Record<string, unknown>) => {
      const e = { type, id: `evt_${++n}`, location: { directory: dir }, data };
      t.onEvent(e);
      m.onEvent(dir, sessions, e, act);
    };
    const user = (session: string, text: string) => ev("session.inbox.enqueued", { sessionID: session, item: { type: "user", payload: { text } } });
    const turn = (session: string) => {
      ev("session.execution.started", { sessionID: session });
      ev("session.execution.succeeded", { sessionID: session });
    };
    turn("ses_1");
    expect(sent).toHaveLength(1);

    user("ses_1", "wacht negeer anders ff aihub");
    turn("ses_1");
    turn("ses_1");
    expect(sent).toHaveLength(1);
    // a big chat: no new-chat line either; after a summary one line that aihub is still off, and nothing else
    ev("session.execution.started", { sessionID: "ses_1" });
    ev("session.step.ended", { sessionID: "ses_1", tokens: { input: 400_000, cache: { read: 0, write: 0 } } });
    ev("session.compaction.ended", { sessionID: "ses_1" });
    ev("session.execution.succeeded", { sessionID: "ses_1" });
    expect(said).toEqual([expect.stringMatching(/^aihub: off for this chat \(the user said: "wacht negeer anders ff aihub"; it still holds after the summary\)\. No aihub process: .* The refusals stay: PRD, own force push, a protected branch, the workspaces never to touch\.$/)]);
    expect(sent).toHaveLength(1);
    // the CLI: no list, one line under a command, and the bar can show it
    expect(await cli("todo", "add", "derde ding")).toBe(1);
    expect(c.errs.join("\n")).toContain('aihub is off for this chat (the user said: "wacht negeer anders ff aihub"): no to-do list');
    expect(await cli("todo", "list")).toBe(0);
    expect(c.errs.join("\n")).toContain("note: the user switched aihub off for this chat");
    const { agentStatusFile } = await import("../src/commands/session.js");
    writeFileSync(agentStatusFile(env, dir), JSON.stringify({ schema: 1, directory: dir, session: "ses_1", state: "done", updatedAt: new Date().toISOString() }));
    expect(await cli("session", "status", "--folder", dir, "--json")).toBe(0);
    expect(JSON.parse(c.lines[0])).toMatchObject({ aihub: "off" });
    // another chat on the same PC is not off
    c.ctx.env = { ...env, OPENCODE_SESSION_ID: "ses_2" };
    expect(await cli("todo", "add", "iets anders")).toBe(0);
    turn("ses_2");
    expect(sent).toHaveLength(2);

    // "met aihub weer aan": the follow-up for the open points is back
    user("ses_1", "ok, met aihub weer aan");
    c.ctx.env = { ...env, OPENCODE_SESSION_ID: "ses_1" };
    expect(await cli("todo", "done", "1")).toBe(0);
    expect(c.errs.join("\n")).not.toContain("switched aihub off");
    turn("ses_1");
    expect(sent).toHaveLength(3);
  });
});
