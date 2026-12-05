import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { main } from "../src/router.js";
import { agentStatusFile } from "../src/commands/session.js";
import { ctxFor, fakeFetch, tmp } from "./helpers.js";
import { openInVscode, openLinkFile } from "../src/lib/open.js";

const plugin = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "plugins", "opencode2", "aihub-agent-status.js");
type Mem = { top: Set<string>; parent: Map<string, string>; kids: Map<string, unknown>; last: Record<string, string>; sig: string; current?: unknown; before?: unknown };
const newMem = (): Mem => ({ top: new Set(), parent: new Map(), kids: new Map(), last: {}, sig: "" });
const load = async () => (await import(pathToFileURL(plugin).href)) as { onStatusEvent: (d: string, m: Mem, e: unknown, put: (s: unknown) => void, nowMs?: number, act?: { interrupt: (s: string) => void; say: (s: string, t: string) => void }) => void; agentFile: (d: string, env?: NodeJS.ProcessEnv) => string };

describe("the agent status of a folder, for the bar (opencode 2.0 plugin)", () => {
  it("working, waiting with the question, done with its last line, error; a subagent is no state of its own; only changes are written", async () => {
    const m = await load();
    const dir = tmp("aihub-work-");
    const mem = newMem();
    const out: Record<string, unknown>[] = [];
    const ev = (type: string, data: Record<string, unknown>) => m.onStatusEvent(dir, mem, { type, location: { directory: dir }, data }, (s) => out.push(s as Record<string, unknown>));
    ev("session.created", { sessionID: "ses_top" });
    ev("session.created", { sessionID: "ses_kid", parentID: "ses_top" });
    ev("session.execution.started", { sessionID: "ses_top" });
    ev("session.execution.started", { sessionID: "ses_top" }); // the same state: not written again
    ev("session.execution.started", { sessionID: "ses_kid" }); // a subagent: a line in children, not the state
    // opencode 2.0: a question of the agent is a form (form.created, the session inside data.form), answered with form.replied
    ev("form.created", { form: { id: "frm_1", sessionID: "ses_top", title: "Question", metadata: { kind: "question" }, fields: [{ key: "q0", title: "Branch", description: "Which branch?", options: [{ value: "main", label: "main" }, { value: "staging", label: "staging", description: "the integration branch" }] }] } });
    ev("form.replied", { id: "frm_1", sessionID: "ses_top", answer: { q0: "main" } });
    ev("permission.asked", { sessionID: "ses_top", action: "edit", resources: ["C:/x/a.py"] });
    ev("permission.replied", { sessionID: "ses_top" });
    ev("session.text.ended", { sessionID: "ses_top", text: "Done.\nPR !12 is open." });
    ev("session.execution.succeeded", { sessionID: "ses_top" });
    ev("session.execution.failed", { sessionID: "ses_top", error: { message: "EPROTO: TLS handshake failed" } });
    expect(out.map((s) => s.state)).toEqual(["working", "waiting", "working", "waiting", "working", "done", "error"]);
    expect(out[1]).toMatchObject({ waitingFor: "input", question: { text: "Which branch?", choices: [{ label: "main" }, { label: "staging", description: "the integration branch" }], kind: "question" } });
    expect(out[3]).toMatchObject({ waitingFor: "approval", question: { text: "approval: edit C:/x/a.py", kind: "permission" } });
    expect(out[5]).toMatchObject({ state: "done", last: "PR !12 is open.", session: "ses_top", directory: dir });
    expect(out[6]).toMatchObject({ state: "error", error: "EPROTO: TLS handshake failed" });
  });

  it("a big chat: the status file says 'new chat' again each time the chat grew by 50K, without a message in the chat; aihub session status shows it", async () => {
    const m = await load();
    const home = tmp("aihub-cfg-");
    const dir = tmp("aihub-work-");
    const mem = { ...newMem(), env: { AIHUB_CONFIG_HOME: home } };
    const out: Record<string, any>[] = [];
    const said: string[] = [];
    const act = { interrupt: () => {}, say: (_s: string, t: string) => void said.push(t) };
    const ev = (type: string, data: Record<string, unknown>) => m.onStatusEvent(dir, mem, { type, location: { directory: dir }, data }, (s) => out.push(s as Record<string, any>), Date.now(), act);
    const turn = (context: number) => {
      ev("session.execution.started", { sessionID: "ses_top" });
      ev("session.step.ended", { sessionID: "ses_top", tokens: { input: 1_000, cache: { read: context - 1_000, write: 0 } } });
      ev("session.execution.succeeded", { sessionID: "ses_top" });
    };
    turn(120_000);
    expect(out.at(-1)!.newChat).toBeUndefined();
    turn(251_000);
    expect(out.at(-1)).toMatchObject({ state: "done", newChat: { contextTokens: 251_000, line: expect.stringMatching(/^aihub: this chat is big \(251K tokens\)/) } });
    turn(310_000);
    turn(702_000);
    expect(out.filter((s) => s.state === "done").map((s) => s.newChat?.contextTokens)).toEqual([undefined, 251_000, 310_000, 702_000]);
    expect(said).toEqual([]); // nothing in the chat: no model turn, and `opencode run` does not wait for it

    const c = ctxFor(dir, fakeFetch([]).fn);
    c.ctx.env = { ...c.ctx.env, AIHUB_CONFIG_HOME: home };
    const f = agentStatusFile(c.ctx.env, dir);
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, JSON.stringify(out.at(-1)));
    expect(await main(["session", "status", "--folder", dir], c.ctx)).toBe(0);
    expect(c.lines.join("\n")).toMatch(/^done\nnew chat: this chat is big \(702K tokens\)/);
  });

  it("the CLI reads the same file (aihub session status); answer without a session says so", async () => {
    const m = await load();
    const home = tmp("aihub-cfg-");
    const dir = tmp("aihub-work-");
    const env = { AIHUB_CONFIG_HOME: home } as NodeJS.ProcessEnv;
    expect(agentStatusFile(env, dir)).toBe(m.agentFile(dir, env));
    const c = ctxFor(dir, fakeFetch([]).fn);
    c.ctx.env = { ...c.ctx.env, AIHUB_CONFIG_HOME: home };
    expect(await main(["session", "answer", "--folder", dir, "--choice", "1"], c.ctx)).toBe(1);
    expect(c.errs.join("\n")).toContain("no agent session known for");
    const f = agentStatusFile(c.ctx.env, dir);
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, JSON.stringify({ schema: 1, directory: dir, session: "ses_top", state: "waiting", waitingFor: "input", question: { text: "Which branch?", choices: [{ label: "main" }], kind: "question" }, updatedAt: "" }));
    c.lines.length = 0;
    expect(await main(["session", "status", "--folder", dir], c.ctx)).toBe(0);
    expect(c.lines[0]).toBe("waiting: Which branch?");
    void readFileSync;
  });

  it("session status of several folders in one call: a block per folder, --json an array", async () => {
    const home = tmp("aihub-cfg-");
    const [a, b] = [tmp("aihub-work-a-"), tmp("aihub-work-b-")];
    const c = ctxFor(a, fakeFetch([]).fn);
    c.ctx.env = { ...c.ctx.env, AIHUB_CONFIG_HOME: home };
    const f = agentStatusFile(c.ctx.env, a);
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, JSON.stringify({ schema: 1, directory: a, session: "ses_a", state: "working", last: "running the tests", updatedAt: "" }));
    expect(await main(["session", "status", "--folder", a, "--folder", b], c.ctx)).toBe(0);
    expect(c.lines.join("\n")).toBe(`${a}:\n  working: running the tests\n${b}:\n  no agent status for this folder`);
    c.lines.length = 0;
    expect(await main(["session", "status", "--folder", a, "--folder", b, "--json"], c.ctx)).toBe(0);
    expect((JSON.parse(c.lines.join("")) as { directory: string; state: string | null }[]).map((s) => [s.directory, s.state])).toEqual([[a, "working"], [b, null]]);
    expect(await main(["session", "answer", "--folder", a, "--folder", b, "--choice", "1"], c.ctx)).toBe(1);
  });

  it("subagents (opencode's subagent tool, grandchildren too) are children: agent, title, state, question, last line; done ones stay 10 minutes, at most 20", async () => {
    const m = await load();
    const dir = tmp("aihub-work-");
    const mem = newMem();
    const out: Record<string, any>[] = [];
    let now = Date.parse("2026-11-30T10:00:00Z");
    const ev = (type: string, data: Record<string, unknown>) => m.onStatusEvent(dir, mem, { type, location: { directory: dir }, data }, (s) => out.push(s as Record<string, any>), now);
    ev("session.created", { sessionID: "ses_top" });
    ev("session.execution.started", { sessionID: "ses_top" });
    ev("session.created", { sessionID: "ses_kid", parentID: "ses_top", agent: "aihub-repo", title: "test-project: orders module and its tests, the whole lot" });
    ev("session.created", { sessionID: "ses_grand", parentID: "ses_kid", agent: "aihub-tests" });
    expect(out.at(-1)).toMatchObject({ state: "working", session: "ses_top" });
    expect(out.at(-1)!.children.map((k: { session: string }) => k.session).sort()).toEqual(["ses_grand", "ses_kid"]);
    expect(out.at(-1)!.children.find((k: { session: string }) => k.session === "ses_kid")).toMatchObject({ agent: "aihub-repo", title: "test-project: orders module and its tests, the whole lot".slice(0, 60), state: "running" });
    // a subagent waits for an approval: the agent itself keeps working
    ev("permission.asked", { sessionID: "ses_kid", action: "external_directory", resources: ["C:/sets/4088/test-developers/*"] });
    const waiting = out.at(-1)!;
    expect(waiting.state).toBe("working");
    expect(waiting.children.find((k: { session: string }) => k.session === "ses_kid")).toMatchObject({ state: "waiting", question: { kind: "permission", text: "approval: external_directory C:/sets/4088/test-developers/*" } });
    ev("permission.replied", { sessionID: "ses_kid" });
    expect(out.at(-1)!.children.find((k: { session: string }) => k.session === "ses_kid").question).toBeUndefined();
    ev("session.text.ended", { sessionID: "ses_kid", text: "pushed 3 commits" });
    ev("session.execution.succeeded", { sessionID: "ses_kid" });
    expect(out.at(-1)!.children.find((k: { session: string }) => k.session === "ses_kid")).toMatchObject({ state: "done", last: "pushed 3 commits" });
    ev("session.execution.failed", { sessionID: "ses_grand", error: { message: "pytest: 2 failed" } });
    expect(out.at(-1)!.children.find((k: { session: string }) => k.session === "ses_grand")).toMatchObject({ state: "error", error: "pytest: 2 failed" });
    // 11 minutes later the finished ones are gone with the next change
    now += 11 * 60 * 1000;
    ev("session.execution.succeeded", { sessionID: "ses_top" });
    expect(out.at(-1)).toMatchObject({ state: "done" });
    expect(out.at(-1)!.children).toBeUndefined();
    // at most 20 lines
    for (let i = 0; i < 25; i++) ev("session.created", { sessionID: `ses_k${i}`, parentID: "ses_top" });
    expect(out.at(-1)!.children).toHaveLength(20);
  });

  it("aihub session status names running subagents; answer --session refuses a session that is no subagent of the folder", async () => {
    const home = tmp("aihub-cfg-");
    const dir = tmp("aihub-work-");
    const c = ctxFor(dir, fakeFetch([]).fn);
    c.ctx.env = { ...c.ctx.env, AIHUB_CONFIG_HOME: home };
    const f = agentStatusFile(c.ctx.env, dir);
    mkdirSync(dirname(f), { recursive: true });
    const kid = { session: "ses_kid", agent: "aihub-repo", title: "orders module", state: "waiting", question: { text: "approval: shell rm -rf build", choices: [{ label: "once" }, { label: "reject" }], kind: "permission" }, startedAt: "", updatedAt: "" };
    writeFileSync(f, JSON.stringify({ schema: 1, directory: dir, session: "ses_top", state: "working", updatedAt: "", children: [kid, { session: "ses_old", state: "done", startedAt: "", updatedAt: "" }] }));
    expect(await main(["session", "status", "--folder", dir], c.ctx)).toBe(0);
    expect(c.lines.join("\n").split("\n")).toEqual(["working (1 subagent)", "  waiting aihub-repo - orders module: approval: shell rm -rf build (aihub session answer --session ses_kid)", "  done subagent"]);
    expect(await main(["session", "answer", "--folder", dir, "--session", "ses_other", "--choice", "1"], c.ctx)).toBe(1);
    expect(c.errs.join("\n")).toContain("--session ses_other is not a subagent of the agent in");
  });

  // the event payloads below are those of opencode 2.4.2 (logged live in an isolated world, 2026-12-01): the tool name comes
  // with session.tool.input.started, session.tool.called carries only the call id and the input
  it("progress per subagent from its tool events: last action, steps, activeAt, last line and its milestone notes; at most one progress write per 10 s", async () => {
    const m = (await load()) as Awaited<ReturnType<typeof load>> & { PROGRESS_MS: number };
    const dir = tmp("aihub-work-");
    const mem = { ...newMem(), later: (fn: () => void, ms: number) => void pending.push({ fn, ms }), now: () => now } as Mem & { later: unknown };
    const pending: { fn: () => void; ms: number }[] = [];
    const out: Record<string, any>[] = [];
    let now = Date.parse("2026-12-01T10:00:00Z");
    const ev = (type: string, data: Record<string, unknown>) => m.onStatusEvent(dir, mem, { type, location: { directory: dir }, data }, (s) => out.push(JSON.parse(JSON.stringify(s))), now);
    const kid = () => out.at(-1)!.children.find((k: { session: string }) => k.session === "ses_kid");
    ev("session.created", { sessionID: "ses_top" });
    ev("session.execution.started", { sessionID: "ses_top" });
    ev("session.created", { sessionID: "ses_kid", parentID: "ses_top", agent: "aihub-repo", title: "orders module" });
    const writes = out.length;
    now += 2_000;
    ev("session.tool.input.started", { sessionID: "ses_kid", id: "c1", name: "shell" });
    ev("session.tool.called", { sessionID: "ses_kid", id: "c1", input: { command: 'aihub jobs start --id 4088 --job T2' }, executed: false });
    // within 10 s of the last write: nothing written now, one trailing write planned
    expect(out.length).toBe(writes);
    expect(pending).toHaveLength(1);
    now += 3_000;
    ev("session.tool.input.started", { sessionID: "ses_kid", id: "c2", name: "edit" });
    ev("session.tool.called", { sessionID: "ses_kid", id: "c2", input: { path: join(dir, "jobs", "orders.yml"), oldString: "a", newString: "b" } });
    ev("session.tool.success", { sessionID: "ses_kid", id: "c2", content: [] });
    expect(out.length).toBe(writes);
    expect(pending).toHaveLength(1); // still one
    pending.shift()!.fn(); // the trailing write
    expect(out.length).toBe(writes + 1);
    expect(kid()).toMatchObject({ state: "running", job: "T2", board: "4088", tools: 2, action: "edit: jobs/orders.yml" });
    // more than 10 s after that trailing write (made at 10:00:10): written at once, with the note of its own `aihub jobs update --note`
    now += 16_000;
    ev("session.tool.input.started", { sessionID: "ses_kid", id: "c3", name: "shell" });
    ev("session.tool.called", { sessionID: "ses_kid", id: "c3", input: { command: 'cd test-project; aihub jobs update --id 4088 --job T2 --note "tests running: 44 collected"' } });
    expect(out.length).toBe(writes + 2);
    expect(kid().action).toBe('shell: aihub jobs update --id 4088 --job T2 --note "tests ru'); // the leading cd is left out
    expect(kid()).toMatchObject({ tools: 3, notes: [{ text: "tests running: 44 collected" }], activeAt: new Date(now).toISOString() });
    // a failed tool says so; a state change (a question) is written at once, also within 10 s
    ev("session.tool.input.started", { sessionID: "ses_kid", id: "c4", name: "shell" });
    ev("session.tool.called", { sessionID: "ses_kid", id: "c4", input: { command: "pytest tests/orders" } });
    ev("session.tool.failed", { sessionID: "ses_kid", id: "c4", error: { message: "exit 1" } });
    now += 1_000;
    ev("permission.asked", { sessionID: "ses_kid", action: "shell", resources: ["rm -rf build"] });
    expect(out.length).toBe(writes + 3);
    expect(kid()).toMatchObject({ state: "waiting", tools: 4, action: "shell: pytest tests/orders (failed: exit 1)" });
    now += 20_000;
    ev("permission.replied", { sessionID: "ses_kid" });
    ev("session.text.ended", { sessionID: "ses_kid", text: "pushed 70e7838" });
    ev("session.execution.succeeded", { sessionID: "ses_kid" });
    expect(kid()).toMatchObject({ state: "done", last: "pushed 70e7838", notes: [{ text: "tests running: 44 collected" }] });
    expect(m.PROGRESS_MS).toBe(10_000);
  });

  it("the milestone note is read from the subagent's own aihub jobs command (start, update --note/--last, done --result)", async () => {
    const m = (await load()) as unknown as { jobNoteOf: (c: string) => unknown; toolGoal: (n: string, i: unknown, d: string) => string };
    expect(m.jobNoteOf('aihub jobs update --id 4088 --job T1 --note "pushed 70e7838"')).toEqual({ job: "T1", board: "4088", note: "pushed 70e7838" });
    expect(m.jobNoteOf("aihub jobs update --job T3 --last 'tests 12/12 green'")).toEqual({ job: "T3", note: "tests 12/12 green" });
    expect(m.jobNoteOf('aihub jobs done --board fix --job T2 --result "PR !12 updated" --link x')).toEqual({ job: "T2", board: "fix", note: "PR !12 updated" });
    expect(m.jobNoteOf("aihub jobs start --id 4088 --job T1")).toEqual({ job: "T1", board: "4088" });
    expect(m.jobNoteOf("git status")).toBeUndefined();
    expect(m.toolGoal("read", { filePath: "C:/w/a/b.py" }, "C:\\w\\a")).toBe("read: b.py");
    expect(m.toolGoal("subagent", { description: "Add sub", prompt: "long" }, "")).toBe("subagent: Add sub");
    expect(m.toolGoal("shell", { command: "cd C:\\sets\\4088\\test-project; powershell -NoProfile -Command python -m pytest -q" }, "")).toBe("shell: powershell -NoProfile -Command python -m pytest -q");
    expect(m.toolGoal("shell", { command: "cd \"C:/a b\" && npm test" }, "")).toBe("shell: npm test");
  });

  it("aihub session status shows per subagent how long it runs, how long it is quiet, its steps, last action and note", async () => {
    const home = tmp("aihub-cfg-");
    const dir = tmp("aihub-work-");
    const c = ctxFor(dir, fakeFetch([]).fn);
    c.ctx.env = { ...c.ctx.env, AIHUB_CONFIG_HOME: home };
    c.ctx.now = () => Date.parse("2026-12-01T10:05:00Z");
    const f = agentStatusFile(c.ctx.env, dir);
    mkdirSync(dirname(f), { recursive: true });
    const run = { session: "ses_a", agent: "aihub-repo", title: "orders module", job: "T1", state: "running", tools: 42, action: "shell: pytest tests/orders", activeAt: "2026-12-01T10:04:20Z", notes: [{ at: "", text: "tests running: 44 collected" }], startedAt: "2026-12-01T10:01:00Z", updatedAt: "" };
    const quiet = { session: "ses_b", agent: "aihub-tests", title: "criteria tests", state: "running", tools: 3, action: "read: tests/x.py", activeAt: "2026-12-01T10:01:00Z", startedAt: "2026-12-01T10:00:30Z", updatedAt: "" };
    const done = { session: "ses_c", agent: "aihub-pr-text", state: "done", last: "PR text written", tools: 7, startedAt: "", updatedAt: "" };
    writeFileSync(f, JSON.stringify({ schema: 1, directory: dir, session: "ses_top", state: "done", updatedAt: "", children: [run, quiet, done] }));
    expect(await main(["session", "status", "--folder", dir], c.ctx)).toBe(0);
    expect(c.lines.join("\n").split("\n")).toEqual([
      "done (2 subagents)",
      "  running aihub-repo - orders module (T1) · running 4m, quiet 40s · 42 steps · last: shell: pytest tests/orders · note: tests running: 44 collected",
      "  running aihub-tests - criteria tests · running 4m, quiet 4m (!) · 3 steps · last: read: tests/x.py",
      "  done aihub-pr-text: PR text written · 7 steps",
    ]);
    c.lines.length = 0;
    expect(await main(["session", "status", "--folder", dir, "--json"], c.ctx)).toBe(0);
    expect(JSON.parse(c.lines[0]).children[0]).toMatchObject({ action: "shell: pytest tests/orders", tools: 42, notes: [{ text: "tests running: 44 collected" }] });
  });
});

