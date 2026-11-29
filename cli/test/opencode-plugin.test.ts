import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { main } from "../src/router.js";
import { ctxFor, fakeFetch, tmp } from "./helpers.js";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const plugin = join(repo, "plugins", "opencode", "aihub-run-state.js");

type Hooks = { event: (a: { event: { type: string } }) => Promise<void> };
async function load(directory: string): Promise<Hooks> {
  const m = (await import(pathToFileURL(plugin).href)) as { AihubRunState: (a: { directory: string }) => Promise<Hooks> };
  return m.AihubRunState({ directory });
}
const run = (dir: string, id: number) => JSON.parse(readFileSync(join(dir, `.aihub-run-${id}.json`), "utf8"));

describe("the opencode plugin: the run state says when opencode waits for the user", () => {
  it("a permission prompt and a question mark the running run; the answer clears it", async () => {
    const dir = tmp("aihub-set-");
    writeFileSync(join(dir, ".aihub-run-7.json"), JSON.stringify({ schema: 1, id: 7, running: true, step: 3, total: 8, label: "Bouwen", steps: [] }));
    const h = await load(dir);
    await h.event({ event: { type: "permission.asked" } });
    expect(run(dir, 7)).toMatchObject({ waiting: true, waitingFor: "approval", step: 3 });
    await h.event({ event: { type: "permission.replied" } });
    expect(run(dir, 7).waiting).toBeUndefined();
    await h.event({ event: { type: "question.asked" } });
    expect(run(dir, 7)).toMatchObject({ waiting: true, waitingFor: "input" });
    await h.event({ event: { type: "question.rejected" } });
    expect(run(dir, 7).waiting).toBeUndefined();
  });

  it("reads a run file with a BOM (saved by an editor)", async () => {
    const dir = tmp("aihub-set-");
    writeFileSync(join(dir, ".aihub-run-6.json"), "\uFEFF" + JSON.stringify({ id: 6, running: true }));
    const h = await load(dir);
    await h.event({ event: { type: "permission.asked" } });
    expect(run(dir, 6).waitingFor).toBe("approval");
  });

  it("leaves a plan stop, a run that is not running, and other events alone", async () => {
    const dir = tmp("aihub-set-");
    writeFileSync(join(dir, ".aihub-run-8.json"), JSON.stringify({ id: 8, running: true, waiting: true, waitingFor: "plan", planFile: "p.md" }));
    writeFileSync(join(dir, ".aihub-run-9.json"), JSON.stringify({ id: 9, running: false }));
    const h = await load(dir);
    await h.event({ event: { type: "permission.replied" } });
    expect(run(dir, 8)).toMatchObject({ waiting: true, waitingFor: "plan" });
    await h.event({ event: { type: "permission.asked" } });
    expect(run(dir, 9).waiting).toBeUndefined();
    await h.event({ event: { type: "permission.asked" } });
    expect(run(dir, 8).waitingFor).toBe("plan"); // the agent's own plan stop stays what it is
    await load(join(dir, "missing")).then((x) => x.event({ event: { type: "permission.asked" } })); // no folder: nothing breaks
  });

  it("a session error gives the reason; the turn ending without a word is waiting for input; new work clears both", async () => {
    const dir = tmp("aihub-set-");
    writeFileSync(join(dir, ".aihub-run-5.json"), JSON.stringify({ id: 5, running: true, step: 2, total: 8, label: "build" }));
    const h = await load(dir);
    await h.event({ event: { type: "session.error", properties: { error: { name: "UnknownError", data: { message: "EPROTO: TLS handshake failed" } } } } } as never);
    expect(run(dir, 5)).toMatchObject({ running: true, error: "EPROTO: TLS handshake failed", step: 2 });
    await h.event({ event: { type: "session.idle" } });
    expect(run(dir, 5).waiting).toBeUndefined(); // an error keeps its reason, not "waiting"
    await h.event({ event: { type: "session.status", properties: { status: { type: "busy" } } } } as never);
    expect(run(dir, 5).error).toBeUndefined();
    await h.event({ event: { type: "session.status", properties: { status: { type: "idle" } } } } as never);
    expect(run(dir, 5)).toMatchObject({ waiting: true, waitingFor: "input", waitingBy: "idle" });
    await h.event({ event: { type: "session.status", properties: { status: { type: "busy" } } } } as never);
    expect(run(dir, 5).waiting).toBeUndefined();
  });

  it("aihub skills install puts the plugin in opencode's plugin folder, with the aihub marker as a JS comment", async () => {
    const h = tmp("aihub-home-");
    const { ctx } = ctxFor(tmp(), fakeFetch([]).fn);
    ctx.env = { HOME: h, USERPROFILE: h, AIHUB_CONFIG_HOME: join(h, ".config", "aihub"), AIHUB_OPENCODE_VERSION: "1.19.6" };
    expect(await main(["skills", "install", "--client", "opencode"], ctx)).toBe(0);
    const f = join(h, ".config", "opencode", "plugin", "aihub-run-state.js");
    expect(existsSync(f)).toBe(true);
    expect(readFileSync(f, "utf8")).toMatch(/^\/\/ aihub \S+\n/);
    expect(await main(["skills", "uninstall", "--client", "opencode"], ctx)).toBe(0);
    expect(existsSync(f)).toBe(false);
  });
});

