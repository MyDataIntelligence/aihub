import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { configHome } from "./configHome.js";
import type { Ctx } from "./context.js";
import { AihubError } from "./errors.js";
import { renameInPlace, withFileLock } from "./fileLock.js";
import { ACTIVE_WORKING_MS } from "./otherChats.js";

/**
 * The to-do list of a chat. It is off until the user asks for one ("maak een takenlijst", "zet dit op een lijst", "plan dit
 * eerst"): without a list one request is one task and a later message steers it. A list the user asked for has one point per
 * order, in the user's own words and in the order asked; the agent works it down and closes each point in one call.
 *
 * The list is strictly of one chat: its key is the chat's session id (`<config home>/todo/chat-<session>.json`), so two chats
 * in the same folder or on the same story never share a point and a new chat starts empty. Without a session id there is no
 * list. A new chat takes the open points of an earlier one only when the user asks (`aihub resume`, `aihub todo take`).
 * Kept in the user's aihub config folder, never in a work folder, so no editor sees a change; no git process, no network; a
 * file is written only when something changed. `<config home>/sessions/todo-<session>.json` holds the counts and the open
 * lines of that chat's list for the opencode plugin, the bar and `aihub session status`.
 */

export const TODO_STATES = ["open", "doing", "waiting", "done", "dropped"] as const;
export type TodoState = (typeof TODO_STATES)[number];

export interface TodoItem {
  n: number;
  /** the user's own words for this point, never a summary */
  text: string;
  /** how the agent checks that it is done */
  check?: string;
  state: TodoState;
  /** done: what was done; waiting or dropped: why */
  note?: string;
  /** the job of the board that does it (a subagent) */
  job?: string;
  /** a review thread of a pull request (lib/reviewTodos.ts): which one, and how many comments it had when last seen */
  review?: { pr: number; thread: number; seen: number; repo?: string; sonar?: string };
  addedAt: string;
  closedAt?: string;
}

/** The first thing in a list file: an agent that opens the file of another chat reads this before any point. */
export const LIST_IS_PRIVATE = "the to-do list of ONE chat. Not yours unless your own aihub todo list shows it: never work on, show or mention these points in another chat. Only when the user asks to take them over: aihub todo take";

export interface TodoList {
  /** LIST_IS_PRIVATE, written first */
  private?: string;
  schema: 1;
  key: string;
  label: string;
  rev: number;
  next: number;
  items: TodoItem[];
  /** the chat this list is of, and the folder it last ran an `aihub todo` in */
  sessionID?: string;
  folder?: string;
  updatedAt: string;
}

export interface ListRef {
  key: string;
  label: string;
  file: string;
}

/** A point is a line, not a document: longer words are kept in full up to this size. */
export const TEXT_MAX = 2000;
const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80);
const todoDir = (env: NodeJS.ProcessEnv) => join(configHome(env), "todo");
const sessionsDir = (env: NodeJS.ProcessEnv) => join(configHome(env), "sessions");
const refOf = (env: NodeJS.ProcessEnv, key: string, label: string): ListRef => ({ key, label, file: join(todoDir(env), `${safe(key)}.json`) });

/** The list of one chat (its session id is the key). */
export const chatList = (env: NodeJS.ProcessEnv, sessionID: string): ListRef => refOf(env, `chat-${sessionID}`, "this chat");

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8").replace(/^﻿/, "")) as T;
  } catch {
    return undefined;
  }
}

function writeAtomic(file: string, data: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  writeFileSync(tmp, JSON.stringify(data) + "\n", "utf8");
  renameInPlace(tmp, file);
}

export function readList(ref: ListRef): TodoList {
  const l = readJson<TodoList>(ref.file);
  if (l && Array.isArray(l.items)) return l;
  return { schema: 1, key: ref.key, label: ref.label, rev: 0, next: 1, items: [], updatedAt: "" };
}

const isOpen = (i: TodoItem) => i.state === "open" || i.state === "doing";
const notClosed = (i: TodoItem) => isOpen(i) || i.state === "waiting";
/** In progress as a job of the board: a subagent does it, the main agent waits for its report. */
const handed = (i: TodoItem) => i.state === "doing" && !!i.job;

