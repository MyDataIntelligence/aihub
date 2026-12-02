import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { configHome } from "./configHome.js";
import type { Ctx } from "./context.js";
import { setFolderOf } from "./e2e/state.js";
import { AihubError } from "./errors.js";
import { renameInPlace, withFileLock } from "./fileLock.js";
import { workItemFromBranch } from "./git.js";
import { folderKey } from "./folderKey.js";
import { readSetFile } from "./setFile.js";

/**
 * The to-do list of the main agent: what the user asked, in the user's own words, one point per thing, in the order asked.
 * A second request is added to it and never replaces the first; the agent works the list down and ends its turn only when no
 * point is open (or names each open point and why). The list survives a summary (compaction) and a new chat: it is one small
 * JSON file per story, free task or folder in the user's aihub config folder (`<config home>/todo/<key>.json`), never in a
 * work folder, so no editor sees a change. No git process and no network: the branch comes from the `.git/HEAD` file. A file
 * is written only when something changed.
 *
 * The list follows the chat: `<config home>/sessions/todo-<session>.json` says which list the chat works on and how far it is
 * (the opencode plugin and `aihub session status` read it), so a chat that starts on `main` and moves into a story's worktree
 * keeps its list; the list then moves to the story, where a new chat finds it.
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

export interface TodoList {
  schema: 1;
  key: string;
  label: string;
  rev: number;
  next: number;
  items: TodoItem[];
  /** per chat: up to which message of the user (its time) the chat's messages are on the list */
  asksAt?: Record<string, string>;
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

/** The branch and the top folder of the work tree `cwd` is in, read from `.git` (a folder, or the file of a linked worktree): no process. */
export function headOf(cwd: string): { root: string; branch?: string } | undefined {
  let d = resolve(cwd);
  for (let i = 0; i < 40; i++) {
    const dot = join(d, ".git");
    if (existsSync(dot)) {
      try {
        let gitDir = dot;
        if (!statSync(dot).isDirectory()) {
          const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dot, "utf8"));
          if (!m) return { root: d };
          gitDir = isAbsolute(m[1]) ? m[1] : resolve(d, m[1]);
        }
        return { root: d, branch: /^ref:\s*refs\/heads\/(.+?)\s*$/m.exec(readFileSync(join(gitDir, "HEAD"), "utf8"))?.[1] };
      } catch {
        return { root: d };
      }
    }
    const up = dirname(d);
    if (up === d) break;
    d = up;
  }
  return undefined;
}

/** The list of a place: the story or free task of the set folder, else the story of the branch, else the folder itself. */
export function placeList(env: NodeJS.ProcessEnv, cwd: string): ListRef {
  const set = setFolderOf(cwd);
  const top = set ? readSetFile(set)?.top : undefined;
  if (top?.story) return refOf(env, `story-${top.story}`, `story ${top.story}`);
  if (top?.task?.id) return refOf(env, top.task.id, top.task.id);
  const head = headOf(cwd);
  const story = head?.branch ? workItemFromBranch(head.branch) : undefined;
  if (story) return refOf(env, `story-${story}`, `story ${story}`);
  const folder = set ?? head?.root ?? resolve(cwd);
  return refOf(env, `folder-${folderKey(folder)}`, basename(folder) || folder);
}

/** `--id 123` / `--id AB#123` / `--id task-<slug>`: that story's or free task's list; `--list <name>`: a named one. */
export function namedList(env: NodeJS.ProcessEnv, o: { id?: string; list?: string }): ListRef | undefined {
  if (o.id) {
    const t = o.id.trim().replace(/^AB#/i, "");
    if (/^\d+$/.test(t) && Number(t) > 0) return refOf(env, `story-${Number(t)}`, `story ${Number(t)}`);
    if (/^task-[a-z0-9-]+$/.test(t)) return refOf(env, t, t);
    throw new AihubError(`--id is a story number or a task id (task-<slug>), not "${o.id}"`);
  }
  if (o.list?.trim()) return refOf(env, `list-${safe(o.list.trim())}`, o.list.trim());
  return undefined;
}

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
  /** the time of the last message of the user in this chat that the list has seen */
  asksAt?: string;
  updatedAt: string;
}

