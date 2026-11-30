// aihub (opencode 2.0): what the agent of this folder is doing, for the status bar, also without Run End to End or a job:
// working, waiting for the user (an answer or an approval, with the question), done, or stopped on an error. One small JSON
// file per folder in the user's aihub config folder (<config home>/sessions/<key>.agent.json, never in a work folder, so no
// editor sees a change), written only when the state changes, atomically. The top-level session is the state; its subagents
// (a session with a parent) are listed in `children`. No process is started, no network is used, nothing else is read or written.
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

export const CHILD_KEEP_MS = 10 * 60 * 1000;
export const CHILD_MAX = 20;

/** The top-level session of a session (a grandchild counts for the top-level session of its folder). */
function topOf(mem, id) {
  let cur = id;
  for (let i = 0; i < 20 && mem.parent.has(cur); i++) cur = mem.parent.get(cur);
  return cur;
}

/** The subagents for the file: running and waiting ones, finished ones for 10 minutes; at most 20, the newest first. */
function childrenNow(mem, nowMs) {
  const list = [...mem.kids.values()].filter((k) => (k.state !== "done" && k.state !== "error") || nowMs - Date.parse(k.updatedAt) < CHILD_KEEP_MS);
  list.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  return list.slice(0, CHILD_MAX);
}

function stateOf(type, data, base, last) {
  if (type === "session.execution.started" || type === "permission.replied" || type === "form.replied" || type === "form.cancelled" || type === "question.replied" || type === "question.rejected") return { ...base, state: "working" };
  if (type === "form.created" || type === "question.asked") return { ...base, state: "waiting", waitingFor: "input", question: questionOf(data) };
  if (type === "permission.asked")
    return { ...base, state: "waiting", waitingFor: "approval", question: { text: `approval: ${data.action || "permission"} ${oneLine((data.resources || [])[0], 160)}`.trim(), choices: [{ label: "once" }, { label: "reject" }], kind: "permission" } };
  if (type === "session.execution.succeeded") return { ...base, state: "done", ...(last ? { last } : {}) };
  if (type === "session.execution.failed") return { ...base, state: "error", error: oneLine((data.error && (data.error.message || data.error.type)) || "the agent stopped on an error", 200) };
  return undefined;
}

/**
 * One event for the folder `directory`. `mem` remembers the folder's top-level sessions, every subagent (child) with its
 * parent, and the state; `put(status)` writes the file. Only a change of a state (or of a question) writes. The top-level
 * agent's state is the file's state; its subagents (opencode's subagent tool, grandchildren too) are `children`.
 */
export function onStatusEvent(directory, mem, event, put, nowMs = Date.now()) {
  const type = event && event.type;
  const raw = (event && event.data) || {};
  const data = raw.sessionID || !raw.form ? raw : { ...raw, sessionID: raw.form.sessionID };
  const where = event && event.location && event.location.directory;
  const id = data.sessionID;
  if (!id) return;
  if (where !== undefined && !same(where, directory)) return;
  const now = new Date(nowMs).toISOString();
  if (type === "session.created") {
    if (data.parentID) {
      mem.parent.set(id, data.parentID);
      mem.kids.set(id, { session: id, ...(data.agent ? { agent: String(data.agent) } : {}), ...(data.title ? { title: oneLine(data.title, 60) } : {}), state: "running", startedAt: now, updatedAt: now });
      return emit(directory, mem, put, nowMs);
    }
    mem.top.add(id);
    return;
  }
  if (type === "session.text.ended") {
    // the agent's last line, for "done: <what it said>"
    const lines = String(data.text ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!lines.length) return;
    const line = oneLine(lines[lines.length - 1], 120);
    const kid = mem.kids.get(id);
    if (kid) {
      kid.last = line;
      return;
    }
    mem.last[id] = line;
    return;
  }
  const kid = mem.kids.get(id);
  if (kid) {
    const s = stateOf(type, data, {}, kid.last);
    if (!s) return;
    kid.state = s.state === "working" ? "running" : s.state;
    if (s.question) kid.question = s.question;
    else delete kid.question;
    if (s.error) kid.error = s.error;
    else delete kid.error;
    kid.updatedAt = now;
    if (!mem.top.has(topOf(mem, id)) && where === undefined) return;
    return emit(directory, mem, put, nowMs);
  }
  if (where === undefined && !mem.top.has(id)) return;
  mem.top.add(id);
  const next = stateOf(type, data, { schema: 1, directory, session: id, updatedAt: now }, mem.last[id]);
  if (!next) return;
  mem.current = next;
  return emit(directory, mem, put, nowMs);
}

function emit(directory, mem, put, nowMs) {
  const children = childrenNow(mem, nowMs);
  const cur = mem.current || { schema: 1, directory, session: topOf(mem, children[0] ? children[0].session : ""), state: "working", updatedAt: new Date(nowMs).toISOString() };
  const sig = JSON.stringify([cur.state, cur.waitingFor, cur.question && cur.question.text, cur.error, children.map((k) => [k.session, k.state, k.question && k.question.text, k.error])]);
  if (sig === mem.sig) return;
  mem.sig = sig;
  put(children.length ? { ...cur, children } : cur);
}

export default {
  id: "aihub-agent-status",
  setup: async (ctx) => {
    const directory = ctx && ctx.location && ctx.location.directory;
    if (!directory) return;
    const file = agentFile(directory);
    const mem = { top: new Set(), parent: new Map(), kids: new Map(), last: {}, sig: "", current: undefined };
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
