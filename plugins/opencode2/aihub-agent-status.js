// aihub (opencode 2.0): what the agent of this folder is doing, for the status bar, also without Run End to End or a job:
// working, waiting for the user (an answer or an approval, with the question), done, or stopped on an error. One small JSON
// file per folder in the user's aihub config folder (<config home>/sessions/<key>.agent.json, never in a work folder, so no
// editor sees a change), written only when the state changes, atomically. Only top-level sessions count (a subagent has a
// parent). No process is started, no network is used, nothing else is read or written.
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { configHome, folderKey } from "./aihub-session-size.js";

export const agentFile = (directory, env = process.env) => join(configHome(env), "sessions", `${folderKey(directory)}.agent.json`);

const same = (a, b) => typeof a === "string" && typeof b === "string" && a.replace(/[\\/]+$/, "").toLowerCase() === b.replace(/[\\/]+$/, "").toLowerCase();
const oneLine = (s, n) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

function write(file, status) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(status) + "\n", "utf8");
    renameSync(tmp, file);
  } catch {
    // the bar is a convenience: a file that cannot be written leaves the session alone
  }
}

/** The question of a form (opencode 2.0: form.created, the question in fields[0].description, the choices in its options). */
function questionOf(data) {
  const f = data.form && Array.isArray(data.form.fields) && data.form.fields[0];
  if (f) {
    const text = oneLine(f.description || f.title || data.form.title, 300) || "the agent asks a question";
    const choices = (Array.isArray(f.options) ? f.options : []).map((c) => ({ label: oneLine(c.label ?? c.value, 80), ...(c.description ? { description: oneLine(c.description, 160) } : {}) })).filter((c) => c.label);
    return { text, choices, kind: "question" };
  }
  const q = (Array.isArray(data.questions) && data.questions[0]) || data.question || data;
  const text = oneLine(q.question ?? q.text ?? q.header ?? (typeof q === "string" ? q : ""), 300) || "the agent asks a question";
  const raw = q.options ?? q.choices ?? [];
  const choices = Array.isArray(raw) ? raw.map((c) => (typeof c === "string" ? { label: oneLine(c, 80) } : { label: oneLine(c.label ?? c.text ?? c.value, 80), ...(c.description ? { description: oneLine(c.description, 160) } : {}) })).filter((c) => c.label) : [];
  return { text, choices, kind: "question" };
}

/**
 * One event for the folder `directory`. `seen` remembers the folder's top-level sessions and the subagents (children); `st` is
 * the folder's state (kept between events); `put(status)` writes the file. Only a change of state (or of the question) writes.
 */
export function onStatusEvent(directory, mem, event, put) {
  const type = event && event.type;
  const raw = (event && event.data) || {};
  const data = raw.sessionID || !raw.form ? raw : { ...raw, sessionID: raw.form.sessionID };
  const where = event && event.location && event.location.directory;
  const id = data.sessionID;
  if (!id) return;
  if (where !== undefined && !same(where, directory)) return;
  if (type === "session.created") {
    if (data.parentID) mem.children.add(id);
    else mem.top.add(id);
    return;
  }
  if (mem.children.has(id)) return; // a subagent: the orchestrator's state is what the bar shows
  if (where === undefined && !mem.top.has(id)) return;
  mem.top.add(id);
  const now = new Date().toISOString();
  const base = { schema: 1, directory, session: id, updatedAt: now };
  let next;
  if (type === "session.execution.started" || type === "permission.replied" || type === "form.replied" || type === "form.cancelled" || type === "question.replied" || type === "question.rejected") next = { ...base, state: "working" };
  else if (type === "form.created" || type === "question.asked") next = { ...base, state: "waiting", waitingFor: "input", question: questionOf(data) };
  else if (type === "permission.asked")
    next = { ...base, state: "waiting", waitingFor: "approval", question: { text: `approval: ${data.action || "permission"} ${oneLine((data.resources || [])[0], 160)}`.trim(), choices: [{ label: "once" }, { label: "reject" }], kind: "permission" } };
  else if (type === "session.execution.succeeded") next = { ...base, state: "done", ...(mem.last[id] ? { last: mem.last[id] } : {}) };
  else if (type === "session.execution.failed") next = { ...base, state: "error", error: oneLine((data.error && (data.error.message || data.error.type)) || "the agent stopped on an error", 200) };
  else if (type === "session.text.ended") {
    // the agent's last line, for "done: <what it said>"
    const lines = String(data.text ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length) mem.last[id] = oneLine(lines[lines.length - 1], 120);
    return;
  } else return;
  const sig = JSON.stringify([next.state, next.waitingFor, next.question && next.question.text, next.error]);
  if (sig === mem.sig) return;
  mem.sig = sig;
  put(next);
}

export default {
  id: "aihub-agent-status",
  setup: async (ctx) => {
    const directory = ctx && ctx.location && ctx.location.directory;
    if (!directory) return;
    const file = agentFile(directory);
    const mem = { top: new Set(), children: new Set(), last: {}, sig: "" };
    const events = ctx.event.subscribe();
    void (async () => {
      try {
        for await (const event of events) onStatusEvent(directory, mem, event, (s) => write(file, s));
      } catch {
        // the event stream ended (the server stops): nothing to clean up
      }
    })();
  },
};
