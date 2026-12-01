// aihub (opencode 2.0): what the agent of this folder is doing, for the status bar, also without Run End to End or a job:
// working, waiting for the user (an answer or an approval, with the question), done, or stopped on an error. One small JSON
// file per folder in the user's aihub config folder (<config home>/sessions/<key>.agent.json, never in a work folder, so no
// editor sees a change), written only when the state changes, atomically. The top-level session is the state; its subagents
// (a session with a parent) are listed in `children`. No process is started, no network is used, nothing else is read or written.
// A chat that only waited for the user's answer when the opencode server stopped is not resumed after the restart (opencode
// would run every check again and ask the same question): the resume is interrupted and the open question is put in the chat
// once more, without a model call. The user's answer goes on from there.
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

/**
 * opencode 2.4 and later write the restart message and start the resume before a plugin's event stream is open, so the
 * plugin sees neither the message nor the start. The session "context" hook does run before the resume's first model call:
 * when the chat's last message is opencode's restart message and the file before the restart says this chat waited for the
 * user's answer, the resume is interrupted and the open question is put back, once. True when it acted.
 */
export function stopResumeAtContext(mem, sessionID, messages, act, nowMs = Date.now()) {
  const before = mem.before;
  if (!act || !before || before.session !== sessionID || before.state !== "waiting" || before.waitingFor !== "input" || !before.question) return false;
  const last = Array.isArray(messages) ? messages[messages.length - 1] : undefined;
  if (!last || last.type !== "synthetic" || !restartResume(last)) return false;
  mem.before = undefined; // once: the event path below does nothing more for this restart
  mem.quiet = mem.quiet || new Map();
  mem.quiet.set(sessionID, nowMs);
  act.interrupt(sessionID);
  act.say(sessionID, askAgain(before.question));
  return true;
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

function emit(directory, mem, put, nowMs) {
  const children = childrenNow(mem, nowMs);
  const cur = mem.current || { schema: 1, directory, session: topOf(mem, children[0] ? children[0].session : ""), state: "working", updatedAt: new Date(nowMs).toISOString() };
  const newChat = newChatNote(mem, cur.session, nowMs);
  const sig = JSON.stringify([cur.session, cur.goal && [cur.goal.id, cur.goal.status, cur.goal.lastFollowUpAt], cur.state, cur.waitingFor, cur.question && cur.question.text, cur.error, children.map((k) => [k.session, k.state, k.question && k.question.text, k.error]), newChat && Math.floor(newChat.contextTokens / SUGGEST_AGAIN_AFTER)]);
  if (sig === mem.sig) return;
  mem.sig = sig;
  put({ ...cur, ...(newChat ? { newChat } : {}), ...(children.length ? { children } : {}) });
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
    const mem = { top: new Set(), parent: new Map(), kids: new Map(), last: {}, sig: "", current: undefined, before };
    const act = {
      interrupt: (sessionID) => void Promise.resolve(ctx.session.interrupt({ sessionID })).catch(() => {}),
      // a synthetic message without resume: the user sees it, no model call starts
      say: (sessionID, text) => void Promise.resolve(ctx.session.synthetic && ctx.session.synthetic({ sessionID, text, description: "aihub: open question", resume: false })).catch(() => {}),
    };
    // opencode 2.4+: the resume after a restart is stopped before its model call (see stopResumeAtContext)
    if (before && before.state === "waiting" && ctx.session && typeof ctx.session.hook === "function" && typeof ctx.session.context === "function") {
      try {
        await ctx.session.hook("context", async (input) => {
          if (!mem.before || !input || input.sessionID !== mem.before.session) return;
          let messages;
          try {
            messages = await ctx.session.context({ sessionID: input.sessionID });
          } catch {
            return;
          }
          stopResumeAtContext(mem, input.sessionID, messages, act);
        });
      } catch {
        // no context hook in this opencode: the event path below still works where the event comes in time
      }
    }
    const events = ctx.event.subscribe();
    void (async () => {
      try {
        for await (const event of events) onStatusEvent(directory, mem, event, (s) => write(s.directory ? agentFile(s.directory) : file, s), Date.now(), act);
      } catch {
        // the event stream ended (the server stops): nothing to clean up
      }
    })();
  },
};