export const pointerFile = (env: NodeJS.ProcessEnv, sessionID: string) => join(sessionsDir(env), `todo-${safe(sessionID)}.json`);

export function readPointer(env: NodeJS.ProcessEnv, sessionID: string | undefined): TodoPointer | undefined {
  if (!sessionID) return undefined;
  const p = readJson<TodoPointer>(pointerFile(env, sessionID));
  return p?.key && p.file ? p : undefined;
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

/** Notes the chat's list (only when it differs from what is there): the plugin and the bar read it without a process. */
function writePointer(ctx: Ctx, ref: ListRef, l: TodoList): void {
  const sessionID = callerSession(ctx);
  if (!sessionID) return;
  try {
    const next: Omit<TodoPointer, "updatedAt"> = { schema: 1, sessionID, key: ref.key, label: l.label || ref.label, file: ref.file, rev: l.rev, ...summaryOf(l), lines: l.items.filter(notClosed).map(row), ...(l.asksAt?.[sessionID] ? { asksAt: l.asksAt[sessionID] } : {}) };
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

/**
 * The list this command works on: --id/--list; else the list of this chat while it has points that are not closed (the chat
 * may have moved to another folder or branch); else the list of this place. A chat's list that belongs to a folder moves to
 * the story (or free task) as soon as the chat works in one, so a new chat on that story finds it.
 */
export function listFor(ctx: Ctx, o: { id?: string; list?: string } = {}): ListRef {
  const named = namedList(ctx.env, o);
  if (named) return named;
  const place = placeList(ctx.env, ctx.cwd);
  const p = readPointer(ctx.env, callerSession(ctx));
  if (!p || p.key === place.key) return place;
  const mine: ListRef = { key: p.key, label: p.label, file: p.file };
  const own = readList(mine);
  if (!own.items.some(notClosed)) return place;
  if (p.key.startsWith("folder-") && !place.key.startsWith("folder-") && !existsSync(place.file)) {
    try {
      // the same list under the story's key (one write, the old file goes)
      writeAtomic(place.file, { ...own, key: place.key, label: place.label });
      rmSync(mine.file, { force: true });
      return place;
    } catch {
      return mine;
    }
  }
  return mine;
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
export function change(ctx: Ctx, ref: ListRef, fn: (l: TodoList, c: TodoChange, now: string) => void, steps = false): TodoChange {
  if (ctx.env.AIHUB_JOB?.trim()) {
    throw new AihubError(`the to-do list is the main agent's: you run as a subagent (AIHUB_JOB=${ctx.env.AIHUB_JOB}); nothing was changed. Your own progress: aihub jobs update --job ${ctx.env.AIHUB_JOB} --note "..."; a new wish of the user goes into your report`);
  }
  mkdirSync(dirname(ref.file), { recursive: true });
  const c = withFileLock(`${ref.file}.lock`, `the to-do list ${ref.label}`, () => {
    const l = readList(ref);
    const before = JSON.stringify([l.items, l.asksAt]);
    const wasEmpty = !l.items.length;
    const out: TodoChange = { list: l, touched: [], notes: [], changed: false };
    const now = new Date((ctx.now ?? Date.now)()).toISOString();
    fn(l, out, now);
    syncAsks(ctx, l, out, now, wasEmpty, steps);
    out.changed = JSON.stringify([l.items, l.asksAt]) !== before;
    if (out.changed) {
      l.rev = (l.rev ?? 0) + 1;
      l.updatedAt = now;
      writeAtomic(ref.file, l);
    }
    return out;
  });
  writePointer(ctx, ref, c.list);
  return c;
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

/** A message of the user in the chat of this run: its time, its words, and the turn of the agent it came in (a message while the agent works has the turn of the message that started the work). */
interface Ask {
  at: string;
  text: string;
  turn?: number;
}

/** The messages of the user in the chat of this run, word for word, oldest first (the opencode plugin keeps the last ones). */
function askEntries(ctx: Ctx): { session?: string; asks: Ask[] } {
  const session = callerSession(ctx);
  if (!session) return { asks: [] };
  const asks = readJson<{ asks?: Ask[] }>(join(sessionsDir(ctx.env), `asks-${safe(session)}.json`))?.asks;
  return { session, asks: Array.isArray(asks) ? asks.filter((a) => typeof a?.text === "string" && a.text.trim() && typeof a.at === "string").map((a) => ({ ...a, text: a.text.trim() })) : [] };
}
export const userAsks = (ctx: Ctx): string[] => askEntries(ctx).asks.map((a) => a.text);

/**
 * Every message of the user belongs on the list once the chat has one, whether the agent added it or not. At every `aihub todo`
 * call the messages the list has not seen yet are added as points, word for word: for a list that starts now, the messages of
 * this turn (what the agent was already working on comes first); later, every message since the last call. A message the
 * points of this call were made from is not added again. A chat that meets an existing list (a new chat) starts from now.
 */
function syncAsks(ctx: Ctx, l: TodoList, c: TodoChange, now: string, wasEmpty: boolean, steps = false): void {
  const { session, asks } = askEntries(ctx);
  if (!session || !asks.length || !l.items.length) return;
  const last = asks[asks.length - 1];
  const seen = l.asksAt?.[session];
  const pending = wasEmpty ? asks.filter((a) => a.turn === last.turn) : seen ? asks.filter((a) => a.at > seen) : [];
  const mine = l.items.filter((i) => c.touched.includes(i.n)).map((i) => i.text);
  const covered = wordsOf(mine.join(" "));
  const have = new Set(l.items.map((x) => norm(x.text)));
  const added: TodoItem[] = [];
  for (const a of pending) {
    // the steps of a run start the list: the short message that asked for the run ("pak story 123 op") is those steps
    if (steps && wasEmpty && a.text.replace(/\S+:\/\/\S+/g, "").trim().length <= RUN_ASK_MAX) continue;
    if (have.has(norm(a.text)) || (mine.length && share(wordsOf(a.text), covered) >= 0.5)) continue;
    have.add(norm(a.text));
    added.push({ n: l.next++, text: a.text.slice(0, TEXT_MAX), state: "open", addedAt: now });
  }
  if (wasEmpty) l.items.unshift(...added);
  else l.items.push(...added);
  if (added.length) c.notes.push(`the user also asked this in the chat; added as ${added.map((i) => i.n).join(", ")} in the user's words: do it, or close it with what was done (aihub todo done <n> --note "<result>")`);
  l.asksAt = { ...(l.asksAt ?? {}), [session]: last.at };
}

const wordsOf = (s: string) => new Set(s.toLowerCase().split(/[^\p{L}\p{N}_.]+/u).map((w) => w.replace(/^\.+|\.+$/g, "")).filter((w) => w.length > 1));
/** How much of `a` is in `b`, by words (0..1). */
function share(a: Set<string>, b: Set<string>): number {
  if (!a.size) return 0;
  let n = 0;
  for (const w of a) if (b.has(w)) n++;
  return n / a.size;
}
/** A message that only asks for the run of a story is at most this long (without its link); a longer one says more and stays a point. */
const RUN_ASK_MAX = 60;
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
    // a message that another point of this call was made from as well holds several asks: the agent's split stays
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
  if (!texts.length) throw new AihubError('what did the user ask? aihub todo add "<the user\'s own words for one thing>" ["<the next thing>" ...] (one point per thing)');
  const long = texts.find((t) => t.length > TEXT_MAX);
  if (long) throw new AihubError(`a point has ${long.length} characters, at most ${TEXT_MAX}: one point per thing the user asked; a pasted log or file is context, not a point`);
  const asks = userAsks(ctx);
  return change(ctx, ref, (l, c, now) => {
    if (o.instead !== undefined) {
      const old = find(l, o.instead);
      if (old.state !== "done" && old.state !== "dropped") Object.assign(old, { state: "dropped", note: `replaced by ${l.next}`, closedAt: now });
    }
    const added: TodoItem[] = [];
    texts.forEach((own, i) => {
      // the user's own words, when this point is one message of the user reworded
      const text = o.steps ? own : inUserWords(own, asks, texts.filter((_, k) => k !== i));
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
  }, o.steps);
}

function find(l: TodoList, n: number): TodoItem {
  const item = l.items.find((x) => x.n === n);
  if (!item) throw new AihubError(`no point ${n} on the to-do list ${l.label}${l.items.length ? ` (it has ${l.items.map((x) => x.n).join(", ")})` : " (it is empty: aihub todo add \"...\")"}`);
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

/** Notes the list for this chat without changing it (`aihub todo list`): the bar and the plugin then know it. */
export function showTodos(ctx: Ctx, ref: ListRef): TodoChange {
  const l = readList(ref);
  // a list that exists takes the user's new messages of this chat along; a subagent only reads
  if (!l.items.length || ctx.env.AIHUB_JOB?.trim()) return { list: l, touched: [], notes: [], changed: false };
  return change(ctx, ref, () => {});
}

/** The open points of a story's or free task's list: they hold its goal open (`aihub goal check`). */
export function openTodos(env: NodeJS.ProcessEnv, id: number | string): number {
  const ref = typeof id === "number" ? refOf(env, `story-${id}`, `story ${id}`) : refOf(env, id, id);
  return readList(ref).items.filter(isOpen).length;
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
  return `to-do ${l.label}: ${s.done}/${s.total} done${parts.length ? `, ${parts.join(", ")}` : ""}`;
}

/** What the agent does now, in one line: every answer of `aihub todo` ends with it, so the list keeps steering without an extra call. */
export function nextLine(l: TodoList): string {
  const doing = l.items.find((i) => i.state === "doing" && !i.job);
  const open = l.items.filter((i) => i.state === "open");
  const jobs = l.items.filter(handed);
  const waiting = l.items.filter((i) => i.state === "waiting");
  const byJob = jobs.length ? ` ${jobs.map((i) => `${i.n} runs as job ${i.job}`).join(", ")}: when it reports, check it, then aihub todo done <n>.` : "";
  if (doing) return `next: go on with ${doing.n}${open.length ? `, then ${open.map((i) => i.n).join(", ")}` : ""}; done: aihub todo done ${doing.n} --note "<result>". Do not end your turn with open points.${byJob}`;
  if (open.length) return `next: aihub todo start ${open[0].n}${open.length > 1 ? `, then ${open.slice(1).map((i) => i.n).join(", ")}` : ""}. Do not end your turn with open points: go on, or aihub todo wait <n> --why "<what it waits for>".${byJob}`;
  if (jobs.length) return `next:${byJob}${waiting.length ? ` ${waiting.map((i) => i.n).join(", ")} wait(s).` : ""} Nothing else is open: end your turn, the report comes by itself.`;
  if (waiting.length) return `next: nothing you can do now; end your turn and name ${waiting.map((i) => i.n).join(", ")} as open, each with why.`;
  return l.items.length ? "next: all points are closed: report per point, one line each, then end your turn." : 'next: aihub todo add "<the user\'s own words for one thing>" ["<the next thing>" ...]';
}

/** The whole list for the model and the user: one head, one line per point, older closed points counted. */
export function listText(l: TodoList): string {
  if (!l.items.length) return `to-do ${l.label}: empty`;
  const closed = l.items.filter((i) => !notClosed(i));
  const hidden = new Set(closed.slice(0, Math.max(0, closed.length - CLOSED_ROWS)).map((i) => i.n));
  return [headLine(l), ...l.items.filter((i) => !hidden.has(i.n)).map(row), ...(hidden.size ? [`(+${hidden.size} closed earlier: aihub todo list --all)`] : [])].join("\n");
}

/** `--all`: every point, the user's words in full. */
export function fullText(l: TodoList): string {
  if (!l.items.length) return `to-do ${l.label}: empty`;
  return [headLine(l), ...l.items.map((i) => `${BOX[i.state]} ${i.n} ${i.text.replace(/\s*\n\s*/g, " / ")}${i.check ? ` (check: ${i.check})` : ""}${i.job ? ` (job ${i.job})` : ""}${i.note ? ` - ${i.note}` : ""}`)].join("\n");
}

/** The lines for a handoff, `aihub resume` and `aihub session status`: the head and the points that are not closed. */
export function openText(l: TodoList): string[] {
  const rows = l.items.filter(notClosed);
  return rows.length ? [headLine(l), ...rows.map((i) => `  ${row(i)}`)] : [];
}