// ---- the chat's own list ---------------------------------------------------------------------------------------------------

/** The plugin notes which chat just started an aihub command; younger than this it is the chat of this run. */
const LAST_CALL_FRESH_MS = 60_000;

/** The chat that runs this command: opencode gives its shell the session id; else the chat the plugin saw start an aihub command. */
export function callerSession(ctx: Ctx): string | undefined {
  const own = ctx.env.OPENCODE_SESSION_ID?.trim();
  if (own) return own;
  const call = readJson<{ sessionID?: string; at?: string }>(join(sessionsDir(ctx.env), "last-aihub-call.json"));
  const now = (ctx.now ?? Date.now)();
  return call?.sessionID && now - Date.parse(call.at ?? "") < LAST_CALL_FRESH_MS ? call.sessionID : undefined;
}

/** What a chat's to-do list says, for the opencode plugin, the bar and `aihub session status`: counts, the current point and the open lines. */
export interface TodoPointer {
  schema: 1;
  sessionID: string;
  key: string;
  label: string;
  file: string;
  rev: number;
  total: number;
  done: number;
  /** open or in progress: the agent itself can go on with these */
  open: number;
  /** waiting for a run, for the user, or for the job (subagent) that does it */
  waiting: number;
  current?: { n: number; text: string };
  /** the points that are not closed, as the list shows them */
  lines: string[];
  updatedAt: string;
}

export const pointerFile = (env: NodeJS.ProcessEnv, sessionID: string) => join(sessionsDir(env), `todo-${safe(sessionID)}.json`);

export function readPointer(env: NodeJS.ProcessEnv, sessionID: string | undefined): TodoPointer | undefined {
  if (!sessionID) return undefined;
  const p = readJson<TodoPointer>(pointerFile(env, sessionID));
  // only a chat's own list counts (a note of an older version names a story's or a folder's list)
  return p?.key?.startsWith("chat-") && p.file ? p : undefined;
}

export function summaryOf(l: TodoList): { total: number; done: number; open: number; waiting: number; current?: { n: number; text: string } } {
  const live = l.items.filter((i) => i.state !== "dropped");
  const cur = l.items.find((i) => i.state === "doing" && !i.job) ?? l.items.find((i) => i.state === "open") ?? l.items.find(handed);
  return {
    total: live.length,
    done: live.filter((i) => i.state === "done").length,
    open: live.filter((i) => isOpen(i) && !handed(i)).length,
    waiting: live.filter((i) => i.state === "waiting" || handed(i)).length,
    ...(cur ? { current: { n: cur.n, text: cut(cur.text, 120) } } : {}),
  };
}

/** Notes the list for its chat (only when it differs from what is there): the plugin and the bar read it without a process. */
function writePointer(ctx: Ctx, ref: ListRef, l: TodoList): void {
  const sessionID = l.sessionID ?? callerSession(ctx);
  if (!sessionID) return;
  try {
    if (!l.items.length) return void rmSync(pointerFile(ctx.env, sessionID), { force: true });
    const next: Omit<TodoPointer, "updatedAt"> = { schema: 1, sessionID, key: ref.key, label: l.label || ref.label, file: ref.file, rev: l.rev, ...summaryOf(l), lines: l.items.filter(notClosed).map(row) };
    const old = readPointer(ctx.env, sessionID);
    if (old) {
      const { updatedAt: _at, ...rest } = old;
      if (JSON.stringify(rest) === JSON.stringify(next)) return;
    }
    writeAtomic(pointerFile(ctx.env, sessionID), { ...next, updatedAt: new Date((ctx.now ?? Date.now)()).toISOString() });
  } catch {
    /* the pointer is a convenience for the bar and the plugin */
  }
}

/** The list of the chat that runs this command, or undefined when the run has no chat (no session id: no list). */
export function chatListOf(ctx: Ctx): ListRef | undefined {
  const session = callerSession(ctx);
  return session ? chatList(ctx.env, session) : undefined;
}

