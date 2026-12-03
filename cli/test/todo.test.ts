import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agentStatusFile } from "../src/commands/session.js";
import { folderKey } from "../src/lib/folderKey.js";
import { isJournaled } from "../src/lib/journal.js";
import { chatList, pointerFile, readList } from "../src/lib/todo.js";
import { main } from "../src/router.js";
import { ctxFor, fakeFetch, tmp } from "./helpers.js";

const NOW = Date.parse("2026-12-02T10:00:00Z");

/** One chat (an opencode session) in a folder that is no repository. Several chats share the config home, as on one PC. No git anywhere. */
function chat(session: string, dir = tmp("aihub-todo-"), home?: string) {
  const c = ctxFor(dir, fakeFetch([]).fn);
  c.ctx.now = () => NOW;
  c.ctx.env = { ...c.ctx.env, ...(home ? { AIHUB_CONFIG_HOME: home } : {}), OPENCODE_SESSION_ID: session };
  const go = async (...a: string[]) => {
    c.lines.length = 0;
    c.errs.length = 0;
    return main(a[0] === "todo" || a[0] === "session" || a[0] === "resume" || a[0] === "goal" || a[0] === "handoff" ? a : ["todo", ...a], c.ctx);
  };
  /** What the user typed in this chat, as the opencode plugin keeps it. */
  const says = (...texts: string[]) => {
    const dir = join(c.ctx.env.AIHUB_CONFIG_HOME!, "sessions");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `asks-${session}.json`), JSON.stringify({ sessionID: session, asks: texts.map((text, i) => ({ at: new Date(NOW - 600_000 + i * 1000).toISOString(), text })) }));
  };
  return { ...c, dir, home: c.ctx.env.AIHUB_CONFIG_HOME!, go, says, text: () => c.lines.join("\n"), items: () => readList(chatList(c.ctx.env, session)).items };
}

describe("the to-do list is off until the user asks for one", () => {
  it("four tasks, a question and a correction in one chat: nothing is put on a list, and aihub todo add says why", async () => {
    const w = chat("ses_1");
    w.says("Voeg in calc.py een functie sub toe.", "Zet in README.md de licentie.", "Zet de versie op 1.1.0.", "wat doet test_add precies?", "noem de functie subtract in plaats van sub", "Voeg een regel toe aan CHANGELOG.md.");
    expect(await w.go("add", "Voeg in calc.py een functie sub toe", "Zet in README.md de licentie")).toBe(1);
    expect(w.errs.join("\n")).toContain("the to-do list is off: the user did not ask for one in this chat");
    expect(w.errs.join("\n")).toContain("One request is one task: do it now");
    expect(existsSync(join(w.home, "todo"))).toBe(false);
    expect(await w.go("list")).toBe(0);
    expect(w.text()).toBe('to-do: off (this chat has no list). One request is one task. Only when the user asks for a list ("maak een takenlijst", "plan dit eerst"): aihub todo add "<one order>" "<the next order>"');
  });

  it('"maak een takenlijst": one point per order in the user\'s words, closed in one call without start, and a short answer', async () => {
    const w = chat("ses_1");
    w.says("Maak een takenlijst: fix de datum in de export, werk de PR-tekst bij, draai de tests van orders.");
    expect(await w.go("add", "fix de datum in de export", "werk de PR-tekst bij", "draai de tests van orders", "--check", "pytest tests/test_export.py")).toBe(0);
    expect(w.text().split("\n")).toEqual([
      "plan: show this list to the user once, as it is, then work it down; what the user says on the way goes first",
      "to-do: 0/3 done, 3 open",
      "[ ] 1 fix de datum in de export (check: pytest tests/test_export.py)",
      "[ ] 2 werk de PR-tekst bij",
      "[ ] 3 draai de tests van orders",
      'next: do 1, then 2, 3; close in one call, no start needed: aihub todo done 1 --note "<result>" (several at once: done 1 2).',
    ]);
    // done straight from open: the answer is the head, the point and the next step, not the whole list
    expect(await w.go("done", "1", "--note", "datum is ISO")).toBe(0);
    expect(w.text().split("\n")).toEqual(["to-do: 1/3 done, 2 open", "[x] 1 fix de datum in de export - datum is ISO", 'next: do 2, then 3; close in one call, no start needed: aihub todo done 2 --note "<result>" (several at once: done 2 3).']);
    // the same order again (after a summary): once on the list
    expect(await w.go("add", "Werk de  PR-tekst bij")).toBe(0);
    expect(w.text()).toContain("note: 2 is on the list already (open): not added twice");
    expect(await w.go("wait", "3", "--why", "run 812")).toBe(0);
    expect(await w.go("done", "2", "3", "--note", "klaar")).toBe(0);
    expect(w.text().split("\n").at(-1)).toBe("next: all points are closed: report per point, one line each.");
    expect(w.items().map((i) => i.state)).toEqual(["done", "done", "done"]);
  });

  it('"negeer de taken": drop --all removes the list, and the chat is without a list again', async () => {
    const w = chat("ses_1");
    await w.go("add", "a", "b", "c");
    await w.go("done", "1");
    expect(existsSync(pointerFile(w.ctx.env, "ses_1"))).toBe(true);
    expect(await w.go("drop", "--all")).toBe(0);
    expect(w.text()).toBe("the to-do list of this chat is gone (2 point(s) that were not closed): off again. Go on with what the user asks now, without a list.");
    expect(w.items()).toEqual([]);
    expect(existsSync(pointerFile(w.ctx.env, "ses_1"))).toBe(false);
  });

  it("a subagent has no list, and a run without a session id has none either", async () => {
    const w = chat("ses_1");
    await w.go("add", "a");
    w.ctx.env = { ...w.ctx.env, AIHUB_JOB: "T1" };
    expect(await w.go("done", "1")).toBe(1);
    expect(w.errs.join("\n")).toContain("the to-do list is the main agent's");
    // a subagent's own chat, as opencode notes it under the chat that started it: no list of its own either
    w.ctx.env = { ...w.ctx.env, AIHUB_JOB: "", OPENCODE_SESSION_ID: "ses_kid" };
    writeFileSync(agentStatusFile(w.ctx.env, w.dir), JSON.stringify({ schema: 1, directory: w.dir, session: "ses_1", state: "working", updatedAt: new Date(NOW).toISOString(), children: [{ session: "ses_kid", state: "running" }] }));
    expect(await w.go("add", "eigen lijstje van de subagent")).toBe(1);
    expect(w.errs.join("\n")).toContain("a subagent has no to-do list");
    expect(readdirSync(join(w.home, "todo"))).toEqual(["chat-ses_1.json"]);
    w.ctx.env = { ...w.ctx.env, AIHUB_JOB: "", OPENCODE_SESSION_ID: "" };
    expect(await w.go("add", "b")).toBe(1);
    expect(w.errs.join("\n")).toContain("the to-do list is per chat and this run has no chat (no session id)");
  });

  it("kept in the aihub config folder, never in the work folder; not journaled (no git process)", async () => {
    const w = chat("ses_1");
    await w.go("add", "a", "b");
    expect(readdirSync(w.dir)).toEqual([]);
    expect(readdirSync(join(w.home, "todo"))).toEqual(["chat-ses_1.json"]);
    for (const sub of ["add", "list", "next", "done"]) expect(isJournaled("todo", [sub, "x"])).toBe(false);
  });
});

