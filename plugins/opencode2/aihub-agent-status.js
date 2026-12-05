// aihub (opencode 2.0): what the agent of this folder is doing, for the status bar, also without Run End to End or a job:
// working, waiting for the user (an answer or an approval, with the question), done, or stopped on an error. One small JSON
// file per folder in the user's aihub config folder (<config home>/sessions/<key>.agent.json, never in a work folder, so no
// editor sees a change), written only when the state changes, atomically. The top-level session is the state; its subagents
// (a session with a parent) are listed in `children`, each with its progress from opencode's own tool events: the last action
// (tool and a short goal), the number of tool steps, when it last did something (activeAt), its last line and its milestone
// notes (its own `aihub jobs update --note`); progress is written at most once per 10 s per file. No process is started, no
// network is used, nothing else is read or written.
// A chat of its own (`aihub chat start`) that ends or asks something is told to the chat that started it: see tellStarter.
// A chat that only waited for the user's answer when the opencode server stopped is not resumed after the restart (opencode
// would run every check again and ask the same question): the resume is interrupted and the open question is put in the chat
// once more, without a model call. The user's answer goes on from there. The same for a chat nobody touched for 1 hour and for
// a chat of 150K tokens or more: opencode would send all of it again at every restart. Whether a chat waited is read from the
// chat itself, so it also holds for a chat the user left for another chat in the same folder; the status file says in one line
// which chat was not continued (`notResumed`).
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { configHome, folderKey, suggestAt, suggestion, SUGGEST_AGAIN_AFTER } from "./aihub-session-size.js";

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
 * opencode's own goal of a chat (`/goal`): opencode puts it in a synthetic message (metadata source "goal", goalID) when it is
 * set ("A goal is now active for this session") and at every follow-up ("Continue working toward the active goal"), the goal
 * itself between <untrusted_objective> tags. opencode 2.4 and later also send `rpc.opencode.goal.changed` ({ sessionID, goal })
 * whenever the goal is set, paused, reached (status "complete", with the reviewer's reason) or cleared (goal null): see
 * goalFromRpc. Older versions send no event when the goal is reached or cleared: the file then says when it was set and when
 * opencode last pushed it on. A goal belongs to its chat (session), never to the folder: another chat there does not inherit it.
 */
export function goalOf(data, nowIso, before) {
  const m = data.metadata || {};
  if (m.source !== "goal") return undefined;
  const text = oneLine((/<untrusted_objective>([\s\S]*?)<\/untrusted_objective>/.exec(String(data.text ?? "")) || [])[1], 300);
  const id = m.goalID ? String(m.goalID) : undefined;
  const same = before && before.id === id;
  const set = /^\s*A goal is now active/i.test(String(data.text ?? ""));
  return { ...(id ? { id } : {}), text: text || (same ? before.text : ""), setAt: same && !set ? before.setAt : nowIso, lastFollowUpAt: set ? undefined : nowIso };
}

/** opencode's goal state (rpc opencode.goal, event "changed") as the file keeps it; null: the goal was cleared. */
export function goalFromRpc(goal, nowIso, before) {
  if (!goal) return null;
  const id = goal.id ? String(goal.id) : undefined;
  const same = before && before.id === id;
  const status = goal.status === "complete" ? "reached" : goal.status === "paused" ? "paused" : "active";
  return {
    ...(id ? { id } : {}),
    text: oneLine(goal.objective, 300) || (same ? before.text : ""),
    setAt: same && before.setAt ? before.setAt : nowIso,
    ...(same && before.lastFollowUpAt ? { lastFollowUpAt: before.lastFollowUpAt } : {}),
    status,
    ...(status === "reached" ? { reachedAt: same && before.reachedAt ? before.reachedAt : nowIso, ...(goal.reason ? { reason: oneLine(goal.reason, 300) } : {}) } : {}),
    ...(status === "paused" && goal.reason ? { reason: oneLine(goal.reason, 300) } : {}),
  };
}

/** The goal of one chat (top-level session) for the file. */
const goalFor = (mem, id) => (mem.goals && id ? mem.goals.get(id) : undefined);

/** The goal of a chat changed: kept for that chat only; the file follows when that chat is the folder's current one. */
function setGoal(mem, id, g, now) {
  mem.goals = mem.goals || new Map();
  if (g) mem.goals.set(id, JSON.parse(JSON.stringify(g))); // without undefined fields
  else mem.goals.delete(id);
  if (mem.current && mem.current.session === id) {
    const { goal: _old, ...rest } = mem.current;
    mem.current = g ? { ...rest, goal: mem.goals.get(id), updatedAt: now } : { ...rest, updatedAt: now };
  }
  mem.sig = "";
}

/** A resume that was interrupted: its execution may start just after the restart event; later work is the user's. */
export const QUIET_MS = 30_000;

/** The open question again, for the chat (the server restarted while it waited for the user). */
export function askAgain(question) {
  const choices = (question.choices || []).map((c) => c.label).filter(Boolean);
  return `aihub: the opencode server restarted while this chat waited for your answer, so nothing was run again. Open question: ${question.text}${choices.length ? ` (${choices.join(" / ")})` : ""}. Answer here to go on.`;
}

/** opencode's resume of a chat after a server restart. */
const restartResume = (data) => (data.metadata && data.metadata.notice === "restart") || data.description === "Continuing after restart";

/** A chat nobody touched for this long before the server restarted is not continued by itself. */
export const RESUME_MAX_IDLE_MS = 3600_000;
/** A chat that holds this many tokens or more is not continued by itself: every turn sends them all again. */
export const RESUME_MAX_CONTEXT_TOKENS = 150_000;

const finite = (list) => list.filter((n) => typeof n === "number" && Number.isFinite(n));

/**
 * Why opencode's resume of a chat after a server restart must not run, read from the chat's own messages (`messages`: its
 * context, opencode's restart message last) and, when it is about this chat, the folder's status file before the restart
 * (`before`). Undefined: the resume runs as opencode does.
 * - question: the chat waited for the user's answer. Its last step is a question that was never answered (the restart closes
 *   the question tool as error/aborted), or the status file says it waited.
 * - idle: nothing happened in the chat for 1 hour or more before the restart.
 * opencode may put a system message after its restart message (the date or the skills changed overnight): that still counts
 * as the restart message being last.
 * - big: the chat holds 150K tokens or more.
 */
export function whyNoResume(messages, before) {
  const all = Array.isArray(messages) ? messages : [];
  let end = all.length;
  while (end > 0 && all[end - 1] && all[end - 1].type === "system") end--;
  const list = all.slice(0, end);
  const last = list[list.length - 1];
  if (!last || last.type !== "synthetic" || !restartResume(last)) return undefined;
  const earlier = list.slice(0, -1).reverse();
  if (before && before.state === "waiting" && before.waitingFor === "input" && before.question) return { reason: "question", question: before.question };
  const prev = earlier.find((m) => m && (m.type === "assistant" || m.type === "user"));
  const parts = prev && prev.type === "assistant" && Array.isArray(prev.content) ? prev.content : [];
  const asked = parts.filter((p) => p && p.type === "tool" && p.name === "question" && !(p.state && p.state.status === "completed")).pop();
  if (asked) return { reason: "question", question: questionOf((asked.state && asked.state.input) || {}) };
  // a chat that its goal pushed on (a goal follow-up after the user's last message) is a run the user asked to go on with:
  // it goes on after a restart, also when it is big or was left alone for hours; a new chat is the user's choice, never aihub's
  const lastUser = list.map((m) => m && m.type).lastIndexOf("user");
  if (list.slice(lastUser + 1).some((m) => m && m.type === "synthetic" && m.metadata && m.metadata.source === "goal")) return undefined;
  // the time a tool finished is the restart itself (it was cut off): when it was created and started counts
  const active = prev ? finite([prev.time && prev.time.created, prev.time && prev.time.firstToken, prev.time && prev.time.streamed, ...parts.flatMap((part) => (part && part.time ? [part.time.created, part.time.ran] : []))]) : [];
  const at = last.time && last.time.created;
  if (active.length && typeof at === "number" && at - Math.max(...active) >= RESUME_MAX_IDLE_MS) return { reason: "idle", idleMs: at - Math.max(...active) };
  const call = earlier.find((m) => m && m.type === "assistant" && m.tokens);
  const contextTokens = call ? finite([call.tokens.input, call.tokens.cache && call.tokens.cache.read, call.tokens.cache && call.tokens.cache.write]).reduce((x, y) => x + y, 0) : 0;
  if (contextTokens >= RESUME_MAX_CONTEXT_TOKENS) return { reason: "big", contextTokens };
  return undefined;
}

/** The line for the chat and the status file: why it was not continued and how the user goes on. */
export function notResumedLine(why) {
  if (why.reason === "question") return askAgain(why.question);
  const hours = Math.max(1, Math.round(why.reason === "idle" ? why.idleMs / 3600_000 : 0));
  const what = why.reason === "idle" ? `nothing had happened in it for ${hours} hour${hours === 1 ? "" : "s"}` : `it holds ${Math.round(why.contextTokens / 1000)}K tokens, and every turn sends them all again`;
  return `aihub: the opencode server restarted and this chat was not continued by itself: ${what}. Say "ga door" (go on) to continue here, or "nieuw gesprek" (new chat) for a handoff to a new chat.`;
}

/**
 * opencode 2.4 and later write the restart message and start the resume before a plugin's event stream is open, so the
 * plugin sees neither the message nor the start. The session "context" hook does run before the resume's first model call:
 * when the chat's last message is opencode's restart message and the chat waited for the user, was left alone for hours or
 * is big (whyNoResume), the resume is interrupted and the chat says why, once, without a model call. True when it acted.
 */
export function stopResumeAtContext(mem, sessionID, messages, act, nowMs = Date.now()) {
  mem.resumeStopped = mem.resumeStopped || new Set();
  if (!act || mem.resumeStopped.has(sessionID)) return false;
  const before = mem.before && mem.before.session === sessionID ? mem.before : undefined;
  const why = whyNoResume(messages, before);
  if (!why) return false;
  mem.resumeStopped.add(sessionID); // once: a second context call does nothing more
  if (before) mem.before = undefined; // the event path below does nothing more for this restart
  mem.quiet = mem.quiet || new Map();
  mem.quiet.set(sessionID, nowMs);
  act.interrupt(sessionID);
  const line = notResumedLine(why);
  act.say(sessionID, line);
  if (act.note) act.note(sessionID, why.reason, line, nowMs);
  return true;
}

/** At most this many chats that were not continued are kept in the status file. */
export const NOT_RESUMED_MAX = 5;

/**
 * The status for the file with the chats that were not continued after a restart (`notResumed`, the newest first): one line
 * each for the bar. A chat leaves the list when it works again (the user went on in it).
 */
export function withNotResumed(mem, status) {
  if (!mem.notResumed || !mem.notResumed.length) return status;
  if (status.state === "working") mem.notResumed = mem.notResumed.filter((n) => n.session !== status.session);
  return mem.notResumed.length ? { ...status, notResumed: mem.notResumed } : status;
}

/**
 * A chat was not continued: noted for the file. When it is the folder's own chat, the file no longer says it works: it is
 * done, with the line as what it said last. Returns the status to write.
 */
export function noteNotResumed(mem, directory, sessionID, reason, line, nowMs) {
  const at = new Date(nowMs).toISOString();
  const text = oneLine(line.replace(/^aihub: /, ""), 300);
  mem.notResumed = [{ session: sessionID, reason, line: text, at }, ...(mem.notResumed || []).filter((n) => n.session !== sessionID)].slice(0, NOT_RESUMED_MAX);
  const cur = mem.current || mem.fileBefore || { schema: 1, directory, session: sessionID, state: "done", updatedAt: at };
  const own = cur.session === sessionID && cur.state === "working";
  if (own) mem.current = { ...cur, state: "done", last: oneLine(text, 120), updatedAt: at };
  mem.sig = "";
  return { ...(own ? mem.current : cur), notResumed: mem.notResumed };
}

export const CHILD_KEEP_MS = 10 * 60 * 1000;
export const CHILD_MAX = 20;

/** The top-level session of a session (a grandchild counts for the top-level session of its folder). */
function topOf(mem, id) {
  let cur = id;
  for (let i = 0; i < 20 && mem.parent.has(cur); i++) cur = mem.parent.get(cur);
  return cur;
}

/** The folder a chat is in now (its top-level session's, after "Moved to"), else this plugin's folder. */
const dirOf = (mem, id, directory) => (mem.dirs && mem.dirs.get(topOf(mem, id))) || directory;

/** The subagents for the file: running and waiting ones, finished ones for 10 minutes; at most 20, the newest first. */
function childrenNow(mem, nowMs) {
  const list = [...mem.kids.values()].filter((k) => (k.state !== "done" && k.state !== "error") || nowMs - Date.parse(k.updatedAt) < CHILD_KEEP_MS);
  list.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  return list.slice(0, CHILD_MAX);
}

/** At most one progress write per file in this time; a change of a state (start, question, done, error) is written at once. */
export const PROGRESS_MS = 10_000;
/** The last milestone notes of a subagent kept in the file (`aihub jobs update --note`), newest last. */
export const NOTES_MAX = 5;

/** Where a tool works on, short: the command, the file (relative to the folder), the pattern, the subagent's task. */
export function toolGoal(name, input, directory) {
  const i = input && typeof input === "object" ? input : {};
  const rel = (p) => {
    const s = String(p).replace(/\\/g, "/");
    const d = String(directory || "").replace(/\\/g, "/").replace(/\/+$/, "");
    return d && s.toLowerCase().startsWith(`${d.toLowerCase()}/`) ? s.slice(d.length + 1) : s;
  };
  // a subagent starts its commands with `cd <its folder>; ` (aihub jobs start prints that): the command itself is what counts
  const cmd = i.command ?? i.cmd;
  const command = cmd === undefined ? undefined : String(cmd).replace(/^\s*(?:(?:cd|Set-Location|pushd)\s+(?:"[^"]*"|'[^']*'|\S+)\s*(?:;|&&)\s*)+/i, "");
  const what = command ?? (i.path ?? i.filePath ?? i.file ? rel(i.path ?? i.filePath ?? i.file) : undefined) ?? i.pattern ?? i.query ?? i.url ?? i.description ?? i.name ?? "";
  return oneLine(`${name || "tool"}${what ? `: ${what}` : ""}`, 60);
}

const quoted = (cmd, flag) => {
  const m = new RegExp(`--${flag}(?:=|\\s+)(?:"((?:[^"\\\\]|\\\\.)*)"|'([^']*)'|(\\S+))`).exec(cmd);
  return m ? (m[1] ?? m[2] ?? m[3]).replace(/\\"/g, '"') : undefined;
};

/** A milestone note of a subagent, read from its own `aihub jobs start|update|done` command (no file, no process). */
export function jobNoteOf(command) {
  const cmd = String(command ?? "");
  const m = /\baihub(?:\.cmd|\.ps1)?\s+jobs\s+(start|update|done)\b/.exec(cmd);
  if (!m) return undefined;
  const rest = cmd.slice(m.index);
  const job = quoted(rest, "job");
  const board = quoted(rest, "id") ?? quoted(rest, "board");
  const note = m[1] === "done" ? quoted(rest, "result") ?? (/\s--failed\b/.test(rest) ? quoted(rest, "reason") : undefined) : quoted(rest, "note") ?? quoted(rest, "last") ?? quoted(rest, "question");
  return { ...(job ? { job } : {}), ...(board ? { board } : {}), ...(note ? { note: oneLine(note, 120) } : {}) };
}

/** A tool event of a subagent: its last action, the number of tool steps, when it last did something, its milestone notes. */
function onKidTool(mem, kid, type, data, nowIso, directory) {
  mem.tools = mem.tools || new Map();
  if (type === "session.tool.input.started") {
    if (data.id) mem.tools.set(data.id, String(data.name || "tool"));
    return false;
  }
  if (type === "session.tool.called") {
    const name = String(data.name || data.tool || mem.tools.get(data.id) || "tool");
    kid.tools = (kid.tools || 0) + 1;
    kid.action = toolGoal(name, data.input, directory);
    kid.activeAt = nowIso;
    const j = name === "shell" || name === "bash" ? jobNoteOf(data.input && (data.input.command ?? data.input.cmd)) : undefined;
    if (j) {
      if (j.job) kid.job = j.job;
      if (j.board) kid.board = j.board;
      if (j.note && (!kid.notes || kid.notes[kid.notes.length - 1].text !== j.note)) kid.notes = [...(kid.notes || []), { at: nowIso, text: j.note }].slice(-NOTES_MAX);
    }
    return true;
  }
  if (type === "session.tool.failed") {
    const name = mem.tools.get(data.id);
    const why = oneLine((data.error && (data.error.message || data.error.type)) || data.message || "failed", 60);
    kid.action = oneLine(`${kid.action || name || "tool"} (failed: ${why})`, 90);
    kid.activeAt = nowIso;
    mem.tools.delete(data.id);
    return true;
  }
  if (type === "session.tool.success") {
    mem.tools.delete(data.id);
    kid.activeAt = nowIso;
    return true;
  }
  if (type === "session.step.ended" || type === "session.step.started") {
    kid.activeAt = nowIso;
    return true;
  }
  return false;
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
export function onStatusEvent(directory, mem, event, put, nowMs = Date.now(), act = undefined) {
  const type = event && event.type;
  const raw = (event && event.data) || {};
  const data = raw.sessionID || !raw.form ? raw : { ...raw, sessionID: raw.form.sessionID };
  const where = event && event.location && event.location.directory;
  const id = data.sessionID;
  if (!id) return;
  // "Moved to <folder>" (opencode 2.0 session.moved): the status follows the chat; the old folder's file says where it went
  if (type === "session.moved" && mem.top.has(topOf(mem, id))) {
    const to = data.location && data.location.directory;
    const top = topOf(mem, id);
    mem.dirs = mem.dirs || new Map();
    const from = mem.dirs.get(top) || directory;
    if (!to || same(to, from)) return;
    mem.dirs.set(top, to);
    const at = new Date(nowMs).toISOString();
    put({ schema: 1, directory: from, session: id, state: "done", last: oneLine(`moved to ${to}`, 120), movedTo: to, updatedAt: at });
    if (!mem.current || mem.current.session !== top) return; // nothing of this chat yet: its first event in the new folder writes its file
    mem.current = { ...mem.current, directory: to, updatedAt: at };
    mem.sig = "";
    return emit(to, mem, put, nowMs);
  }
  if (where !== undefined && !same(where, directory) && !same(where, dirOf(mem, id, directory))) return;
  // the server restarted while this chat only waited for the user's answer (`mem.before`: the file before the restart)
  const before = mem.before;
  if (act && type === "session.synthetic" && restartResume(data) && before && before.session === id && before.state === "waiting" && before.waitingFor === "input" && before.question) {
    mem.quiet = mem.quiet || new Map();
    mem.quiet.set(id, nowMs);
    mem.before = undefined;
    act.interrupt(id);
    act.say(id, askAgain(before.question));
    return;
  }
  if (act && type === "session.execution.started" && mem.quiet && mem.quiet.has(id)) {
    const at = mem.quiet.get(id);
    mem.quiet.delete(id);
    if (nowMs - at < QUIET_MS) return void act.interrupt(id); // the resume itself: the chat keeps waiting for the answer
  }
  // how big the chat is (the tokens of its last model call), for the new-chat note in the file: nothing is written here, the
  // next change of state (the end of the turn) carries it
  if (type === "session.step.ended" && data.tokens && !mem.kids.has(id)) {
    const t = data.tokens;
    const context = [t.input, t.cache && t.cache.read, t.cache && t.cache.write].reduce((sum, n) => sum + (Number.isFinite(n) ? n : 0), 0);
    if (context > 0) (mem.context = mem.context || new Map()).set(id, context);
    return;
  }
  const now = new Date(nowMs).toISOString();
  // the goal message comes as a session.synthetic event, or (a synthetic message admitted through the chat's inbox, as the
  // HTTP API does) only as session.inbox.enqueued with the message as its item
  // opencode 2.4+: the goal's own state (set, paused, reached, cleared) for this chat
  if (type === "rpc.opencode.goal.changed" && !mem.kids.has(id)) {
    mem.top.add(id);
    setGoal(mem, id, goalFromRpc(data.goal, now, goalFor(mem, id)), now);
    return emit(dirOf(mem, id, directory), mem, put, nowMs);
  }
  const item = type === "session.inbox.enqueued" && data.item && data.item.type === "synthetic" ? data.item.payload || {} : undefined;
  if ((type === "session.synthetic" || item) && mem.top.has(id)) {
    const before = goalFor(mem, id);
    const g = goalOf(item ? { text: item.text, metadata: item.metadata } : data, now, before);
    if (g) {
      // the rpc state (2.4+) of the same goal stays; a new goal starts active
      const keep = before && before.id === g.id && before.status ? { status: before.status, ...(before.reachedAt ? { reachedAt: before.reachedAt } : {}), ...(before.reason ? { reason: before.reason } : {}) } : {};
      setGoal(mem, id, { ...g, ...keep }, now);
      return emit(dirOf(mem, id, directory), mem, put, nowMs);
    }
  }
  if (type === "session.created") {
    if (data.parentID) {
      mem.parent.set(id, data.parentID);
      mem.kids.set(id, { session: id, ...(data.agent ? { agent: String(data.agent) } : {}), ...(data.title ? { title: oneLine(data.title, 60) } : {}), state: "running", startedAt: now, updatedAt: now });
      return emit(dirOf(mem, id, directory), mem, put, nowMs);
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
      kid.activeAt = now;
      return emit(dirOf(mem, id, directory), mem, put, nowMs);
    }
    mem.last[id] = line;
    return;
  }
  const kid = mem.kids.get(id);
  if (kid) {
    if (onKidTool(mem, kid, type, data, now, dirOf(mem, id, directory))) {
      if (!mem.top.has(topOf(mem, id)) && where === undefined) return;
      return emit(dirOf(mem, id, directory), mem, put, nowMs);
    }
    const s = stateOf(type, data, {}, kid.last);
    if (!s) return;
    kid.activeAt = now;
    kid.state = s.state === "working" ? "running" : s.state;
    if (s.question) kid.question = s.question;
    else delete kid.question;
    if (s.error) kid.error = s.error;
    else delete kid.error;
    kid.updatedAt = now;
    if (!mem.top.has(topOf(mem, id)) && where === undefined) return;
    return emit(dirOf(mem, id, directory), mem, put, nowMs);
  }
  if (where === undefined && !mem.top.has(id)) return;
  mem.top.add(id);
  const here = dirOf(mem, id, directory);
  const next = stateOf(type, data, { schema: 1, directory: here, session: id, updatedAt: now }, mem.last[id]);
  if (!next) return;
  const goal = goalFor(mem, id);
  mem.current = goal ? { ...next, goal } : next;
  return emit(here, mem, put, nowMs);
}

/**
 * A big chat: the suggestion of a new chat, in the status file (the bar reads it), without a model turn and without a message
 * in the chat (opencode 2.4 queues such a message, and `opencode run` waits for it forever). It stays while the chat is big and
 * the file is written again each time the chat grew by another 50K tokens.
 */
function newChatNote(mem, session, nowMs) {
  const context = mem.context && mem.context.get(session);
  if (!context) return undefined;
  // the user's threshold: read at most once a minute
  if (!mem.suggest || nowMs - mem.suggest.readAt > 60_000) mem.suggest = { at: suggestAt(mem.env || process.env), readAt: nowMs };
  const at = mem.suggest.at;
  return at > 0 && context >= at ? { contextTokens: context, line: suggestion(context) } : undefined;
}

/**
 * Writes the file when something changed. A change of a state (or a question, an error, a subagent that starts or ends) is
 * written at once; progress of a subagent (its last action, tool steps, last line, note) at most once per PROGRESS_MS per
 * file: a change within that time is written by one trailing call (`mem.later`, a one-off timeout), or with the next change.
 */
function emit(directory, mem, put, nowMs) {
  const children = childrenNow(mem, nowMs);
  const cur = mem.current || { schema: 1, directory, session: topOf(mem, children[0] ? children[0].session : ""), state: "working", updatedAt: new Date(nowMs).toISOString() };
  const newChat = newChatNote(mem, cur.session, nowMs);
  const sig = JSON.stringify([cur.session, cur.goal && [cur.goal.id, cur.goal.status, cur.goal.lastFollowUpAt], cur.state, cur.waitingFor, cur.question && cur.question.text, cur.error, children.map((k) => [k.session, k.state, k.question && k.question.text, k.error]), newChat && Math.floor(newChat.contextTokens / SUGGEST_AGAIN_AFTER)]);
  const prog = JSON.stringify(children.map((k) => [k.action, k.tools, k.last, k.activeAt, k.job, k.notes && k.notes.length && k.notes[k.notes.length - 1].text]));
  mem.wrote = mem.wrote || new Map();
  const at = mem.wrote.get(directory);
  if (sig === mem.sig) {
    if (prog === mem.prog) return;
    if (at !== undefined && nowMs - at < PROGRESS_MS) {
      // too soon after the last write: once, a little later (or with the next event after that)
      mem.due = mem.due || new Map();
      if (!mem.due.has(directory) && typeof mem.later === "function") {
        mem.due.set(directory, true);
        mem.later(() => {
          mem.due.delete(directory);
          emit(directory, mem, put, Math.max(typeof mem.now === "function" ? mem.now() : Date.now(), at + PROGRESS_MS));
        }, at + PROGRESS_MS - nowMs);
      }
      return;
    }
  }
  mem.sig = sig;
  mem.prog = prog;
  mem.wrote.set(directory, nowMs);
  put({ ...cur, ...(newChat ? { newChat } : {}), ...(children.length ? { children } : {}) });
}

/** aihub's record of a chat of its own (`aihub chat start`): `<config home>/sessions/chat-<session>.json`. */
export const chatRecordFile = (sessionID, env = process.env) => join(configHome(env), "sessions", `chat-${sessionID}.json`);

/**
 * A chat of its own (`aihub chat start`: a top-level chat another chat started) ended its turn, stopped on an error or asks
 * something: the chat that started it hears that in one line, by itself (`send`: a message in that chat, so one model turn
 * there and no polling). The outcome is told once per message aihub sent to it: the record's `notify` goes off here and
 * `aihub chat send` puts it on again, so a chat the user goes on in himself does not report every turn. One small file read
 * per turn end of a chat (in every folder's plugin, they all see the event); no process, no network. Returns the line that was sent.
 */
export function tellStarter(event, last, send, env = process.env, directory = undefined) {
  const type = event && event.type;
  const ended = type === "session.execution.succeeded" || type === "session.execution.failed";
  const asks = type === "form.created" || type === "question.asked" || type === "permission.asked";
  if (!ended && !asks) return undefined;
  const data = (event && event.data) || {};
  const id = data.sessionID || (data.form && data.form.sessionID);
  if (!id || !/^ses_[A-Za-z0-9]+$/.test(id)) return undefined;
  const file = chatRecordFile(id, env);
  let rec;
  try {
    rec = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return undefined; // not a chat aihub started
  }
  if (!rec || !rec.notify || !rec.startedBy || rec.startedBy === id) return undefined;
  // every folder's plugin sees the event: the one of the chat's own folder tells it (it knows the chat's last line)
  if (directory && rec.folder && !same(rec.folder, directory)) return undefined;
  const name = `"${oneLine(rec.title, 60)}" (${id})`;
  let line;
  if (asks) {
    const what = type === "permission.asked" ? `approval for ${oneLine(`${data.action || "an action"} ${(data.resources || [])[0] || ""}`, 160)}` : questionOf(data).text;
    line = `aihub: your own chat ${name} waits for an answer: ${what}. Answer it from the user's request (aihub chat send --session ${id} --text "<answer>"), else tell the user to answer in that chat.`;
  } else {
    const failed = type === "session.execution.failed";
    const why = oneLine((data.error && (data.error.message || data.error.type)) || "it stopped on an error", 200);
    line = failed
      ? `aihub: your own chat ${name} stopped on an error: ${why}. Tell the user; "aihub chat send --session ${id} --text ga door" lets it go on.`
      : `aihub: your own chat ${name} is done${last ? `: ${oneLine(last, 200).replace(/[.\s]+$/, "")}` : ""}. Tell the user the outcome now (its full answer: aihub chat result --session ${id}).`;
    write(file, { ...rec, notify: false });
  }
  send(rec.startedBy, line);
  return line;
}

export default {
  id: "aihub-agent-status",
  setup: async (ctx) => {
    const directory = ctx && ctx.location && ctx.location.directory;
    if (!directory) return;
    const file = agentFile(directory);
    let before;
    try {
      before = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    } catch {
      // no status yet
    }
    // later: the one trailing progress write (emit), never a repeating timer; it does not keep the server alive
    const later = (fn, ms) => {
      const t = setTimeout(fn, Math.max(0, ms));
      if (t && typeof t.unref === "function") t.unref();
    };
    const mem = { top: new Set(), parent: new Map(), kids: new Map(), last: {}, sig: "", current: undefined, before, later, fileBefore: before };
    const put = (s) => write(s.directory ? agentFile(s.directory) : file, withNotResumed(mem, s));
    const act = {
      interrupt: (sessionID) => void Promise.resolve(ctx.session.interrupt({ sessionID })).catch(() => {}),
      // a synthetic message without resume: the user sees it, no model call starts
      say: (sessionID, text) => void Promise.resolve(ctx.session.synthetic && ctx.session.synthetic({ sessionID, text, description: "aihub: open question", resume: false })).catch(() => {}),
      // one line in the status file: this chat was not continued after the restart
      note: (sessionID, reason, line, nowMs) => write(file, noteNotResumed(mem, directory, sessionID, reason, line, nowMs)),
    };
    // opencode 2.4+: the resume after a restart is stopped before its model call (see stopResumeAtContext). opencode resumes a
    // chat right after the restart, so only the first model call of each chat that existed before is looked at: one read of
    // its messages per chat per server start.
    const looked = new Set();
    if (ctx.session && typeof ctx.session.hook === "function" && typeof ctx.session.context === "function") {
      try {
        await ctx.session.hook("context", async (input) => {
          const sessionID = input && input.sessionID;
          if (!sessionID || looked.has(sessionID)) return;
          looked.add(sessionID);
          let messages;
          try {
            messages = await ctx.session.context({ sessionID });
          } catch {
            return;
          }
          stopResumeAtContext(mem, sessionID, messages, act);
        });
      } catch {
        // no context hook in this opencode: the event path below still works where the event comes in time
      }
    }
    const events = ctx.event.subscribe();
    void (async () => {
      try {
        for await (const event of events) {
          // a chat made after the start is no resume of a restart
          if (event && event.type === "session.created" && event.data && event.data.sessionID) looked.add(event.data.sessionID);
          onStatusEvent(directory, mem, event, put, Date.now(), act);
          // a chat of its own that ends or asks: one line for the chat that started it
          tellStarter(event, event && event.data && mem.last[event.data.sessionID], (sessionID, text) => void Promise.resolve(ctx.session.prompt({ sessionID, text })).catch(() => {}), process.env, directory);
        }
      } catch {
        // the event stream ended (the server stops): nothing to clean up
      }
    })();
  },
};