/** The chat's list when it is on (the user asked for one and it has points), else undefined: nothing is put on a list that is off. */
export function listWhenOn(ctx: Ctx): ListRef | undefined {
  const ref = chatListOf(ctx);
  return ref && existsSync(ref.file) && readList(ref).items.length ? ref : undefined;
}

export const NO_CHAT = "the to-do list is per chat and this run has no chat (no session id): there is no list here. One request is one task: do it and say what was done";

/** The list this command works on: the one of this chat. */
export function listFor(ctx: Ctx): ListRef {
  const ref = chatListOf(ctx);
  if (!ref) throw new AihubError(NO_CHAT);
  return ref;
}

// ---- changes -----------------------------------------------------------------------------------------------------------------

export interface TodoChange {
  list: TodoList;
  /** the points this change touched */
  touched: number[];
  /** what was not done and why (a point that is on the list already) */
  notes: string[];
  changed: boolean;
}

/** One read-change-write of a list under its lock; nothing is written when `fn` changed nothing. */
export function change(ctx: Ctx, ref: ListRef, fn: (l: TodoList, c: TodoChange, now: string) => void): TodoChange {
  if (ctx.env.AIHUB_JOB?.trim()) {
    throw new AihubError(`the to-do list is the main agent's: you run as a subagent (AIHUB_JOB=${ctx.env.AIHUB_JOB}); nothing was changed. Your own progress: aihub jobs update --job ${ctx.env.AIHUB_JOB} --note "..."; a new wish of the user goes into your report`);
  }
  mkdirSync(dirname(ref.file), { recursive: true });
  const c = withFileLock(`${ref.file}.lock`, `the to-do list ${ref.label}`, () => {
    const l = readList(ref);
    const before = JSON.stringify(l.items);
    const out: TodoChange = { list: l, touched: [], notes: [], changed: false };
    const now = new Date((ctx.now ?? Date.now)()).toISOString();
    fn(l, out, now);
    out.changed = JSON.stringify(l.items) !== before;
    if (out.changed) {
      const session = callerSession(ctx);
      if (!l.sessionID && session && ref.key === `chat-${session}`) l.sessionID = session;
      if (session && l.sessionID === session) l.folder = resolve(ctx.cwd);
      l.rev = (l.rev ?? 0) + 1;
      l.updatedAt = now;
      const { private: _note, ...rest } = l;
      writeAtomic(ref.file, { private: LIST_IS_PRIVATE, ...rest });
    }
    return out;
  });
  writePointer(ctx, ref, c.list);
  return c;
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

/** A message of the user in the chat of this run: its time and its words. */
interface Ask {
  at: string;
  text: string;
}

/** The user's words for wanting a list (Dutch and English): "maak een takenlijst", "zet dit op een lijst", "plan dit eerst", "to-do". */
const ASKS_FOR_LIST = /\b(taken\s?lijst(je)?|to-?do('?s)?|lijst(je)?|list|checklist|plan|stappenplan)\b/i;

/**
 * A list starts only on the user's word. Where the chat's own messages are known (the opencode plugin keeps the last ones) and
 * none of them asks for a list, nothing is added; where they are not known, the agent's rule is all there is.
 */
function listAsked(ctx: Ctx): boolean {
  const { asks } = askEntries(ctx);
  return !asks.length || asks.some((a) => ASKS_FOR_LIST.test(a.text));
}
/** A subagent's own chat (opencode notes the subagents of a chat in that chat's agent status): it has no to-do list. */
function isSubagentChat(ctx: Ctx): boolean {
  const session = callerSession(ctx);
  if (!session) return false;
  try {
    for (const name of readdirSync(sessionsDir(ctx.env))) {
      if (!name.endsWith(".agent.json")) continue;
      // the main chat of a running subagent wrote its status lately: an old file is not opened
      try {
        if (Date.now() - statSync(join(sessionsDir(ctx.env), name)).mtimeMs > ACTIVE_WORKING_MS) continue;
      } catch {
        continue;
      }
      const kids = readJson<{ children?: { session?: string }[] }>(join(sessionsDir(ctx.env), name))?.children;
      if (Array.isArray(kids) && kids.some((k) => k?.session === session)) return true;
    }
  } catch {
    /* no status files: not known as a subagent */
  }
  return false;
}
export const SUBAGENT_HAS_NO_LIST = "a subagent has no to-do list (the list is the main chat's): nothing was added. Do your part and put it in your report; your own progress: aihub jobs update --job <job> --note \"...\"";

export const LIST_OFF = 'the to-do list is off: the user did not ask for one in this chat ("maak een takenlijst", "zet dit op een lijst", "plan dit eerst"). Nothing was added. One request is one task: do it now; a later message of the user steers it';

/** The messages of the user in the chat of this run, word for word, oldest first (the opencode plugin keeps the last ones). */
function askEntries(ctx: Ctx): { session?: string; asks: Ask[] } {
  const session = callerSession(ctx);
  if (!session) return { asks: [] };
  const asks = readJson<{ asks?: Ask[] }>(join(sessionsDir(ctx.env), `asks-${safe(session)}.json`))?.asks;
  return { session, asks: Array.isArray(asks) ? asks.filter((a) => typeof a?.text === "string" && a.text.trim() && typeof a.at === "string").map((a) => ({ ...a, text: a.text.trim() })) : [] };
}
export const userAsks = (ctx: Ctx): string[] => askEntries(ctx).asks.map((a) => a.text);

const wordsOf = (s: string) => new Set(s.toLowerCase().split(/[^\p{L}\p{N}_.]+/u).map((w) => w.replace(/^\.+|\.+$/g, "")).filter((w) => w.length > 1));
/** How much of `a` is in `b`, by words (0..1). */
function share(a: Set<string>, b: Set<string>): number {
  if (!a.size) return 0;
  let n = 0;
  for (const w of a) if (b.has(w)) n++;
  return n / a.size;
}
/** A message of the user that is one ask: short, and not much longer than the point made from it. */
const ONE_ASK_MAX = 400;

/**
 * The point as the user wrote it: when the agent's text is a rewording of one short message of the user (half of its words are
 * in that message, and the message is one ask: short, and no other point of the same call comes from it), the message itself
 * becomes the point.
 */
export function inUserWords(text: string, asks: string[], others: string[] = []): string {
  const p = wordsOf(text);
  const rest = others.map(wordsOf);
  let best: string | undefined;
  let bestShare = 0.5;
  for (const m of asks) {
    if (m.length > ONE_ASK_MAX) continue;
    if (norm(m) === norm(text)) return text;
    const mw = wordsOf(m);
    if (mw.size > p.size * 2.5 + 4) continue;
    // a message that another point (of this call or on the list) was made from as well holds several orders: the agent's split stays
    if (rest.some((o) => share(o, mw) >= 0.5)) continue;
    const s = share(p, mw);
    if (s >= bestShare) [best, bestShare] = [m, s];
  }
  return best ?? text;
}

export interface AddOpts {
  texts: string[];
  /** how each point is checked, in the order of `texts` */
  checks?: string[];
  job?: string;
  /** before the other open points (the user said "first this") */
  first?: boolean;
  /** the point this one replaces (the user said "instead of"): it is dropped with that reason */
  instead?: number;
  /** the steps of a run (from its prompt), not words of the user: each is on the list once, also when it is closed already */
  steps?: boolean;
}

export function addTodos(ctx: Ctx, ref: ListRef, o: AddOpts): TodoChange {
  const texts = o.texts.map((t) => t.replace(/\r\n/g, "\n").trim()).filter(Boolean);
  if (!texts.length) throw new AihubError('which orders? aihub todo add "<the user\'s own words for one order>" ["<the next order>" ...] (one point per order; a question, a confirmation or an image is no point)');
  const long = texts.find((t) => t.length > TEXT_MAX);
  if (long) throw new AihubError(`a point has ${long.length} characters, at most ${TEXT_MAX}: one point per thing the user asked; a pasted log or file is context, not a point`);
  const asks = userAsks(ctx);
  if (!o.steps && !readList(ref).items.length) {
    // a list starts here: only in a main chat, and only when the user asked for one
    if (isSubagentChat(ctx)) throw new AihubError(SUBAGENT_HAS_NO_LIST);
    if (!listAsked(ctx)) throw new AihubError(LIST_OFF);
  }
  return change(ctx, ref, (l, c, now) => {
    if (o.instead !== undefined) {
      const old = find(l, o.instead);
      if (old.state !== "done" && old.state !== "dropped") Object.assign(old, { state: "dropped", note: `replaced by ${l.next}`, closedAt: now });
    }
    const added: TodoItem[] = [];
    texts.forEach((own, i) => {
      // the user's own words, when this point is one message of the user reworded
      const text = o.steps ? own : inUserWords(own, asks, [...texts.filter((_, k) => k !== i), ...l.items.map((x) => x.text)]);
      const same = l.items.find((x) => (o.steps || notClosed(x)) && norm(x.text) === norm(text));
      if (same && o.steps) return;
      if (same) return void c.notes.push(`${same.n} is on the list already (${same.state}): not added twice`);
      const item: TodoItem = { n: l.next++, text, ...(o.checks?.[i]?.trim() ? { check: o.checks[i].trim() } : {}), state: "open", ...(o.job ? { job: o.job } : {}), addedAt: now };
      added.push(item);
      c.touched.push(item.n);
    });
    if (o.first) {
      const at = l.items.findIndex((x) => x.state === "open");
      l.items.splice(at < 0 ? l.items.length : at, 0, ...added);
    } else l.items.push(...added);
  });
}

function find(l: TodoList, n: number): TodoItem {
  const item = l.items.find((x) => x.n === n);
  if (!item) throw new AihubError(`no point ${n} on the to-do list ${l.label}${l.items.length ? ` (it has ${l.items.map((x) => x.n).join(", ")})` : " (there is no list in this chat)"}`);
  return item;
}

export function setTodo(ctx: Ctx, ref: ListRef, numbers: number[], state: TodoState, o: { note?: string; job?: string } = {}): TodoChange {
  return change(ctx, ref, (l, c, now) => {
    for (const n of numbers) {
      const item = find(l, n);
      item.state = state;
      if (o.note !== undefined) item.note = o.note.replace(/\s+/g, " ").trim().slice(0, 300) || undefined;
      else if (state === "doing" || state === "open") delete item.note;
      if (o.job) item.job = o.job;
      if (state === "done" || state === "dropped") item.closedAt = item.closedAt ?? now;
      else delete item.closedAt;
      c.touched.push(n);
    }
  });
}

/** The point to work on now: the one in progress, else the first open one (which becomes the one in progress). */
export function nextTodo(ctx: Ctx, ref: ListRef): TodoChange {
  return change(ctx, ref, (l, c) => {
    const item = l.items.find((x) => x.state === "doing" && !x.job) ?? l.items.find((x) => x.state === "open");
    if (!item) return;
    item.state = "doing";
    c.touched.push(item.n);
  });
}

/** Takes the closed points (done, dropped) off the list; open and waiting points stay, the numbers go on. */
export function clearTodos(ctx: Ctx, ref: ListRef): { removed: number; list: TodoList } {
  let removed = 0;
  const c = change(ctx, ref, (l) => {
    const keep = l.items.filter(notClosed);
    removed = l.items.length - keep.length;
    l.items = keep;
  });
  return { removed, list: c.list };
}

/** `aihub todo drop --all`: the user said "negeer de taken": the list of this chat is gone (off again); the count of points that were not closed. */
export function dropAll(ctx: Ctx, ref: ListRef): number {
  if (ctx.env.AIHUB_JOB?.trim()) throw new AihubError(`the to-do list is the main agent's: you run as a subagent (AIHUB_JOB=${ctx.env.AIHUB_JOB}); nothing was changed`);
  // under the list's lock: a change running now finishes first (and is not written back after the drop); the lock file is
  // the lock's own to remove, taking it away here let a second writer in beside the one that held it
  const l = withFileLock(`${ref.file}.lock`, `the to-do list ${ref.label}`, () => {
    const cur = readList(ref);
    rmSync(ref.file, { force: true });
    return cur;
  });
  const session = l.sessionID ?? callerSession(ctx);
  if (session) rmSync(pointerFile(ctx.env, session), { force: true });
  return l.items.filter(notClosed).length;
}

/** A chat's list is history after this long: it is removed when another chat looks for an earlier list. */
const LIST_KEEP_MS = 14 * 24 * 3600_000;

/** The lists of the other chats that still have points that are not closed, newest first; old lists are removed on the way. */
function otherChatLists(ctx: Ctx, mine: string): { ref: ListRef; list: TodoList }[] {
  const now = (ctx.now ?? Date.now)();
  let names: string[] = [];
  try {
    names = readdirSync(todoDir(ctx.env)).filter((f) => /^chat-.+\.json$/.test(f));
  } catch {
    return [];
  }
  const out: { ref: ListRef; list: TodoList }[] = [];
  for (const name of names) {
    const file = join(todoDir(ctx.env), name);
    const list = readJson<TodoList>(file);
    if (!list?.sessionID || list.sessionID === mine || !Array.isArray(list.items)) continue;
    if (now - Date.parse(list.updatedAt || "") > LIST_KEEP_MS) {
      rmSync(file, { force: true });
      rmSync(pointerFile(ctx.env, list.sessionID), { force: true });
      continue;
    }
    if (list.items.some(notClosed)) out.push({ ref: { key: list.key, label: list.label, file }, list });
  }
  return out.sort((a, b) => b.list.updatedAt.localeCompare(a.list.updatedAt));
}

export interface Taken {
  /** the chat the points came from */
  from: string;
  change: TodoChange;
}

/**
 * The user asked to go on with the points of an earlier chat ("neem de taken van het vorige gesprek over", `aihub resume`): the
 * points of that chat that are not closed move to this chat's list (there they are closed as taken over). `from`: that chat's
 * session id; without it the chat that last worked in this folder, else the one that changed its list last. Undefined when no
 * earlier chat has open points.
 */
export function takeTodos(ctx: Ctx, from?: string): Taken | undefined {
  const mine = callerSession(ctx);
  if (!mine) throw new AihubError(NO_CHAT);
  if (ctx.env.AIHUB_JOB?.trim() || isSubagentChat(ctx)) return undefined;
  const others = otherChatLists(ctx, mine);
  const here = resolve(ctx.cwd);
  const src = from ? others.find((o) => o.list.sessionID === from) : (others.find((o) => o.list.folder === here) ?? others[0]);
  if (!src) return undefined;
  const moved = src.list.items.filter(notClosed);
  const c = change(ctx, chatList(ctx.env, mine), (l, out, now) => {
    for (const i of moved) {
      if (l.items.some((x) => notClosed(x) && norm(x.text) === norm(i.text))) continue;
      // the user asks for them now: every point is open here; what it waited for stays as a note
      const item: TodoItem = { ...i, n: l.next++, state: "open", addedAt: now };
      delete item.job;
      if (i.state === "waiting" && i.note) item.note = `was waiting: ${i.note}`.slice(0, 300);
      else delete item.note;
      l.items.push(item);
      out.touched.push(item.n);
    }
  });
  change(ctx, src.ref, (l, _c, now) => {
    for (const i of l.items) if (notClosed(i)) Object.assign(i, { state: "dropped", note: "taken over by a newer chat", closedAt: now });
  });
  return { from: src.list.sessionID!, change: c };
}

/** The open points of the chat that runs this command: they hold a goal open (`aihub goal check`). */
export function openTodos(ctx: Ctx): number {
  const ref = listWhenOn(ctx);
  return ref ? readList(ref).items.filter(isOpen).length : 0;
}

// ---- the list as text ------------------------------------------------------------------------------------------------------

const cut = (s: string, n: number) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

const BOX: Record<TodoState, string> = { open: "[ ]", doing: "[>]", waiting: "[?]", done: "[x]", dropped: "[-]" };
/** Closed points shown in the list; older ones are counted in one line. */
const CLOSED_ROWS = 8;

/** One point as a checklist line: the box, the number, the user's words, how it is checked, and the note. */
export function row(i: TodoItem): string {
  const tail = i.state === "waiting" ? ` - waits: ${i.note ?? "?"}` : i.state === "dropped" ? ` - dropped: ${i.note ?? "?"}` : i.note ? ` - ${i.note}` : "";
  return `${BOX[i.state]} ${i.n} ${cut(i.text, 140)}${i.check && notClosed(i) ? ` (check: ${cut(i.check, 80)})` : ""}${i.job ? ` (job ${i.job})` : ""}${tail}`;
}

export function headLine(l: TodoList): string {
  const s = summaryOf(l);
  const doing = l.items.filter((i) => i.state === "doing").length;
  const open = l.items.filter((i) => i.state === "open").length;
  const waiting = l.items.filter((i) => i.state === "waiting").length;
  const parts = [doing && `${doing} in progress`, open && `${open} open`, waiting && `${waiting} waiting`].filter(Boolean);
  return `to-do: ${s.done}/${s.total} done${parts.length ? `, ${parts.join(", ")}` : ""}`;
}

export const LIST_EMPTY = 'to-do: off (this chat has no list). One request is one task. Only when the user asks for a list ("maak een takenlijst", "plan dit eerst"): aihub todo add "<one order>" "<the next order>"';

/** What the agent does now, in one line: every answer of `aihub todo` ends with it, so the list steers without an extra call. */
export function nextLine(l: TodoList): string {
  const doing = l.items.find((i) => i.state === "doing" && !i.job);
  const open = l.items.filter((i) => i.state === "open");
  const jobs = l.items.filter(handed);
  const waiting = l.items.filter((i) => i.state === "waiting");
  const byJob = jobs.length ? ` ${jobs.map((i) => `${i.n} runs as job ${i.job}`).join(", ")}: when it reports, check it, then aihub todo done <n>.` : "";
  const now = doing ?? open[0];
  const then = open.filter((i) => i !== now).map((i) => i.n);
  if (now) return `next: do ${now.n}${then.length ? `, then ${then.join(", ")}` : ""}; close in one call, no start needed: aihub todo done ${now.n} --note "<result>"${then.length ? ` (several at once: done ${now.n} ${then[0]})` : ""}.${byJob}`;
  if (jobs.length) return `next:${byJob}${waiting.length ? ` ${waiting.map((i) => i.n).join(", ")} wait(s).` : ""} Nothing else is open: end your turn, the report comes by itself.`;
  if (waiting.length) return `next: nothing you can do now; end your turn and name ${waiting.map((i) => i.n).join(", ")} as open, each with why.`;
  return l.items.length ? "next: all points are closed: report per point, one line each." : LIST_EMPTY;
}

/** The short answer after a change: the head and the points it touched (the whole list: aihub todo list). */
export function changeText(l: TodoList, touched: number[]): string {
  if (!l.items.length) return "";
  return [headLine(l), ...l.items.filter((i) => touched.includes(i.n)).map(row)].join("\n");
}

/** The whole list for the model and the user: one head, one line per point, older closed points counted. */
export function listText(l: TodoList): string {
  if (!l.items.length) return "";
  const closed = l.items.filter((i) => !notClosed(i));
  const hidden = new Set(closed.slice(0, Math.max(0, closed.length - CLOSED_ROWS)).map((i) => i.n));
  return [headLine(l), ...l.items.filter((i) => !hidden.has(i.n)).map(row), ...(hidden.size ? [`(+${hidden.size} closed earlier: aihub todo list --all)`] : [])].join("\n");
}

/** `--all`: every point, the user's words in full. */
export function fullText(l: TodoList): string {
  if (!l.items.length) return "";
  return [headLine(l), ...l.items.map((i) => `${BOX[i.state]} ${i.n} ${i.text.replace(/\s*\n\s*/g, " / ")}${i.check ? ` (check: ${i.check})` : ""}${i.job ? ` (job ${i.job})` : ""}${i.note ? ` - ${i.note}` : ""}`)].join("\n");
}

/** The lines for a handoff and `aihub resume`: the head and the points that are not closed. */
export function openText(l: TodoList): string[] {
  const rows = l.items.filter(notClosed);
  return rows.length ? [headLine(l), ...rows.map((i) => `  ${row(i)}`)] : [];
}
