import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { main } from "../src/router.js";
import { agentStatusFile } from "../src/commands/session.js";
import { ctxFor, fakeFetch, tmp } from "./helpers.js";

const plugin = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "plugins", "opencode2", "aihub-agent-status.js");
type Mem = { top: Set<string>; children: Set<string>; last: Record<string, string>; sig: string };
const load = async () => (await import(pathToFileURL(plugin).href)) as { onStatusEvent: (d: string, m: Mem, e: unknown, put: (s: unknown) => void) => void; agentFile: (d: string, env?: NodeJS.ProcessEnv) => string };

describe("the agent status of a folder, for the bar (opencode 2.0 plugin)", () => {
  it("working, waiting with the question, done with its last line, error; a subagent does not count; only changes are written", async () => {
    const m = await load();
    const dir = tmp("aihub-work-");
    const mem: Mem = { top: new Set(), children: new Set(), last: {}, sig: "" };
    const out: Record<string, unknown>[] = [];
    const ev = (type: string, data: Record<string, unknown>) => m.onStatusEvent(dir, mem, { type, location: { directory: dir }, data }, (s) => out.push(s as Record<string, unknown>));
    ev("session.created", { sessionID: "ses_top" });
    ev("session.created", { sessionID: "ses_kid", parentID: "ses_top" });
    ev("session.execution.started", { sessionID: "ses_top" });
    ev("session.execution.started", { sessionID: "ses_top" }); // the same state: not written again
    ev("session.execution.started", { sessionID: "ses_kid" }); // a subagent: not shown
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
});