describe("the list is of one chat", () => {
  it("two chats in the same folder share no point; a new chat starts empty and takes the earlier points over only on request", async () => {
    const home = tmp("aihub-home-");
    const morning = chat("ses_morning", home);
    await morning.go("add", "zet de voorbeelden op de wiki", "maak de PR");
    await morning.go("done", "1", "--note", "34 pagina's");
    // another chat in the same folder, at the same time: its own list, nothing of the first
    const side = chat("ses_side", home, morning.home);
    await side.go("add", "fix de pipeline-override");
    expect(side.text()).not.toContain("wiki");
    expect(side.items().map((i) => i.text)).toEqual(["fix de pipeline-override"]);
    expect(morning.items().map((i) => i.text)).toEqual(["zet de voorbeelden op de wiki", "maak de PR"]);
    // a new chat in that folder: no list at all
    const evening = chat("ses_evening", home, morning.home);
    expect(await evening.go("list")).toBe(0);
    expect(evening.text()).toMatch(/^to-do: off/);
    expect(evening.items()).toEqual([]);
    // "neem de taken van het vorige gesprek over": the open points of one earlier chat move here and are closed there
    expect(await evening.go("take", "--from", "ses_morning")).toBe(0);
    expect(evening.text().split("\n")).toEqual([
      "taken over 1 point(s) of the earlier chat ses_morning; they are closed there",
      "to-do: 0/1 done, 1 open",
      "[ ] 1 maak de PR",
      'next: do 1; close in one call, no start needed: aihub todo done 1 --note "<result>".',
    ]);
    expect(morning.items().map((i) => `${i.state} ${i.note ?? ""}`)).toEqual(["done 34 pagina's", "dropped taken over by a newer chat"]);
    expect(side.items().map((i) => i.state)).toEqual(["open"]);
  });

  it("aihub session status shows the list of the chat of that folder's window only; a chat without a list shows none", async () => {
    const home = tmp("aihub-home-");
    const a = chat("ses_a", home);
    await a.go("add", "a", "b", "c");
    await a.go("done", "1");
    // the window of this folder runs another chat (ses_b), which has no list
    mkdirSync(join(a.home, "sessions"), { recursive: true });
    const window = (session: string) => writeFileSync(agentStatusFile(a.ctx.env, home), JSON.stringify({ schema: 1, directory: home, session, state: "working", updatedAt: new Date(NOW).toISOString() }));
    window("ses_b");
    expect(await a.go("session", "status", "--folder", home, "--json")).toBe(0);
    expect(JSON.parse(a.lines[0]).todo).toBeUndefined();
    expect(await a.go("session", "status", "--folder", home)).toBe(0);
    expect(a.text()).not.toContain("to-do");
    window("ses_a");
    expect(await a.go("session", "status", "--folder", home, "--json")).toBe(0);
    expect(JSON.parse(a.lines[0]).todo).toMatchObject({ total: 3, done: 1, open: 2, waiting: 0, current: { n: 2, text: "b" } });
    expect(await a.go("session", "status", "--folder", home)).toBe(0);
    expect(a.text()).toContain("to-do: 1/3 done, 2 open; now 2: b");
  });

  it("aihub resume after a handoff takes the open points of the handed-off chat along; without a handoff a new chat stays empty", async () => {
    const home = tmp("aihub-home-");
    const old = chat("ses_old", home);
    await old.go("add", "a", "b", "c");
    await old.go("done", "1", "--note", "klaar");
    await old.go("wait", "3", "--why", "run 812");
    // the size file of the folder names the chat that hands off (the opencode plugin writes it)
    writeFileSync(join(old.home, "sessions", `${folderKey(home)}.json`), JSON.stringify({ schema: 1, directory: home, sessionID: "ses_old", contextTokens: 10, costUsd: 0, compactions: 0, turns: 3, updatedAt: new Date(NOW).toISOString() }));
    // a new chat that was not given the handoff: nothing
    const other = chat("ses_other", tmp("aihub-else-"), old.home);
    expect(await other.go("resume")).toBe(1);
    expect(other.items()).toEqual([]);
    expect(await old.go("handoff", "--new-chat", "--text", "b is half af")).toBe(0);
    const fresh = chat("ses_new", home, old.home);
    expect(await fresh.go("resume")).toBe(0);
    expect(fresh.text().split("\n").slice(-4)).toEqual([
      "to-do: 0/2 done, 2 open",
      "  [ ] 1 b",
      "  [ ] 2 c - was waiting: run 812",
      '  (the to-do list of this chat: do the first open point; close it with aihub todo done <n> --note "<result>")',
    ]);
    expect(old.items().filter((i) => i.state === "dropped")).toHaveLength(2);
  });

  it("an open point of the chat's list holds a goal open, like an open job", async () => {
    const set = join(tmp("aihub-sets-"), "task-zip");
    mkdirSync(set, { recursive: true });
    writeFileSync(join(set, ".aihub-set.json"), JSON.stringify({ story: 0, branch: "feature/zip", task: { id: "task-zip", title: "Zip" }, repos: [] }));
    const w = chat("ses_1", set);
    w.ctx.env = { ...w.ctx.env, AIHUB_AUTOPILOT: "" };
    expect(await w.go("goal", "set", "--text", "Zip", "--criterion", "the zip is read")).toBe(0);
    expect(await w.go("goal", "criterion", "--n", "1", "--result", "pass", "--evidence", "test_read_zip")).toBe(0);
    await w.go("add", "lees de zip", "vul de tabel");
    expect(await w.go("goal", "check")).toBe(0);
    expect(w.lines[0]).toBe("goal not reached: 2 open point(s) on the to-do list (aihub todo list): Zip");
    await w.go("done", "1", "2");
    expect(await w.go("goal", "check", "--json")).toBe(0);
    expect(JSON.parse(w.lines[0])).toMatchObject({ reached: true, openJobs: 0 });
  });
});

describe("drop --all and another writer (audit 2026-12-03)", () => {
  it("never takes away the lock of a change that is running: it waits, and says so when that takes too long", async () => {
    const w = chat("ses_1");
    await w.go("add", "a", "b");
    const lock = `${chatList(w.ctx.env, "ses_1").file}.lock`;
    const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { stdio: "ignore" });
    try {
      const held = `${holder.pid} ${Date.now()} other`;
      writeFileSync(lock, held);
      expect(await w.go("drop", "--all")).toBe(1);
      expect(w.errs.join("\n")).toMatch(/is being written by another process/);
      expect(readFileSync(lock, "utf8")).toBe(held);
      expect(w.items()).toHaveLength(2);
    } finally {
      holder.kill();
    }
  }, 30_000);
});
