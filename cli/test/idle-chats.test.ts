import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { run as chats } from "../src/commands/chats.js";
import { closedFile, parseWindowsList, type ClosedNote, type Proc } from "../src/lib/idleChats.js";
import { folderKey } from "../src/lib/folderKey.js";
import { setTrace } from "../src/lib/trace.js";
import type { ApiRunner } from "../src/lib/opencodeApi.js";
import { ctxFor, fakeFetch } from "./helpers.js";

const plugin = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "plugins", "opencode2", "aihub-idle-chats.js");
const NOW = Date.parse("2026-12-02T10:00:00Z");
const MIN = 60_000;
const EXE = "C:\\tools\\opencode2.exe";

/** Three chats on screen next to the background service: one idle for 45 minutes, one with an open question, one that works. */
function world() {
  const dir = mkdtempSync(join(tmpdir(), "aihub-idle-"));
  const folder = (n: string) => {
    mkdirSync(join(dir, n));
    return join(dir, n);
  };
  const [idle, asks, busy] = [folder("idle"), folder("asks"), folder("busy")];
  const t = ctxFor(dir, fakeFetch([]));
  t.ctx.now = () => NOW;
  const procs: Proc[] = [
    { pid: 100, ppid: 1, mem: 400e6, created: NOW - 3 * 24 * 60 * MIN, cmd: `${EXE} serve --service` },
    // opencode's own helper for the terminals of every chat: never a chat, never closed
    { pid: 101, ppid: 1, mem: 30e6, created: NOW - 3 * 24 * 60 * MIN, cmd: `C:\tools\opencode-pty.exe daemon --runtime-dir C:\tools\run` },
    { pid: 201, ppid: 2, mem: 190 * 1024 * 1024, created: NOW - 120 * MIN, cmd: `"${EXE}" --session ses_idle1 "${idle}"` },
    { pid: 202, ppid: 2, mem: 190 * 1024 * 1024, created: NOW - 120 * MIN, cmd: `"${EXE}" "${asks}"` },
    { pid: 203, ppid: 2, mem: 190 * 1024 * 1024, created: NOW - 120 * MIN, cmd: `"${EXE}" "${busy}"` },
  ];
  const sessions = [
    { id: "ses_idle1", title: "orders export", time: { created: NOW - 100 * MIN, updated: NOW - 46 * MIN, idle: NOW - 45 * MIN }, location: { directory: idle } },
    { id: "ses_asks1", title: "which environment", time: { created: NOW - 100 * MIN, updated: NOW - 50 * MIN }, location: { directory: asks } },
    { id: "ses_busy1", title: "long run", time: { created: NOW - 100 * MIN, updated: NOW - 90 * MIN, idle: NOW - 91 * MIN }, location: { directory: busy } },
    { id: "ses_busykid", parentID: "ses_busy1", title: "subagent", time: { created: NOW - 60 * MIN, updated: NOW - 60 * MIN }, location: { directory: busy } },
  ];
  // the question keeps its chat active in the service; of the third chat only its subagent works
  const active = { ses_asks1: { type: "running" }, ses_busykid: { type: "running" } };
  const asked: string[] = [];
  const api: ApiRunner = (args) => {
    asked.push(args.slice(1, 3).join(" "));
    return { status: 0, stdout: JSON.stringify({ data: args[2] === "/api/session/active" ? active : sessions }), stderr: "" };
  };
  const killed: number[] = [];
  const handoffs: string[] = [];
  const deps = { list: () => procs, api, kill: (pid: number) => (killed.push(pid), true), handoff: (d: string) => (handoffs.push(d), join(d, "handoff.md")) };
  // the plugin's status file of the asking chat
  mkdirSync(join(t.ctx.env.AIHUB_CONFIG_HOME as string, "sessions"), { recursive: true });
  writeFileSync(join(t.ctx.env.AIHUB_CONFIG_HOME as string, "sessions", `${folderKey(asks)}.agent.json`), JSON.stringify({ schema: 1, directory: asks, session: "ses_asks1", state: "waiting", waitingFor: "input", updatedAt: new Date(NOW - 50 * MIN).toISOString() }));
  return { ...t, dir, idle, asks, busy, deps, procs, asked, killed, handoffs, active, sessions };
}

