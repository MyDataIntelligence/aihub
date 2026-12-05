import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { tmp } from "./helpers.js";

const plugin = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "plugins", "opencode2", "aihub-run-state.js");
type Act = {
  send: (sessionID: string, text: string) => void;
  later: (ms: number, fn: () => void) => void;
  say: (sessionID: string, text: string) => void;
  compact: (sessionID: string) => void;
  interrupt: (sessionID: string) => void;
  todo: { goals: Set<string>; parent: Map<string, string>; running: Set<string>; said: Map<string, unknown> };
  env: NodeJS.ProcessEnv;
};
type Plugin = {
  onEvent: (d: string, s: Set<string>, e: unknown, a?: Act) => void;
  newTodoMem: () => Act["todo"];
  OVERFLOW: RegExp;
  OVERFLOW_GO_ON: string;
  OVERFLOW_SAID: string;
  compactCommand: (sessionID: string, platform?: string) => { command: string; args: string[]; shell: boolean };
};

// what opencode stops a run with when the model's window ran full (its own wording)
const OVERFLOW_ERROR = { message: "Context overflow: prompt token count of 812340 exceeds the limit of 800000. Please start a new session or use /compact to reduce context." };

function world(m: Plugin, o: { runGoal?: boolean } = {}) {
  const dir = tmp("aihub-overflow-");
  if (o.runGoal) writeFileSync(join(dir, ".aihub-run-9.json"), JSON.stringify({ schema: 1, id: 9, running: true, step: 3, total: 6, steps: [], goal: { text: "integration test green", state: "active" }, autopilot: true }));
  const log: string[] = [];
  const act: Act = {
    send: (to, text) => void log.push(`send ${to}: ${text}`),
    later: (_ms, fn) => fn(),
    say: (to, text) => void log.push(`say ${to}: ${text}`),
    compact: (to) => void log.push(`compact ${to}`),
    interrupt: (to) => void log.push(`interrupt ${to}`),
    todo: m.newTodoMem(),
    env: { AIHUB_CONFIG_HOME: tmp("aihub-overflow-config-") },
  };
  const seen = new Set(["ses_a"]);
  let n = 0;
  const ev = (type: string, data: Record<string, unknown>) => m.onEvent(dir, seen, { type, id: `evt_${++n}`, data: { sessionID: "ses_a", ...data } }, act);
  return { dir, log, act, ev };
}

describe("the model's window ran full during a run: summarised, then on; never 'start a new session' (user, 5-12)", () => {
  it("opencode's overflow error is recognised; other errors are not", async () => {
    const m = (await import(pathToFileURL(plugin).href)) as Plugin;
    expect(m.OVERFLOW.test(OVERFLOW_ERROR.message)).toBe(true);
    expect(m.OVERFLOW.test("prompt is too long: 220000 tokens > 200000 maximum")).toBe(true);
    expect(m.OVERFLOW.test("This model's maximum context length is 128000 tokens")).toBe(true);
    expect(m.OVERFLOW.test("TLS handshake timeout")).toBe(false);
    expect(m.OVERFLOW.test("rate limit exceeded")).toBe(false);
  });

  it("with opencode's own /goal: the chat is summarised, and after the summary the goal goes on in the same chat", async () => {
    const m = (await import(pathToFileURL(plugin).href)) as Plugin;
    const t = world(m);
    t.ev("rpc.opencode.goal.changed", { goal: { id: "g1", status: "active", condition: "integration test green" } });
    t.ev("session.execution.failed", { error: OVERFLOW_ERROR });
    expect(t.log).toEqual(["compact ses_a"]);
    // no retry of the same request meanwhile (it would overflow again), and no second summary for the same overflow
    t.ev("session.execution.failed", { error: OVERFLOW_ERROR });
    expect(t.log).toEqual(["compact ses_a"]);
    t.ev("session.compaction.started", { reason: "manual" });
    t.ev("session.compaction.ended", { reason: "manual" });
    expect(t.log).toEqual(["compact ses_a", `send ses_a: ${m.OVERFLOW_GO_ON}`]);
    expect(m.OVERFLOW_GO_ON).toMatch(/a new chat is not needed/);
    // a later summary of opencode's own is no overflow of ours: nothing more is sent
    t.ev("session.compaction.ended", { reason: "auto" });
    expect(t.log).toHaveLength(2);
  });

  it("with the aihub goal of a running run in this folder: the same", async () => {
    const m = (await import(pathToFileURL(plugin).href)) as Plugin;
    const t = world(m, { runGoal: true });
    t.ev("session.execution.failed", { error: OVERFLOW_ERROR });
    t.ev("session.compaction.ended", { reason: "manual" });
    expect(t.log).toEqual(["compact ses_a", `send ses_a: ${m.OVERFLOW_GO_ON}`]);
  });

  it("without a goal: summarised, then one line that says 'ga door' continues here (no model call); a failed summary says /compact", async () => {
    const m = (await import(pathToFileURL(plugin).href)) as Plugin;
    const t = world(m);
    t.ev("session.execution.failed", { error: OVERFLOW_ERROR });
    t.ev("session.compaction.ended", { reason: "manual" });
    expect(t.log).toEqual(["compact ses_a", `say ses_a: ${m.OVERFLOW_SAID}`]);
    const f = world(m);
    f.ev("session.execution.failed", { error: OVERFLOW_ERROR });
    f.ev("session.compaction.failed", { error: { message: "x" } });
    expect(f.log[1]).toMatch(/^say ses_a: aihub: this chat ran over the model's window and the summary failed\. \/compact summarises it here; then say "ga door"\. A new chat is not needed\.$/);
  });

  it("another model error with a goal is still tried again later, as before", async () => {
    const m = (await import(pathToFileURL(plugin).href)) as Plugin;
    const t = world(m, { runGoal: true });
    t.ev("session.execution.failed", { error: { message: "TLS handshake timeout" } });
    expect(t.log).toEqual(["send ses_a: The last attempt stopped on an error (TLS handshake timeout). Go on where you were."]);
  });

  it("the summary is asked through opencode's own api, with only a clean session id on the command line", async () => {
    const m = (await import(pathToFileURL(plugin).href)) as Plugin;
    expect(m.compactCommand("ses_abc123", "linux")).toEqual({ command: "opencode", args: ["api", "POST", "/api/session/ses_abc123/compact", "--data", "{}"], shell: false });
    expect(m.compactCommand('ses_x"&calc', "win32").command).toBe("opencode api POST /api/session/ses_xcalc/compact --data {}");
  });
});
