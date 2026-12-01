import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { chatFile, run as chat, type ChatRecord } from "../src/commands/chat.js";
import { agentStatusFile } from "../src/commands/session.js";
import { boardFor, readJob, type Machine } from "../src/lib/jobs.js";
import type { ApiRunner } from "../src/lib/opencodeApi.js";
import { ctxFor, fakeFetch } from "./helpers.js";

const plugin = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "plugins", "opencode2", "aihub-agent-status.js");
const NOW = Date.parse("2026-12-01T10:00:00Z");
const BIG: Machine = { cores: 64, freeBytes: 1e12 };
const ORCHESTRATOR = "ses_orchestrator1";
const CHAT = "ses_ownchat1";

/** A fake `opencode api` of opencode 2.4: one session that is made, prompted and read; the test sets how far it is. */
function fakeService() {
  const calls: { method: string; path: string; body?: Record<string, unknown> }[] = [];
  const session: Record<string, unknown> = {};
  const messages: unknown[] = [];
  const run: ApiRunner = (args) => {
    const [, method, path, , data] = args;
    const body = data ? (JSON.parse(data) as Record<string, unknown>) : undefined;
    calls.push({ method, path, body });
    const answer = (v: unknown) => ({ status: 0, stdout: JSON.stringify({ data: v }), stderr: "" });
    if (method === "POST" && path === "/api/session") return answer(Object.assign(session, { id: CHAT, ...body, time: { created: NOW } }));
    if (method === "GET" && path === `/api/session/${CHAT}`) return answer(session);
    if (method === "GET" && path === `/api/session/${ORCHESTRATOR}`) return answer({ id: ORCHESTRATOR, agent: "aihub" });
    if (method === "GET" && path === `/api/session/${CHAT}/message`) return answer(messages);
    if (method === "GET") return answer([]); // no open form, no open permission request
    return answer({});
  };
  /** the chat finished its run with this answer */
  const finish = (text: string, at: number) => {
    Object.assign(session, { outcome: "succeeded", time: { created: NOW, busy: at - 1000, idle: at } });
    messages.unshift({ type: "idle", outcome: "succeeded" }, { type: "assistant", content: [{ type: "tool", name: "shell" }, { type: "text", text }] });
  };
  return { run, calls, finish, prompts: () => calls.filter((c) => c.path.endsWith("/prompt")).map((c) => c.body as { text: string; files?: { uri: string; name: string }[] }) };
}

function world() {
  const dir = mkdtempSync(join(tmpdir(), "aihub-chat-"));
  const worktree = join(dir, "test-project-wt");
  mkdirSync(worktree);
  const t = ctxFor(dir, fakeFetch([]));
  t.ctx.env.OPENCODE_SESSION_ID = ORCHESTRATOR;
  let now = NOW;
  t.ctx.now = () => now;
  return { ...t, dir, worktree, at: (ms: number) => (now = ms) };
}

const record = (env: NodeJS.ProcessEnv) => JSON.parse(readFileSync(chatFile(env, CHAT), "utf8")) as ChatRecord;