describe("aihub chats close-idle: idle opencode chats are closed, the others stay", () => {
  it("closes only the idle chat (handoff first), keeps the one with a question, the one whose subagent works and the service, and says so in one line", async () => {
    const w = world();
    await chats(["close-idle", "--dry-run"], w.ctx, w.deps);
    expect(w.killed).toEqual([]);
    expect(w.lines.join("\n")).toMatch(/dry run: 1 of 3 opencode chats would be closed/);

    // aihub's global dry run (the router's) never ends a program either
    setTrace({ dryRun: true, verbose: false, log: () => {}, plan: () => {} });
    await chats(["close-idle"], w.ctx, w.deps);
    setTrace({ dryRun: false, verbose: false, log: () => {}, plan: () => {} });
    expect(w.killed).toEqual([]);
    w.asked.length = 0;

    w.lines.length = 0;
    await chats(["close-idle"], w.ctx, w.deps);
    expect(w.killed).toEqual([201]); // never the service (100), the asking chat (202) or the working one (203)
    expect(w.handoffs).toEqual([w.idle]); // written before the chat closed
    const text = w.lines.join("\n");
    expect(text).toMatch(/^1 idle chat closed \(190 MB freed\); reopen: aihub chats list/);
    expect(text).toContain(`opencode --session ses_idle1 "${w.idle}"`);
    expect(text).toMatch(/keep {2}"which environment".*it waits for your answer/);
    expect(text).toMatch(/keep {2}"long run".*it works or waits for an answer/);
    // one list of programs and two requests to the service, whatever the number of chats
    expect(w.asked).toEqual(["GET /api/session", "GET /api/session/active"]);

    // the note for the bar, and the same line in aihub status; the closed chat is listed with the command that shows it again
    const note = JSON.parse(readFileSync(closedFile(w.ctx.env), "utf8")) as ClosedNote;
    expect(note.line).toBe("1 idle chat closed (190 MB freed); reopen: aihub chats list");
    expect(note.closed[0]).toMatchObject({ session: "ses_idle1", title: "orders export", memMb: 190, idleMinutes: 45 });
    w.lines.length = 0;
    w.procs.splice(2, 1);
    await chats(["list"], w.ctx, w.deps);
    expect(w.lines.join("\n")).toMatch(/2 opencode chats on screen[\s\S]*closed by aihub[\s\S]*opencode --session ses_idle1/);
  });

  it("by itself (--auto): the chat used last stays open, the setting 0 switches it off, and without a chat on screen the service is not asked", async () => {
    const w = world();
    delete (w.active as Record<string, unknown>).ses_asks1;
    delete (w.active as Record<string, unknown>).ses_busykid;
    writeFileSync(join(w.ctx.env.AIHUB_CONFIG_HOME as string, "sessions", `${folderKey(w.asks)}.agent.json`), "{}");
    await chats(["close-idle", "--auto"], w.ctx, w.deps);
    // all three are idle now; the one that did something last (ses_idle1, 45 min ago) stays
    expect(w.killed.sort()).toEqual([202, 203]);
    expect(w.lines.join("\n")).toMatch(/"orders export".*it is the chat you used last/);

    const off = world();
    writeFileSync(join(off.ctx.env.AIHUB_CONFIG_HOME as string, "settings.json"), JSON.stringify({ closeIdleChatsAfterMinutes: 0 }));
    await chats(["close-idle", "--auto"], off.ctx, off.deps);
    expect(off.killed).toEqual([]);
    expect(off.asked).toEqual([]);

    const none = world();
    none.procs.splice(2);
    await chats(["close-idle"], none.ctx, none.deps);
    expect(none.asked).toEqual([]);
    expect(none.lines.join("\n")).toBe("no opencode chat is on screen");
  });

  it("the chat that runs the command and a chat whose folder is not known while another chat works are never closed", async () => {
    const w = world();
    w.ctx.env.OPENCODE_SESSION_ID = "ses_idle1";
    await chats(["close-idle"], w.ctx, w.deps);
    expect(w.killed).toEqual([]);
    expect(w.lines.join("\n")).toMatch(/"orders export".*it is the chat that runs this command/);

    // started as plain `opencode`: Windows does not tell its folder, so it may be any chat no other window claims
    const u = world();
    u.procs[2] = { ...u.procs[2], cmd: `"${EXE}"` };
    u.procs.splice(4, 1); // nobody shows the busy folder: the unknown chat may be the one that works
    await chats(["close-idle"], u.ctx, u.deps);
    expect(u.killed).toEqual([]);
    expect(parseWindowsList(`P|201|2|199229440|1796180000000|"${EXE}" --server http://127.0.0.1:1 "C:\\w 1"\r\n`)).toEqual([{ pid: 201, ppid: 2, mem: 199229440, created: 1796180000000, cmd: `"${EXE}" --server http://127.0.0.1:1 "C:\\w 1"` }]);
  });

  it("the line for aihub status and the bar shows while it is fresh", async () => {
    const w = world();
    await chats(["close-idle"], w.ctx, w.deps);
    const { idleChatsLine } = await import("../src/lib/idleChats.js");
    expect(idleChatsLine(w.ctx.env, NOW + 60 * MIN)).toBe("1 idle chat closed (190 MB freed); reopen: aihub chats list");
    expect(idleChatsLine(w.ctx.env, NOW + 13 * 60 * MIN)).toBe("");
  });
});