describe("a chat that waited for the user's answer when the opencode server restarted", () => {
  it("is not resumed: the resume is interrupted, the open question is put in the chat once more, and the user's answer goes on", async () => {
    const m = await load();
    const dir = tmp("aihub-work-");
    // the status file before the restart: the chat waited for an answer
    const mem: Mem = { ...newMem(), before: { schema: 1, directory: dir, session: "ses_top", state: "waiting", waitingFor: "input", question: { text: "Which CD reference do you keep?", choices: [{ label: "test branch" }, { label: "main" }], kind: "question" } } };
    const out: Record<string, unknown>[] = [];
    const stopped: string[] = [];
    const said: string[] = [];
    const act = { interrupt: (s: string) => void stopped.push(s), say: (_s: string, t: string) => void said.push(t) };
    let now = 1_000_000;
    const ev = (type: string, data: Record<string, unknown>) => m.onStatusEvent(dir, mem, { type, location: { directory: dir }, data }, (s) => out.push(s as Record<string, unknown>), now, act);
    ev("session.synthetic", { sessionID: "ses_other", description: "Continuing after restart" }); // another chat: resumed as opencode does
    ev("session.synthetic", { sessionID: "ses_top", description: "Continuing after restart", metadata: { notice: "restart" } });
    ev("session.execution.started", { sessionID: "ses_top" });
    expect(stopped).toEqual(["ses_top", "ses_top"]);
    expect(said).toEqual(["aihub: the opencode server restarted while this chat waited for your answer, so nothing was run again. Open question: Which CD reference do you keep? (test branch / main). Answer here to go on."]);
    expect(out).toEqual([]); // the bar still shows the question
    now += 5 * 60_000;
    ev("session.execution.started", { sessionID: "ses_top" }); // the user's answer
    expect(stopped).toHaveLength(2);
    expect(out.map((s) => s.state)).toEqual(["working"]);
    ev("session.synthetic", { sessionID: "ses_top", description: "Continuing after restart" }); // a later restart while it works: resumed
    expect(stopped).toHaveLength(2);
  });

  it("opencode 2.4: the restart message comes before the event stream; the context hook stops the resume before its model call, once (live 2.4.2)", async () => {
    const m = await load();
    const dir = tmp("aihub-work24-");
    const question = { text: "Welke kleur krijgt het rapport?", choices: [{ label: "rood" }, { label: "blauw" }], kind: "question" };
    const mem: Mem = { ...newMem(), before: { schema: 1, directory: dir, session: "ses_q", state: "waiting", waitingFor: "input", question } };
    const stopped: string[] = [];
    const said: string[] = [];
    const act = { interrupt: (s: string) => void stopped.push(s), say: (_s: string, t: string) => void said.push(t) };
    const restart = { type: "synthetic", text: "The server restarted while you were working. Continue from where you left off without repeating completed work.", description: "Continuing after restart", metadata: { notice: "restart" } };
    const history = [{ type: "user", text: "kies een kleur" }, { type: "assistant" }];
    // another chat, or this chat without the restart message last: nothing
    expect(m.stopResumeAtContext(mem, "ses_other", [...history, restart], act)).toBe(false);
    expect(m.stopResumeAtContext(mem, "ses_q", history, act)).toBe(false);
    // the resume of the waiting chat: interrupted, the question once more
    expect(m.stopResumeAtContext(mem, "ses_q", [...history, restart], act)).toBe(true);
    expect(stopped).toEqual(["ses_q"]);
    expect(said).toEqual(["aihub: the opencode server restarted while this chat waited for your answer, so nothing was run again. Open question: Welke kleur krijgt het rapport? (rood / blauw). Answer here to go on."]);
    // once: a second context call, or the restart event arriving late, does nothing more
    expect(m.stopResumeAtContext(mem, "ses_q", [...history, restart], act)).toBe(false);
    m.onStatusEvent(dir, mem, { type: "session.synthetic", location: { directory: dir }, data: { sessionID: "ses_q", ...restart } }, () => {}, Date.now(), act);
    expect(stopped).toEqual(["ses_q"]);
    expect(said).toHaveLength(1);
  });

  it("a chat the user left for another chat in the same folder, a chat left for hours and a big chat are not continued after a restart; the status file says so in one line (live 2.4.2)", async () => {
    const m = (await load()) as unknown as {
      stopResumeAtContext: (mem: unknown, s: string, messages: unknown[], act: unknown, nowMs?: number) => boolean;
      noteNotResumed: (mem: unknown, d: string, s: string, reason: string, line: string, nowMs: number) => Record<string, any>;
      withNotResumed: (mem: unknown, status: Record<string, unknown>) => Record<string, any>;
    };
    const home = tmp("aihub-cfg-");
    const dir = tmp("aihub-work24-");
    // the status file knows only the folder's last chat (ses_new, done); the abandoned chats are not in it
    const fileBefore = { schema: 1, directory: dir, session: "ses_new", state: "done", last: "ok", updatedAt: "2026-12-01T07:00:00.000Z" };
    const mem = { ...newMem(), before: fileBefore, fileBefore };
    const stopped: string[] = [];
    const said: string[] = [];
    let file: Record<string, any> = fileBefore;
    const act = { interrupt: (s: string) => void stopped.push(s), say: (_s: string, t: string) => void said.push(t), note: (s: string, reason: string, line: string, nowMs: number) => void (file = m.noteNotResumed(mem, dir, s, reason, line, nowMs)) };
    const at = Date.parse("2026-12-01T07:59:00Z");
    const restart = { type: "synthetic", text: "The server restarted while you were working. Continue from where you left off without repeating completed work.", description: "Continuing after restart", metadata: { notice: "restart" }, time: { created: at } };
    const tokens = (context: number) => ({ input: 1_000, output: 10, cache: { read: context - 1_000, write: 0 } });
    // what opencode 2.4.2 keeps of a question nobody answered: the tool closed as error/aborted by the restart itself
    const openQuestion = { type: "tool", name: "question", state: { status: "error", input: { questions: [{ question: "Welke branch?", options: [{ label: "main" }, { label: "staging" }] }] }, error: { type: "aborted" } }, time: { created: at - 60_000, ran: at - 60_000, completed: at + 2_000 } };
    const asked = { type: "assistant", time: { created: at - 61_000 }, tokens: tokens(40_000), content: [openQuestion] };
    const working = (agoMs: number, context: number) => ({ type: "assistant", time: { created: at - agoMs }, tokens: tokens(context), content: [{ type: "tool", name: "bash", state: { status: "error", error: { type: "aborted" } }, time: { created: at - agoMs, ran: at - agoMs, completed: at + 2_000 } }] });

    // 1. the abandoned chat with the open question: stopped, although the status file is about another chat
    expect(m.stopResumeAtContext(mem, "ses_left", [{ type: "user", text: "maak de PR" }, asked, restart], act, at)).toBe(true);
    expect(said[0]).toBe("aihub: the opencode server restarted while this chat waited for your answer, so nothing was run again. Open question: Welke branch? (main / staging). Answer here to go on.");
    expect(m.stopResumeAtContext(mem, "ses_left", [asked, restart], act, at)).toBe(false); // once
    // 2. a chat that worked a minute ago and is small: continued as opencode does
    expect(m.stopResumeAtContext(mem, "ses_busy", [working(60_000, 90_000), restart], act, at)).toBe(false);
    // 3. nothing happened in it for 5 hours
    expect(m.stopResumeAtContext(mem, "ses_old", [working(5 * 3600_000, 90_000), restart], act, at)).toBe(true);
    expect(said[1]).toMatch(/not continued by itself: nothing had happened in it for 5 hours\. Say "ga door"/);
    // 4. 420K tokens
    expect(m.stopResumeAtContext(mem, "ses_big", [working(60_000, 420_000), restart], act, at)).toBe(true);
    expect(said[2]).toMatch(/not continued by itself: it holds 420K tokens/);
    expect(stopped).toEqual(["ses_left", "ses_old", "ses_big"]);
    // 5. a big chat that its goal pushed on: the run goes on after the restart (a new chat is the user's choice, never aihub's)
    const goalPush = { type: "synthetic", text: "Continue toward the goal.", metadata: { source: "goal" }, time: { created: at - 120_000 } };
    const stopped2: string[] = [];
    const act2 = { interrupt: (s: string) => void stopped2.push(s), say: () => undefined };
    const mem2 = newMem();
    expect(m.stopResumeAtContext(mem2, "ses_goal", [{ type: "user", text: "ga E2E door" }, goalPush, working(60_000, 420_000), restart], act2, at)).toBe(false);
    expect(m.stopResumeAtContext(mem2, "ses_goal_old", [{ type: "user", text: "ga E2E door" }, goalPush, working(5 * 3600_000, 90_000), restart], act2, at)).toBe(false);
    // a goal follow-up before the user's last message is no running goal of that message
    expect(m.stopResumeAtContext(mem2, "ses_goal_done", [goalPush, { type: "user", text: "iets anders" }, working(60_000, 420_000), restart], act2, at)).toBe(true);
    expect(stopped2).toEqual(["ses_goal_done"]);

    // the status file: the folder's chat as it was, plus one line per chat that was not continued
    expect(file).toMatchObject({ session: "ses_new", state: "done", last: "ok" });
    expect(file.notResumed.map((n: { session: string; reason: string }) => [n.session, n.reason])).toEqual([["ses_big", "big"], ["ses_old", "idle"], ["ses_left", "question"]]);
    const c = ctxFor(dir, fakeFetch([]).fn);
    c.ctx.env = { ...c.ctx.env, AIHUB_CONFIG_HOME: home };
    const f = agentStatusFile(c.ctx.env, dir);
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, JSON.stringify(file));
    expect(await main(["session", "status", "--folder", dir], c.ctx)).toBe(0);
    expect(c.lines.join("\n")).toMatch(/^not continued after the restart \(ses_big\): the opencode server restarted and this chat was not continued by itself: it holds 420K tokens[^\n]*\nnot continued[^\n]*5 hours[^\n]*\nnot continued[^\n]*Open question: Welke branch\?[^\n]*\ndone: ok$/);
    // the user goes on in one of them: its line leaves the file
    expect(m.withNotResumed(mem, { schema: 1, directory: dir, session: "ses_old", state: "working" }).notResumed.map((n: { session: string }) => n.session)).toEqual(["ses_big", "ses_left"]);
  });

  it("a chat left overnight is not continued after a restart, also when opencode put a system message after its restart message", async () => {
    const m = (await load()) as unknown as { stopResumeAtContext: (mem: unknown, s: string, messages: unknown[], act: unknown, nowMs?: number) => boolean };
    const mem = newMem();
    const stopped: string[] = [];
    const said: string[] = [];
    const act = { interrupt: (s: string) => void stopped.push(s), say: (_s: string, t: string) => void said.push(t) };
    const at = Date.parse("2026-12-02T09:21:00Z");
    const restart = { type: "synthetic", description: "Continuing after restart", metadata: { notice: "restart" }, time: { created: at } };
    // what opencode 2.4 added after the restart message in the analysed chat: the date (or the skills) changed overnight
    const dateChanged = { type: "system", metadata: { notice: "instructions" }, description: "Instructions updated: core/date", time: { created: at + 1_000 } };
    const working = (agoMs: number) => ({ type: "assistant", time: { created: at - agoMs }, tokens: { input: 1_000, cache: { read: 30_000, write: 0 } }, content: [{ type: "tool", name: "bash", state: { status: "error" }, time: { created: at - agoMs, ran: at - agoMs } }] });
    const asked = { type: "assistant", time: { created: at - 20 * 3600_000 }, content: [{ type: "tool", name: "question", state: { status: "error", input: { questions: [{ question: "Welke branch?", options: [{ label: "main" }] }] } }, time: { created: at - 20 * 3600_000 } }] };
    expect(m.stopResumeAtContext(mem, "ses_q", [asked, restart, dateChanged], act, at)).toBe(true);
    expect(said[0]).toMatch(/Open question: Welke branch\? \(main\)/);
    // quiet for an hour: one line, no work
    expect(m.stopResumeAtContext(mem, "ses_hour", [working(65 * 60_000), restart, dateChanged], act, at)).toBe(true);
    expect(said[1]).toMatch(/nothing had happened in it for 1 hour\. Say "ga door"/);
    // busy a minute ago: continued as opencode does
    expect(m.stopResumeAtContext(mem, "ses_busy", [working(60_000), restart, dateChanged], act, at)).toBe(false);
    expect(stopped).toEqual(["ses_q", "ses_hour"]);
  });

  it("'Moved to <worktree>': the status follows the chat to the new folder; 'open dit in VS Code' links that window to the same chat", async () => {
    const m = await load();
    const home = tmp("aihub-home-");
    const wt = tmp("aihub-worktree-");
    const out: Record<string, any>[] = [];
    const mem = newMem();
    const ev = (type: string, where: string, data: Record<string, unknown>) => m.onStatusEvent(home, mem, { type, location: { directory: where }, data }, (s) => out.push(s as Record<string, any>));
    ev("session.created", home, { sessionID: "ses_top" });
    ev("session.execution.started", home, { sessionID: "ses_top" });
    ev("session.moved", home, { sessionID: "ses_top", location: { directory: wt } });
    ev("form.created", wt, { form: { sessionID: "ses_top", fields: [{ description: "Which branch?", options: [] }] } });
    expect(out.map((s) => [s.directory === home ? "home" : "worktree", s.state])).toEqual([["home", "working"], ["home", "done"], ["worktree", "working"], ["worktree", "waiting"]]);
    expect(out[1]).toMatchObject({ last: `moved to ${wt}`, movedTo: wt });
    // the chat's size and its budget (the bar shows both) move along; the CLI then reads them with the new folder's key
    const sizePlugin = (await import(pathToFileURL(join(dirname(plugin), "aihub-session-size.js")).href)) as { tracker: (d: string, env: NodeJS.ProcessEnv) => { onEvent: (e: unknown) => void; file: string }; budgetFile: (d: string, env: NodeJS.ProcessEnv) => string; sizeFile: (d: string, env: NodeJS.ProcessEnv) => string };
    const sizeEnv = { AIHUB_CONFIG_HOME: tmp("aihub-cfg-size-") } as NodeJS.ProcessEnv;
    const t = sizePlugin.tracker(home, sizeEnv);
    t.onEvent({ type: "session.execution.started", location: { directory: home }, data: { sessionID: "ses_top" } });
    writeFileSync(sizePlugin.budgetFile(home, sizeEnv), JSON.stringify({ sessionID: "ses_top", limit: 5, step: 5, base: { used: 10, total: 300, quota: "premium", at: 1 } }));
    t.onEvent({ type: "session.moved", location: { directory: home }, data: { sessionID: "ses_top", location: { directory: wt } } });
    expect(JSON.parse(readFileSync(t.file, "utf8"))).toMatchObject({ sessionID: "ses_top", directory: wt });
    expect(JSON.parse(readFileSync(sizePlugin.budgetFile(wt, sizeEnv), "utf8"))).toMatchObject({ sessionID: "ses_top", limit: 5, base: { used: 10 } });
    expect(() => readFileSync(sizePlugin.budgetFile(home, sizeEnv), "utf8")).toThrow();
    // a new chat in the old folder (the terminal the user started in) stays in that folder: its status and size are not the moved chat's
    ev("session.created", home, { sessionID: "ses_new" });
    ev("session.execution.started", home, { sessionID: "ses_new" });
    expect(out.at(-1)).toMatchObject({ session: "ses_new", directory: home, state: "working" });
    t.onEvent({ type: "session.execution.started", location: { directory: home }, data: { sessionID: "ses_new" } });
    expect(JSON.parse(readFileSync(sizePlugin.sizeFile(home, sizeEnv), "utf8"))).toMatchObject({ sessionID: "ses_new", directory: home });
    expect(JSON.parse(readFileSync(sizePlugin.sizeFile(wt, sizeEnv), "utf8"))).toMatchObject({ sessionID: "ses_top" });
    // the agent runs `aihub open vscode` in the worktree: the link names this chat, VS Code gets the folder
    const cfg = tmp("aihub-cfg-");
    mkdirSync(join(cfg, "sessions"), { recursive: true });
    writeFileSync(join(cfg, "sessions", "last-aihub-call.json"), JSON.stringify({ sessionID: "ses_top", directory: wt, at: new Date().toISOString() }));
    const c = ctxFor(wt, fakeFetch([]).fn);
    c.ctx.env = { ...c.ctx.env, AIHUB_CONFIG_HOME: cfg };
    const opened: string[] = [];
    const said = openInVscode(c.ctx, { folder: wt }, (f) => (opened.push(f), true));
    expect(opened).toEqual([wt]);
    expect(said).toContain("continues this chat (session ses_top)");
    expect(JSON.parse(readFileSync(openLinkFile(c.ctx.env, wt), "utf8"))).toMatchObject({ folder: wt, session: "ses_top" });
  });

  it("opencode's own goal (/goal) goes into the folder's status; aihub goal show prints it when there is no aihub goal", async () => {
    const m = await load();
    const dir = tmp("aihub-goal-work-");
    const cfg = tmp("aihub-goal-cfg-");
    const env = { AIHUB_CONFIG_HOME: cfg } as NodeJS.ProcessEnv;
    const mem = newMem();
    const file = m.agentFile(dir, env);
    const put = (st: unknown) => {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(st));
    };
    let t = Date.parse("2026-11-30T20:00:00Z");
    const ev = (type: string, data: Record<string, unknown>) => m.onStatusEvent(dir, mem, { type, location: { directory: dir }, data }, put, t);
    const wrap = (lead: string) => `${lead}\n\nThe goal is set by the user.\n\n<untrusted_objective>\nPR for story A with every test green\n</untrusted_objective>\n\nWork now.`;
    ev("session.created", { sessionID: "ses_top" });
    ev("session.synthetic", { sessionID: "ses_top", text: wrap("A goal is now active for this session. Work toward it until it is complete."), metadata: { source: "goal", goalID: "gol_1" } });
    ev("session.execution.started", { sessionID: "ses_top" });
    t += 60_000;
    ev("session.synthetic", { sessionID: "ses_top", text: wrap("Continue working toward the active goal."), metadata: { source: "goal", goalID: "gol_1" } });
    const st = JSON.parse(readFileSync(file, "utf8"));
    expect(st.goal).toEqual({ id: "gol_1", text: "PR for story A with every test green", setAt: "2026-11-30T20:00:00.000Z", lastFollowUpAt: "2026-11-30T20:01:00.000Z" });
    expect(st.state).toBe("working");
    // aihub goal show in that folder (not a repository, no aihub goal): the opencode goal
    const c = ctxFor(dir, fakeFetch([]).fn);
    c.ctx.env = { ...c.ctx.env, AIHUB_CONFIG_HOME: cfg, AIHUB_AUTOPILOT: "" };
    expect(await main(["goal", "show"], c.ctx)).toBe(0);
    expect(c.lines.at(-1)).toBe("opencode goal: PR for story A with every test green, active since 2026-11-30T20:00:00.000Z, last follow-up 2026-11-30T20:01:00.000Z (opencode itself decides when it is reached; no aihub goal here)");
    expect(await main(["goal", "check", "--json"], c.ctx)).toBe(0);
    expect(JSON.parse(c.lines.at(-1)!)).toMatchObject({ goal: null, opencodeGoal: { id: "gol_1", text: "PR for story A with every test green" } });
    // the same goal message admitted through the inbox (no session.synthetic event): a new goal is recorded too
    t += 60_000;
    ev("session.inbox.enqueued", { sessionID: "ses_top", item: { type: "synthetic", payload: { text: wrap("A goal is now active for this session.").replace("PR for story A", "Release B"), metadata: { source: "goal", goalID: "gol_2" } } } });
    expect(JSON.parse(readFileSync(file, "utf8")).goal).toEqual({ id: "gol_2", text: "Release B with every test green", setAt: "2026-11-30T20:02:00.000Z" });
  });

  it("opencode 2.4: the goal rpc says reached and cleared; a goal belongs to its chat, another chat in the folder does not inherit it (live 2.4.2)", async () => {
    const m = await load();
    const dir = tmp("aihub-goal24-work-");
    const cfg = tmp("aihub-goal24-cfg-");
    const env = { AIHUB_CONFIG_HOME: cfg } as NodeJS.ProcessEnv;
    const mem = newMem();
    const file = m.agentFile(dir, env);
    const put = (st: unknown) => {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(st));
    };
    let t = Date.parse("2026-11-30T22:00:00Z");
    const ev = (type: string, data: Record<string, unknown>) => m.onStatusEvent(dir, mem, { type, location: { directory: dir }, data }, put, t);
    const goal = (status: string, reason?: string) => ({ id: "g1", objective: "Maak klaar.txt met KLAAR", status, rounds: 0, maxRounds: 50, boot: "b", updatedAt: t, ...(reason ? { reason } : {}) });
    const read = () => JSON.parse(readFileSync(file, "utf8"));
    // the order of opencode 2.4.2: rpc changed (active), the goal message through the inbox, the run
    ev("rpc.opencode.goal.changed", { sessionID: "ses_a", goal: goal("active") });
    ev("session.inbox.enqueued", { sessionID: "ses_a", item: { type: "synthetic", payload: { text: "A goal is now active for this session.\n<untrusted_objective>\nMaak klaar.txt met KLAAR\n</untrusted_objective>", metadata: { source: "goal", goalID: "g1" } } } });
    ev("session.execution.started", { sessionID: "ses_a" });
    expect(read()).toMatchObject({ session: "ses_a", state: "working", goal: { id: "g1", text: "Maak klaar.txt met KLAAR", status: "active", setAt: "2026-11-30T22:00:00.000Z" } });
    t += 15_000;
    ev("rpc.opencode.goal.changed", { sessionID: "ses_a", goal: goal("complete", "klaar.txt bestaat met KLAAR") });
    ev("session.execution.succeeded", { sessionID: "ses_a" });
    expect(read().goal).toMatchObject({ status: "reached", reachedAt: "2026-11-30T22:00:15.000Z", reason: "klaar.txt bestaat met KLAAR" });
    const c = ctxFor(dir, fakeFetch([]).fn);
    c.ctx.env = { ...c.ctx.env, AIHUB_CONFIG_HOME: cfg, AIHUB_AUTOPILOT: "" };
    expect(await main(["goal", "show"], c.ctx)).toBe(0);
    expect(c.lines.at(-1)).toBe("opencode goal reached at 2026-11-30T22:00:15.000Z: Maak klaar.txt met KLAAR (opencode: klaar.txt bestaat met KLAAR); nothing left to do for it (no aihub goal here)");
    // a new chat in the same folder: no goal of the other chat
    t += 60_000;
    ev("session.created", { sessionID: "ses_b" });
    ev("session.execution.started", { sessionID: "ses_b" });
    expect(read().session).toBe("ses_b");
    expect(read().goal).toBeUndefined();
    expect(await main(["goal", "show"], c.ctx)).toBe(0);
    expect(c.lines.at(-1)).toMatch(/^no aihub goal here/);
    // the goal of chat b cleared (/goal clear): gone from the file
    ev("rpc.opencode.goal.changed", { sessionID: "ses_b", goal: { ...goal("active"), id: "g2" } });
    expect(read().goal).toMatchObject({ id: "g2", status: "active" });
    ev("rpc.opencode.goal.changed", { sessionID: "ses_b", goal: null });
    expect(read().goal).toBeUndefined();
  });
});