const plugin2 = join(repo, "plugins", "opencode2", "aihub-run-state.js");
type OnEvent = (directory: string, sessions: Set<string>, event: unknown) => void;
const loc = (directory: string) => ({ location: { directory } });

describe("the opencode 2.0 plugin: the same run state from 2.0's events, only for this folder's sessions", () => {
  it("2.0 loads a default definition with an id and setup; permission, failed and succeeded executions are read like 1.x", async () => {
    const m = (await import(pathToFileURL(plugin2).href)) as { default: { id: string; setup: unknown }; onEvent: OnEvent };
    expect(m.default.id).toBe("aihub-run-state");
    expect(typeof m.default.setup).toBe("function");
    const dir = tmp("aihub-set-");
    writeFileSync(join(dir, ".aihub-run-7.json"), JSON.stringify({ schema: 1, id: 7, running: true, step: 3, total: 8, label: "Bouwen", steps: [] }));
    const seen = new Set<string>();
    m.onEvent(dir, seen, { type: "session.execution.started", data: { sessionID: "ses_1" } }); // no location, unknown session: not ours
    m.onEvent(dir, seen, { type: "permission.asked", ...loc(dir), data: { sessionID: "ses_1", action: "shell" } });
    expect(run(dir, 7)).toMatchObject({ waiting: true, waitingFor: "approval", step: 3 });
    m.onEvent(dir, seen, { type: "permission.replied", ...loc(dir), data: { sessionID: "ses_1", reply: "once" } });
    expect(run(dir, 7).waiting).toBeUndefined();
    // the event of a failed execution has no location: the session tells it is this folder's
    m.onEvent(dir, seen, { type: "session.execution.failed", data: { sessionID: "ses_1", error: { type: "provider.transport", message: "ConnectionRefused: Unable to connect." } } });
    expect(run(dir, 7).error).toBe("ConnectionRefused: Unable to connect.");
    m.onEvent(dir, seen, { type: "session.execution.started", data: { sessionID: "ses_1" } });
    expect(run(dir, 7).error).toBeUndefined();
    m.onEvent(dir, seen, { type: "session.execution.succeeded", data: { sessionID: "ses_1" } });
    expect(run(dir, 7)).toMatchObject({ waiting: true, waitingFor: "input", waitingBy: "idle" });
  });

  it("a question of the agent is a form in 2.0 (form.created / form.replied): the run waits for input, the answer clears it", async () => {
    const m = (await import(pathToFileURL(plugin2).href)) as { onEvent: OnEvent };
    const dir = tmp("aihub-set-");
    writeFileSync(join(dir, ".aihub-run-6.json"), JSON.stringify({ schema: 1, id: 6, running: true, step: 1, total: 2, label: "x", steps: [] }));
    const seen = new Set<string>();
    m.onEvent(dir, seen, { type: "form.created", location: { directory: dir }, data: { form: { id: "frm_1", sessionID: "ses_q", fields: [{ key: "q0", description: "Which branch?" }] } } });
    expect(run(dir, 6)).toMatchObject({ waiting: true, waitingFor: "input" });
    m.onEvent(dir, seen, { type: "form.replied", data: { id: "frm_1", sessionID: "ses_q", answer: { q0: "main" } } });
    expect(run(dir, 6).waiting).toBeUndefined();
  });

  it("an event of another folder or of an unknown session (one 2.0 server serves every folder) changes nothing", async () => {
    const m = (await import(pathToFileURL(plugin2).href)) as { onEvent: OnEvent };
    const dir = tmp("aihub-set-");
    writeFileSync(join(dir, ".aihub-run-8.json"), JSON.stringify({ schema: 1, id: 8, running: true, step: 1, total: 2, label: "x", steps: [] }));
    const seen = new Set<string>();
    m.onEvent(dir, seen, { type: "permission.asked", ...loc(tmp("other-")), data: { sessionID: "ses_9" } });
    m.onEvent(dir, seen, { type: "session.execution.failed", data: { sessionID: "ses_9", error: { message: "x" } } });
    expect(run(dir, 8).waiting).toBeUndefined();
    expect(run(dir, 8).error).toBeUndefined();
  });

  it("aihub skills install with the 2.0 preview (opencode2 v0.0.0-beta-…) installs the 2.0 plugin and 2.0 agents", async () => {
    const h = tmp("aihub-home-");
    const { ctx } = ctxFor(tmp(), fakeFetch([]).fn);
    ctx.env = { HOME: h, USERPROFILE: h, AIHUB_CONFIG_HOME: join(h, ".config", "aihub"), AIHUB_OPENCODE_VERSION: "opencode2 v0.0.0-beta-19271" };
    expect(await main(["skills", "install", "--client", "opencode"], ctx)).toBe(0);
    const text = readFileSync(join(h, ".config", "opencode", "plugin", "aihub-run-state.js"), "utf8");
    expect(text).toContain("export default {");
    expect(text).toContain('id: "aihub-run-state"');
    expect(existsSync(join(h, ".config", "opencode", "agents", "aihub.md"))).toBe(true);
  });
});