describe("opencode plugin aihub-idle-chats: when aihub looks", () => {
  it("no timer without a chat, one one-off timeout per idle period, aihub started once when a chat is ripe, and off with the setting 0", async () => {
    const m = (await import(pathToFileURL(plugin).href)) as {
      watcher: (o: { minutes: () => number; now: () => number; later: (fn: () => void, ms: number) => () => void; start: () => void }) => { onEvent: (e: unknown) => void; seen: (k: string) => void; pending: number; armed: boolean };
      SLACK_MS: number;
    };
    let now = NOW;
    let minutes = 30;
    const timers: { fn: () => void; at: number; live: boolean }[] = [];
    let starts = 0;
    const w = m.watcher({
      minutes: () => minutes,
      now: () => now,
      later: (fn, ms) => {
        const t = { fn, at: now + ms, live: true };
        timers.push(t);
        return () => (t.live = false);
      },
      start: () => starts++,
    });
    /** time passes: every timeout that is due fires */
    const pass = (ms: number) => {
      now += ms;
      for (const t of [...timers]) if (t.live && t.at <= now) (t.live = false), t.fn();
    };
    const live = () => timers.filter((t) => t.live).length;

    expect(live()).toBe(0); // no chat: nothing waits
    w.onEvent({ type: "session.tool.called", data: { sessionID: "ses_a" } }); // tool steps are no reason to wake up
    expect(live()).toBe(0);
    w.onEvent({ type: "session.execution.succeeded", data: { sessionID: "ses_a" } });
    expect(live()).toBe(1);
    pass(20 * MIN);
    w.onEvent({ type: "session.execution.succeeded", data: { sessionID: "ses_b" } });
    expect(live()).toBe(1); // still one timeout: the one for the chat that is quiet longest
    pass(10 * MIN + m.SLACK_MS);
    expect(starts).toBe(1); // ses_a passed 30 minutes: one look
    expect(live()).toBe(1); // armed again for ses_b only
    pass(20 * MIN);
    expect(starts).toBe(2);
    expect(live()).toBe(0); // every chat was looked at: nothing runs until something happens again
    pass(10 * 60 * MIN);
    expect(starts).toBe(2);

    minutes = 0; // switched off (the setting is read again after a minute)
    pass(2 * MIN);
    w.onEvent({ type: "session.execution.succeeded", data: { sessionID: "ses_a" } });
    pass(60 * MIN);
    expect(starts).toBe(2);
    expect(live()).toBe(0);
  });
});