describe("aihub chat: a chat of its own next to the orchestrator (opencode 2.4)", () => {
  it("start makes a top-level session in the worktree with the user's words, puts it on the board as a running job and says the outcome comes by itself", async () => {
    const w = world();
    const api = fakeService();
    const criteria = join(w.dir, "criteria.md");
    writeFileSync(criteria, "1. The export has a column order_date.\n");
    const task = 'Bouw de export van orders om in test-project.\nGeen wijzigingen in "legacy".';
    await chat(["start", "--task", task, "--folder", w.worktree, "--title", "test-project: orders export", "--board", "story-a", "--model", "github-copilot/gpt-6-luna", "--agent", "aihub", "--criteria-file", criteria], w.ctx, api.run, BIG);

    const made = api.calls[0];
    expect(made).toMatchObject({ method: "POST", path: "/api/session", body: { title: "test-project: orders export", location: { directory: w.worktree }, agent: "aihub", model: { providerID: "github-copilot", id: "gpt-6-luna" } } });
    expect(made.body).not.toHaveProperty("parentID"); // a chat of its own, never a child of the orchestrator
    const [prompt] = api.prompts();
    expect(prompt.text.startsWith(task)).toBe(true); // word for word, first
    expect(prompt.text).toContain('aihub jobs done --job T1 --board story-a --result "<one line>"');
    expect(prompt.files).toEqual([{ uri: pathToFileURL(criteria).href, name: "criteria.md" }]);

    const job = readJob(boardFor(w.ctx, { board: "story-a" }), "T1");
    expect(job).toMatchObject({ task: "test-project: orders export", state: "running", agent: "chat", session: CHAT, folder: w.worktree });
    expect(record(w.ctx.env)).toMatchObject({ session: CHAT, startedBy: ORCHESTRATOR, notify: true, job: "T1", folder: w.worktree });
    expect(w.lines.join("\n")).toContain(`chat started: "test-project: orders export" (${CHAT}), job T1`);
    expect(w.lines.join("\n")).toContain("its outcome comes into this chat by itself when it ends: end your turn, never poll");
  });

  it("send steers it while it runs; wait says not yet (exit 6), then the answer, and closes the job the chat left open", async () => {
    const w = world();
    const api = fakeService();
    await chat(["start", "--task", "Zoek uit waarom de pipeline van test-project rood is", "--folder", w.worktree, "--board", "story-a"], w.ctx, api.run, BIG);
    // no --agent: the chat gets the agent of the chat that started it
    expect(api.calls.find((c) => c.method === "POST" && c.path === "/api/session")!.body).toMatchObject({ agent: "aihub" });
    w.at(NOW + 60_000);
    await chat(["send", "--text", "Kijk ook naar de run van gisteren"], w.ctx, api.run, BIG);
    expect(api.prompts().at(-1)).toEqual({ text: "Kijk ook naar de run van gisteren" });

    await expect(chat(["wait", "--max", "4s"], w.ctx, api.run)).rejects.toMatchObject({ exitCode: 6, message: expect.stringContaining("still runs") });
    api.finish("Oorzaak: de variabele ORDERS_PATH ontbreekt in de testomgeving.\nGeen wijziging gedaan.", NOW + 120_000);
    w.lines.length = 0;
    await chat(["wait", "--job", "T1", "--board", "story-a"], w.ctx, api.run, BIG);
    expect(w.lines.join("\n")).toMatch(/^done: "Zoek uit waarom de pipeline/);
    expect(w.lines.join("\n")).toContain(`(${CHAT}), job T1\nOorzaak: de variabele ORDERS_PATH ontbreekt`);
    expect(readJob(boardFor(w.ctx, { board: "story-a" }), "T1")).toMatchObject({ state: "done", last: "Oorzaak: de variabele ORDERS_PATH ontbreekt in de testomgeving. Geen wijziging gedaan." });

    w.lines.length = 0;
    await chat(["status", "--session", CHAT], w.ctx, api.run, BIG);
    expect(w.lines[0]).toMatch(/^done {2}"Zoek uit waarom/);
  });

  it("a chat that asks something: wait returns the question (from the folder's status file, no extra request) so the orchestrator can answer it", async () => {
    const w = world();
    const api = fakeService();
    await chat(["start", "--task", "Hernoem de kolom in test-project", "--folder", w.worktree], w.ctx, api.run, BIG);
    const file = agentStatusFile(w.ctx.env, w.worktree);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, JSON.stringify({ schema: 1, directory: w.worktree, session: CHAT, state: "waiting", waitingFor: "input", question: { text: "Welke kolom: order_date of orderdate?" }, updatedAt: new Date(NOW + 5000).toISOString() }));
    const before = api.calls.length;
    await chat(["wait"], w.ctx, api.run, BIG);
    expect(w.lines.at(-1)).toContain("asks: Welke kolom: order_date of orderdate?");
    expect(api.calls.length).toBe(before);
  });

  it("a task too long for one command line goes as a file the service reads, still word for word", async () => {
    const w = world();
    const api = fakeService();
    const long = Array.from({ length: 400 }, (_, i) => `Regel ${i}: "controleer" de export & de import.`).join("\n");
    await chat(["start", "--task", long, "--title", "lange opdracht", "--folder", w.worktree], w.ctx, api.run, BIG);
    const [prompt] = api.prompts();
    expect(prompt.text).toMatch(/^Your task is in the attached file chat-ses_ownchat1-task\.md, word for word: do it\./);
    expect(readFileSync(new URL(prompt.files![0].uri), "utf8").trim()).toBe(long);
  });

  it("the plugin tells the starting chat the outcome once, and again after the next message aihub sent; a question is told too", async () => {
    const w = world();
    const api = fakeService();
    await chat(["start", "--task", "Draai de tests van test-project", "--folder", w.worktree], w.ctx, api.run, BIG);
    const { tellStarter } = await import(pathToFileURL(plugin).href);
    const told: { to: string; text: string }[] = [];
    const send = (to: string, text: string) => told.push({ to, text });
    const ended = { type: "session.execution.succeeded", data: { sessionID: CHAT } };

    tellStarter({ type: "permission.asked", data: { sessionID: CHAT, action: "shell", resources: ["git push"] } }, undefined, send, w.ctx.env, w.worktree);
    expect(told.at(-1)).toMatchObject({ to: ORCHESTRATOR, text: expect.stringContaining("waits for an answer: approval for shell git push") });
    // every folder's plugin sees the event: only the one of the chat's own folder tells it
    expect(tellStarter(ended, undefined, send, w.ctx.env, w.dir)).toBeUndefined();
    tellStarter(ended, "136 tests groen", send, w.ctx.env, w.worktree);
    expect(told.at(-1)).toEqual({ to: ORCHESTRATOR, text: `aihub: your own chat "Draai de tests van test-project" (${CHAT}) is done: 136 tests groen. Tell the user the outcome now (its full answer: aihub chat result --session ${CHAT}).` });
    // the user goes on in that chat himself: its next turns are his, the orchestrator is left alone
    tellStarter(ended, "nog een keer gedraaid", send, w.ctx.env, w.worktree);
    expect(told.length).toBe(2);
    await chat(["send", "--session", CHAT, "--text", "Draai ze ook op de release-branch"], w.ctx, api.run, BIG);
    tellStarter({ type: "session.execution.failed", data: { sessionID: CHAT, error: { message: "model limit" } } }, undefined, send, w.ctx.env, w.worktree);
    expect(told.at(-1)!.text).toContain("stopped on an error: model limit");
    // any other chat ending is nobody's own chat
    expect(tellStarter({ type: "session.execution.succeeded", data: { sessionID: "ses_other" } }, "x", send, w.ctx.env)).toBeUndefined();
  });
});