describe("the opencode 2.0 plugin with a goal: the agent goes on until the goal is reached", () => {
  type Act = { send: (sessionID: string, text: string) => void; later: (ms: number, fn: () => void) => void };
  type OnEventAct = (directory: string, sessions: Set<string>, event: unknown, act?: Act) => void;
  const setup = (over: Record<string, unknown> = {}) => {
    const dir = tmp("aihub-set-");
    writeFileSync(join(dir, ".aihub-run-9.json"), JSON.stringify({ schema: 1, id: 9, running: true, step: 2, total: 6, label: "Bouwen", steps: [], goal: { text: "PR with every criterion proven", state: "active" }, autopilot: true, ...over }));
    const sent: string[] = [];
    const timers: number[] = [];
    const act: Act = { send: (_s, t) => void sent.push(t), later: (ms, fn) => (timers.push(ms), fn()) };
    return { dir, sent, timers, act, seen: new Set<string>(["ses_1"]) };
  };
  const load = async () => (await import(pathToFileURL(plugin2).href)) as { onEvent: OnEventAct };
  const ended = { type: "session.execution.succeeded", data: { sessionID: "ses_1" } };

  it("a turn that ends before the goal: a follow-up in the same session, not 'waits for input'", async () => {
    const m = await load();
    const t = setup();
    m.onEvent(t.dir, t.seen, ended, t.act);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toContain("The goal is not reached yet: PR with every criterion proven. Go on with the next task");
    expect(run(t.dir, 9).waiting).toBeUndefined();
  });

  it("no progress: a different approach on the second follow-up, blocked after three, never a question", async () => {
    const m = await load();
    const t = setup();
    for (let i = 0; i < 4; i++) m.onEvent(t.dir, t.seen, ended, t.act);
    expect(t.sent).toHaveLength(3);
    expect(t.sent[1]).toContain("Take a different approach");
    expect(run(t.dir, 9).blocked).toBe("no progress after 3 follow-ups");
    // progress (a new step) counts again from one
    const f = join(t.dir, ".aihub-run-9.json");
    writeFileSync(f, JSON.stringify({ ...run(t.dir, 9), blocked: undefined, step: 3 }));
    m.onEvent(t.dir, t.seen, ended, t.act);
    expect(run(t.dir, 9).nudge.count).toBe(1);
  });

  it("one event, one follow-up: the same event twice (the plugin loaded twice) sends once and is not 'waits for input'", async () => {
    const m = await load();
    const t = setup();
    const e = { id: "evt_1", ...ended };
    m.onEvent(t.dir, t.seen, e, t.act);
    m.onEvent(t.dir, t.seen, e, t.act);
    expect(t.sent).toHaveLength(1);
    expect(run(t.dir, 9).waiting).toBeUndefined();
  });

  it("a commit in a repository of the set counts as progress (the agent did not update its steps)", async () => {
    const m = await load();
    const t = setup();
    const repo = join(t.dir, "repo-a");
    const { execFileSync } = await import("node:child_process");
    const git = (...a: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@x", ...a], { stdio: "ignore" });
    execFileSync("git", ["init", "-q", repo]);
    git("commit", "-q", "--allow-empty", "-m", "one");
    m.onEvent(t.dir, t.seen, ended, t.act);
    m.onEvent(t.dir, t.seen, ended, t.act);
    expect(run(t.dir, 9).nudge.count).toBe(2);
    await new Promise((r) => setTimeout(r, 30));
    git("commit", "-q", "--allow-empty", "-m", "two");
    m.onEvent(t.dir, t.seen, ended, t.act);
    expect(run(t.dir, 9).nudge.count).toBe(1);
  });

  it("nothing is sent when the goal is done or paused, the run was stopped, or the user must answer", async () => {
    const m = await load();
    for (const over of [{ goal: { text: "x", state: "done" } }, { goal: { text: "x", state: "paused" } }, { stopped: true }, { waiting: true, waitingFor: "plan", planFile: "p.md" }, { waiting: true, waitingFor: "approval", waitingBy: "opencode" }]) {
      const t = setup(over);
      m.onEvent(t.dir, t.seen, ended, t.act);
      expect(t.sent, JSON.stringify(over)).toEqual([]);
    }
  });

  it("a model error: tried again after 30 s, 2 min and 10 min, then the error stays", async () => {
    const m = await load();
    const t = setup();
    const failed = { type: "session.execution.failed", data: { sessionID: "ses_1", error: { message: "EPROTO: TLS handshake failed" } } };
    for (let i = 0; i < 4; i++) m.onEvent(t.dir, t.seen, failed, t.act);
    expect(t.timers).toEqual([30_000, 120_000, 600_000]);
    expect(t.sent[0]).toBe("The last attempt stopped on an error (EPROTO: TLS handshake failed). Go on where you were.");
    expect(run(t.dir, 9).error).toBe("EPROTO: TLS handshake failed");
  });
});

describe("the opencode 2.0 plugin: a subagent's permission prompt shows on the board", () => {
  it("the running job whose folder holds the path waits with the prompt; the answer lets it run again", async () => {
    const m = (await import(pathToFileURL(plugin2).href)) as { onEvent: (d: string, s: Set<string>, e: unknown) => void };
    const { mkdirSync } = await import("node:fs");
    const dir = tmp("aihub-set-");
    const repo = join(dir, "test-developers");
    mkdirSync(join(dir, ".aihub-jobs-4079"), { recursive: true });
    mkdirSync(repo, { recursive: true });
    const jf = join(dir, ".aihub-jobs-4079", "T2.json");
    writeFileSync(jf, JSON.stringify({ schema: 1, id: "T2", rev: 3, task: "test-developers", agent: "aihub-repo", folder: repo, state: "running", updatedAt: "" }));
    const seen = new Set<string>();
    m.onEvent(dir, seen, { type: "permission.asked", location: { directory: dir }, data: { id: "per_1", sessionID: "ses_k", action: "edit", resources: [`${repo.replace(/\\/g, "/")}/bench/x.py`] } });
    const w = JSON.parse(readFileSync(jf, "utf8"));
    expect(w).toMatchObject({ state: "waiting", permission: "per_1", session: "ses_k", rev: 4, question: { kind: "permission" } });
    expect(w.question.text).toMatch(/^approval: edit .*bench\/x\.py$/);
    m.onEvent(dir, seen, { type: "permission.replied", location: { directory: dir }, data: { sessionID: "ses_k", requestID: "per_1", reply: "once" } });
    expect(JSON.parse(readFileSync(jf, "utf8"))).toMatchObject({ state: "running", rev: 5 });
    expect(JSON.parse(readFileSync(jf, "utf8")).question).toBeUndefined();
  });
});

describe("the opencode 2.0 plugin: a subagent's tool call that hangs is interrupted", () => {
  it("after 10 minutes the subagent's session is interrupted once; a finished call or a top-level session is left alone", async () => {
    const m = (await import(pathToFileURL(plugin2).href)) as { toolWatch: (i: (s: string, n: string) => void, now: () => number, every: (fn: () => void, ms: number) => unknown) => { onEvent: (e: unknown) => void; tick: () => void; open: Map<string, unknown> }; HUNG_TOOL_MS: number };
    let t = 0;
    const stopped: string[] = [];
    const w = m.toolWatch((s, n) => void stopped.push(`${s}:${n}`), () => t, () => ({ unref() {} }));
    w.onEvent({ type: "session.created", data: { sessionID: "ses_kid", parentID: "ses_top" } });
    w.onEvent({ type: "session.tool.input.started", data: { sessionID: "ses_kid", id: "c1", name: "patch" } });
    w.onEvent({ type: "session.tool.called", data: { sessionID: "ses_kid", id: "c1" } });
    w.onEvent({ type: "session.tool.called", data: { sessionID: "ses_kid", id: "c2" } });
    w.onEvent({ type: "session.tool.success", data: { sessionID: "ses_kid", id: "c2" } });
    w.onEvent({ type: "session.tool.called", data: { sessionID: "ses_top", id: "c3" } }); // the orchestrator itself: not watched
    t = m.HUNG_TOOL_MS - 1;
    w.tick();
    expect(stopped).toEqual([]);
    t = m.HUNG_TOOL_MS + 1;
    w.tick();
    w.tick();
    expect(stopped).toEqual(["ses_kid:patch"]);
    expect(w.open.size).toBe(0);
  });
});

describe("the opencode 2.0 plugin: a permission outside every job folder (a garbled path) is matched by the session's job", () => {
  it("the session ran aihub jobs start --job T3: its permission prompt puts T3 on waiting", async () => {
    const m = (await import(pathToFileURL(plugin2).href)) as { onEvent: (d: string, s: Set<string>, e: unknown) => void };
    const { mkdirSync } = await import("node:fs");
    const dir = tmp("aihub-set-");
    mkdirSync(join(dir, ".aihub-jobs-9"), { recursive: true });
    const jf = join(dir, ".aihub-jobs-9", "T3.json");
    writeFileSync(jf, JSON.stringify({ schema: 1, id: "T3", rev: 1, task: "consumer", agent: "aihub-repo", folder: join(dir, "test-consumer"), state: "running", updatedAt: "" }));
    const seen = new Set<string>();
    m.onEvent(dir, seen, { type: "session.tool.called", location: { directory: dir }, data: { sessionID: "ses_c", id: "t1", input: { command: "aihub jobs start --id 9 --job T3" } } });
    m.onEvent(dir, seen, { type: "permission.asked", location: { directory: dir }, data: { id: "per_9", sessionID: "ses_c", action: "external_directory", resources: ["C:/x/build/aihub-bench-f178c4-g3/test-consumer/*"] } });
    expect(JSON.parse(readFileSync(jf, "utf8"))).toMatchObject({ state: "waiting", permission: "per_9", question: { kind: "permission" } });
  });
});
