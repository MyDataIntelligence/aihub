import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { configHome } from "./configHome.js";
import { folderKey } from "./folderKey.js";
import { opencodeApi, type ApiRunner } from "./opencodeApi.js";
import { spawnSync } from "./proc.js";

/**
 * Open opencode chats that do nothing cost memory (about 190 MB each on opencode 2.4: every open chat is its own terminal
 * program next to the background service). `aihub chats close-idle` closes the ones that are idle, and the opencode plugin
 * `aihub-idle-chats` starts it by itself once a chat passed the idle time.
 *
 * What opencode 2.4 allows: the conversation lives in the background service, the chat on screen is only a viewer of it. There
 * is no request that detaches or archives a chat, and the service does not say which program shows which chat. So closing is
 * ending the viewer's process; the conversation stays in opencode's session list and `opencode --session <id>` shows it again.
 *
 * One definition of idle, for this command and for every bar that shows it (`--dry-run --json`):
 * - the service says which chats work or wait for an answer (`/api/session/active`: a question or an approval keeps it there);
 * - a viewer may show any chat of its folder (the user can switch inside it), so every chat of that folder counts for it; a
 *   viewer whose folder is not known (started as plain `opencode` on Windows) counts every chat no other viewer claims;
 * - idle time is the time since the last thing happened in any of those chats, or since the viewer started;
 * - never closed: the chat that runs the command, a chat that works or waits (also through a subagent or a chat of its own),
 *   one with open to-do points or a running story run, the background service, and (when aihub closes by itself) the chat
 *   that was used last: the one the user most likely looks at.
 * In doubt a chat stays open. Cost: one process for the list of programs; two requests to the service only when a chat is open.
 */

export const SETTING = "closeIdleChatsAfterMinutes";
export const DEFAULT_IDLE_MINUTES = 30;

/** After how many idle minutes a chat is closed by itself (`<config home>/settings.json`, 0 = never; by hand still works). */
export function idleMinutesSetting(env: NodeJS.ProcessEnv): number {
  try {
    const v = (JSON.parse(readFileSync(join(configHome(env), "settings.json"), "utf8").replace(/^﻿/, "")) as Record<string, unknown>)[SETTING];
    return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : DEFAULT_IDLE_MINUTES;
  } catch {
    return DEFAULT_IDLE_MINUTES;
  }
}

// ---- the opencode programs on this PC --------------------------------------------------------------------------------

export interface Proc {
  pid: number;
  ppid: number;
  /** working memory in bytes */
  mem: number;
  /** when it started (ms), when known */
  created?: number;
  cmd: string;
}

export interface Viewer extends Proc {
  /** `--session <id>`: the chat it was started on */
  session?: string;
  /** the folder it was started in (the argument, or the program's own folder where the system tells it) */
  directory?: string;
  /** `--server <url>`: it runs on another server than the background service */
  server?: string;
  /** `--standalone`: it has a private server nobody else can ask */
  standalone?: boolean;
}

const SUBCOMMANDS = new Set(["upgrade", "update", "acp", "api", "debug", "console", "auth", "mcp", "plugin", "models", "stats", "export", "import", "run", "session", "service", "pair", "serve", "completion", "help"]);
const VALUE_FLAGS = new Set(["--server", "--session", "-s", "--prompt", "--log-level", "--completions", "--agent", "--model", "-m", "--port", "--hostname"]);

/** A command line as its arguments (double quotes hold spaces). */
export function wordsOf(cmd: string): string[] {
  return [...cmd.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]);
}

/**
 * What an opencode process is, from its command line: a chat on screen (the terminal program, also `mini`), the background
 * service (`serve`), or a one-off command (`run`, `api`, ...: never closed here).
 */
export function kindOf(cmd: string): { kind: "chat" | "service" | "command"; session?: string; directory?: string; server?: string; standalone?: boolean } {
  const words = wordsOf(cmd).slice(1);
  const out: { kind: "chat" | "service" | "command"; session?: string; directory?: string; server?: string; standalone?: boolean } = { kind: "chat" };
  let first = true;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w.startsWith("-")) {
      const eq = w.indexOf("=");
      const name = eq > 0 ? w.slice(0, eq) : w;
      const value = eq > 0 ? w.slice(eq + 1) : VALUE_FLAGS.has(name) ? words[++i] : undefined;
      if ((name === "--session" || name === "-s") && value && /^ses_[A-Za-z0-9]+$/.test(value)) out.session = value;
      if (name === "--server" && value) out.server = value;
      if (name === "--standalone") out.standalone = true;
      continue;
    }
    if (first && w === "serve") return { kind: "service" };
    if (first && SUBCOMMANDS.has(w)) return { kind: "command" };
    if (!(first && w === "mini")) out.directory = w;
    first = false;
  }
  return out;
}

/** opencode itself (`opencode`, `opencode2`, with or without .exe), never one of its helpers (`opencode-pty`: the terminals of every chat). */
export const isOpencode = (cmd: string): boolean => /^opencode\d*(\.exe|\.cmd)?$/i.test((wordsOf(cmd)[0] ?? "").split(/[\\/]/).pop() ?? "");

/** One PowerShell call for every opencode process: `P|pid|parent|memory|start ms|command line`. */
export const WINDOWS_LIST =
  "$ProgressPreference='SilentlyContinue'; $ErrorActionPreference='SilentlyContinue'; " +
  "foreach ($x in @(Get-CimInstance Win32_Process -Filter \"Name like 'opencode%'\" -Property ProcessId,ParentProcessId,WorkingSetSize,CreationDate,CommandLine)) { " +
  "$t = if ($x.CreationDate) { [int64](($x.CreationDate.ToUniversalTime() - [datetime]'1970-01-01').TotalMilliseconds) } else { 0 }; " +
  "$c = \"$($x.CommandLine)\" -replace '[\\r\\n|]', ' '; \"P|$($x.ProcessId)|$($x.ParentProcessId)|$($x.WorkingSetSize)|$t|$c\" }";

export function parseWindowsList(text: string): Proc[] {
  const out: Proc[] = [];
  for (const line of text.split(/\r?\n/)) {
    const f = line.trim().split("|");
    if (f[0] !== "P" || !Number(f[1])) continue;
    out.push({ pid: Number(f[1]), ppid: Number(f[2]) || 0, mem: Number(f[3]) || 0, ...(Number(f[4]) ? { created: Number(f[4]) } : {}), cmd: f.slice(5).join("|").trim() });
  }
  return out;
}

/** `ps -eo pid=,ppid=,rss=,etime=,args=`: the lines of an opencode program (rss in KiB, etime as [[dd-]hh:]mm:ss). */
export function parsePs(text: string, now: number): Proc[] {
  const out: Proc[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s+(.*)$/.exec(line);
    if (!m || !/(^|[\\/])opencode[^\\/\s]*(\s|$)/.test(m[8])) continue;
    const seconds = Number(m[4] ?? 0) * 86400 + Number(m[5] ?? 0) * 3600 + Number(m[6]) * 60 + Number(m[7]);
    out.push({ pid: Number(m[1]), ppid: Number(m[2]), mem: Number(m[3]) * 1024, created: now - seconds * 1000, cmd: m[8].trim() });
  }
  return out;
}

export type ListProcs = (now: number) => Proc[];

const realList: ListProcs = (now) => {
  if (process.platform === "win32") {
    const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_LIST], { encoding: "utf8", timeout: 30_000 });
    return parseWindowsList(String(r.stdout ?? ""));
  }
  const r = spawnSync("ps", ["-eo", "pid=,ppid=,rss=,etime=,args="], { encoding: "utf8", timeout: 15_000 });
  return parsePs(String(r.stdout ?? ""), now);
};

/** The folder a program runs in, where the system tells it without a process (Linux); undefined elsewhere. */
function folderOfProcess(pid: number): string | undefined {
  try {
    return process.platform === "linux" ? readlinkSync(`/proc/${pid}/cwd`) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The chats on screen: an opencode process started by another opencode process is that one's helper (its memory counts for
 * the chat), the background service and one-off commands are left out.
 */
export function viewersOf(procs: Proc[], folderOf: (pid: number) => string | undefined = folderOfProcess): Viewer[] {
  procs = procs.filter((p) => isOpencode(p.cmd));
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const top = (p: Proc): Proc => {
    let cur = p;
    for (let i = 0; i < 8; i++) {
      const up = byPid.get(cur.ppid);
      if (!up || up === cur) break;
      cur = up;
    }
    return cur;
  };
  const out = new Map<number, Viewer>();
  for (const p of procs) {
    const root = top(p);
    const k = kindOf(root.cmd);
    if (k.kind !== "chat") continue;
    let v = out.get(root.pid);
    if (!v) {
      const directory = k.directory ?? folderOf(root.pid);
      v = { ...root, mem: 0, ...(k.session ? { session: k.session } : {}), ...(directory ? { directory } : {}), ...(k.server ? { server: k.server } : {}), ...(k.standalone ? { standalone: true } : {}) };
      out.set(root.pid, v);
    }
    v.mem += p.mem;
  }
  return [...out.values()].sort((a, b) => (a.created ?? 0) - (b.created ?? 0));
}

// ---- what the service knows ------------------------------------------------------------------------------------------

export interface SessionRow {
  id: string;
  parentID?: string;
  title?: string;
  time?: { created?: number; updated?: number; idle?: number };
  location?: { directory?: string };
}

export interface Service {
  sessions: SessionRow[];
  /** the chats that work or wait for an answer */
  active: Set<string>;
}

const SERVER_URL = /^https?:\/\/[A-Za-z0-9.:[\]-]+\/?$/;

/** The chats of one server and which of them are active: two requests. */
export function askService(server: string | undefined, run?: ApiRunner): Service {
  if (server !== undefined && !SERVER_URL.test(server)) throw new Error(`not a server address: ${server}`);
  const to = server ? ["--server", server] : [];
  const list = opencodeApi("GET", "/api/session", undefined, run, [...to, "--param", "limit=200", "--param", "order=desc"]) as { data?: SessionRow[] } | SessionRow[] | undefined;
  const rows = Array.isArray(list) ? list : Array.isArray(list?.data) ? list.data : [];
  const act = opencodeApi("GET", "/api/session/active", undefined, run, to) as { data?: Record<string, unknown> } | undefined;
  return { sessions: rows.filter((s) => s && typeof s.id === "string"), active: new Set(Object.keys(act?.data ?? {})) };
}

// ---- the verdict -----------------------------------------------------------------------------------------------------

export interface Verdict {
  pid: number;
  /** the chat it shows: the one it was started on, else the newest chat of its folder */
  session?: string;
  title?: string;
  directory?: string;
  memMb: number;
  idleMinutes: number;
  close: boolean;
  /** one of: idle, this-chat, works-or-waits, waits-for-answer, open-todo, story-run, not-idle-yet, used-last, cannot-ask, kept */
  why: string;
  reason: string;
}

export interface JudgeOpts {
  now: number;
  minutes: number;
  env: NodeJS.ProcessEnv;
  /** the chat that runs the command */
  ownSession?: string;
  keepPids?: number[];
  /** aihub closes by itself: the chat used last stays */
  keepUsedLast?: boolean;
}

const samePath = (a: string | undefined, b: string | undefined) => !!a && !!b && resolve(a).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() === resolve(b).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8").replace(/^﻿/, "")) as T;
  } catch {
    return undefined;
  }
}

/** An open point on a list counts this long after the list last changed; an older list is history. */
export const TODO_FRESH_MS = 12 * 3600_000;

interface Local {
  /** chats that started a chat of their own (`aihub chat start`): starter -> its chats */
  ownChats: Map<string, string[]>;
  /** the chat of a folder waits for the user (the plugin's status file), also after a restart that did not resume it */
  waits: (session: string | undefined, directory: string | undefined) => boolean;
  openTodo: (session: string) => boolean;
  storyRun: (directory: string) => boolean;
}

/** What aihub's own files say (small file reads in the config folder, no process). */
export function localFacts(env: NodeJS.ProcessEnv, now: number): Local {
  const dir = join(configHome(env), "sessions");
  const ownChats = new Map<string, string[]>();
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    /* no aihub files yet */
  }
  for (const n of names) {
    if (!/^chat-ses_[A-Za-z0-9]+\.json$/.test(n)) continue;
    const r = readJson<{ session?: string; startedBy?: string }>(join(dir, n));
    if (r?.session && r.startedBy) ownChats.set(r.startedBy, [...(ownChats.get(r.startedBy) ?? []), r.session]);
  }
  return {
    ownChats,
    waits: (session, directory) => {
      if (!directory) return false;
      const s = readJson<{ session?: string; state?: string; updatedAt?: string; notResumed?: { session?: string; reason?: string }[] }>(join(dir, `${folderKey(directory)}.agent.json`));
      if (!s) return false;
      if ((s.notResumed ?? []).some((n) => n.reason === "question" && (!session || n.session === session))) return true;
      return s.state === "waiting" && (!session || !s.session || s.session === session) && now - Date.parse(s.updatedAt ?? "") < TODO_FRESH_MS;
    },
    openTodo: (session) => {
      const p = readJson<{ open?: number; updatedAt?: string }>(join(dir, `todo-${session.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80)}.json`));
      return !!p && (p.open ?? 0) > 0 && now - Date.parse(p.updatedAt ?? "") < TODO_FRESH_MS;
    },
    storyRun: (directory) => {
      try {
        return readdirSync(directory).filter((n) => /^\.aihub-run-(\d+|task-[a-z0-9-]+)\.json$/.test(n)).some((n) => readJson<{ state?: string }>(join(directory, n))?.state === "running");
      } catch {
        return false;
      }
    },
  };
}

/**
 * Which chats on screen may be closed. `services`: what each server said (key: its address, "" for the background service);
 * a server that could not be asked is absent and its chats stay open.
 */
export function judge(viewers: Viewer[], services: Map<string, Service>, o: JudgeOpts, local: Local = localFacts(o.env, o.now)): Verdict[] {
  const minutesOf = (ms: number) => Math.max(0, Math.floor(ms / 60_000));
  const drafts = viewers.map((v) => {
    const base = { pid: v.pid, memMb: Math.round(v.mem / 1024 / 1024), ...(v.directory ? { directory: v.directory } : {}) };
    const keep = (why: string, reason: string, extra: Partial<Verdict> = {}): Verdict => ({ ...base, idleMinutes: minutesOf(o.now - (v.created ?? o.now)), ...extra, close: false, why, reason });
    const svc = v.standalone ? undefined : services.get(v.server ?? "");
    if (!svc) return { v, last: v.created ?? o.now, verdict: keep("cannot-ask", v.standalone ? "it runs on a private server (--standalone) that cannot be asked what it does" : "its opencode server did not answer, so it is not known whether it works") };
    const byId = new Map(svc.sessions.map((s) => [s.id, s]));
    const topOf = (id: string): string => {
      let cur = id;
      for (let i = 0; i < 20; i++) {
        const up = byId.get(cur)?.parentID;
        if (!up) break;
        cur = up;
      }
      return cur;
    };
    const tops = svc.sessions.filter((s) => !s.parentID);
    const started = v.session ? byId.get(v.session) : undefined;
    const directory = v.directory ?? started?.location?.directory;
    // the chats this viewer may show: those of its folder; without a folder every chat no other viewer's folder claims
    const claimed = viewers.filter((x) => x !== v).map((x) => x.directory ?? (x.session ? byId.get(x.session)?.location?.directory : undefined)).filter(Boolean) as string[];
    const cands = directory ? tops.filter((s) => s.id === v.session || samePath(s.location?.directory, directory)) : tops.filter((s) => !claimed.some((c) => samePath(c, s.location?.directory)));
    const ids = new Set(cands.map((s) => s.id));
    const shown = started ?? [...cands].sort((a, b) => (b.time?.updated ?? 0) - (a.time?.updated ?? 0))[0];
    const at = (s: SessionRow) => Math.max(s.time?.created ?? 0, s.time?.updated ?? 0, s.time?.idle ?? 0);
    const last = Math.max(v.created ?? 0, ...svc.sessions.filter((s) => ids.has(topOf(s.id))).map(at));
    const head = { ...(shown ? { session: shown.id, ...(shown.title ? { title: shown.title } : {}) } : {}), ...(directory ? { directory } : {}), idleMinutes: minutesOf(o.now - (last || o.now)) };
    const k = (why: string, reason: string) => ({ v, last, verdict: keep(why, reason, head) });

    if ((o.keepPids ?? []).includes(v.pid)) return k("kept", "you asked to keep it (--keep-pid)");
    if (o.ownSession && (ids.has(o.ownSession) || (!directory && !v.session))) return k("this-chat", ids.has(o.ownSession) ? "it is the chat that runs this command" : "it may be the chat that runs this command (its folder is not known)");
    // active: the chat itself, one of its subagents, a chat of its own, or a chat the service knows and this list does not
    const activeTop = [...svc.active].map((id) => (byId.has(id) ? topOf(id) : undefined));
    if (activeTop.includes(undefined)) return k("works-or-waits", "a chat works that could not be placed, so every chat stays open");
    const busy = cands.find((s) => activeTop.includes(s.id) || (local.ownChats.get(s.id) ?? []).some((own) => svc.active.has(own)));
    if (busy) return k("works-or-waits", local.waits(busy.id, busy.location?.directory) ? "it waits for your answer" : `it works or waits for an answer${busy.id === shown?.id ? "" : ` (${busy.title ?? busy.id} in the same folder)`}`);
    if (cands.some((s) => local.waits(s.id, s.location?.directory))) return k("waits-for-answer", "it has an open question for you");
    if (cands.some((s) => local.openTodo(s.id))) return k("open-todo", "it has open to-do points (aihub todo list)");
    if (directory && local.storyRun(directory)) return k("story-run", "a story run is running in its folder");
    if (o.now - last < o.minutes * 60_000) return k("not-idle-yet", `idle ${head.idleMinutes} min (closes after ${o.minutes})`);
    return { v, last, verdict: { ...base, ...head, close: true, why: "idle", reason: `idle ${head.idleMinutes} min` } as Verdict };
  });
  if (o.keepUsedLast) {
    // the chat used last is the one the user most likely looks at
    const newest = [...drafts].sort((a, b) => b.last - a.last)[0];
    if (newest?.verdict.close) newest.verdict = { ...newest.verdict, close: false, why: "used-last", reason: "it is the chat you used last" };
  }
  return drafts.map((d) => d.verdict);
}

// ---- closing ---------------------------------------------------------------------------------------------------------

export interface ClosedChat {
  session?: string;
  title?: string;
  directory?: string;
  memMb: number;
  idleMinutes: number;
  closedAt: string;
  handoff?: string;
  /** the command that shows the chat again */
  reopen: string;
}

export const closedFile = (env: NodeJS.ProcessEnv) => join(configHome(env), "sessions", "idle-chats.json");
export const CLOSED_KEEP = 20;
export const CLOSED_KEEP_MS = 7 * 24 * 3600_000;

export interface ClosedNote {
  schema: 1;
  /** when aihub last closed chats */
  at: string;
  /** one line for the status bar and `aihub status` */
  line: string;
  freedMb: number;
  closed: ClosedChat[];
}

export const readClosed = (env: NodeJS.ProcessEnv): ClosedNote | undefined => readJson<ClosedNote>(closedFile(env));

export const reopenCommand = (c: { session?: string; directory?: string }): string =>
  `opencode${c.session ? ` --session ${c.session}` : ""}${c.directory ? ` "${c.directory}"` : ""}`;

/** "3 idle chats closed (570 MB freed); reopen: aihub chats list". */
export const closedLine = (count: number, freedMb: number): string => `${count} idle ${count === 1 ? "chat" : "chats"} closed (${freedMb} MB freed); reopen: aihub chats list`;

/** The line shows this long after the chats were closed. */
export const LINE_FRESH_MS = 12 * 3600_000;

/** The line for `aihub status` and the bar, while it is fresh; "" otherwise. */
export function idleChatsLine(env: NodeJS.ProcessEnv, now: number): string {
  const n = readClosed(env);
  return n?.line && now - Date.parse(n.at) < LINE_FRESH_MS ? n.line : "";
}

export function noteClosed(env: NodeJS.ProcessEnv, closed: ClosedChat[], now: number): ClosedNote {
  const before = (readClosed(env)?.closed ?? []).filter((c) => now - Date.parse(c.closedAt) < CLOSED_KEEP_MS && !closed.some((n) => n.session && n.session === c.session));
  const freedMb = closed.reduce((s, c) => s + c.memMb, 0);
  const note: ClosedNote = { schema: 1, at: new Date(now).toISOString(), line: closedLine(closed.length, freedMb), freedMb, closed: [...closed, ...before].slice(0, CLOSED_KEEP) };
  mkdirSync(join(configHome(env), "sessions"), { recursive: true });
  writeFileSync(closedFile(env), JSON.stringify(note) + "\n", "utf8");
  return note;
}

export type Kill = (pid: number) => boolean;

/**
 * Ends a chat's program: on Windows the process with its helpers, and only while it still has an opencode name (a pid that was
 * given to another program in the meantime is never hit); elsewhere the ordinary end signal, which opencode handles itself.
 */
export const realKill: Kill = (pid) => {
  if (!Number.isInteger(pid) || pid <= 4) return false;
  if (process.platform === "win32") return spawnSync("taskkill.exe", ["/T", "/F", "/FI", `PID eq ${pid}`, "/FI", "IMAGENAME eq opencode*"], { encoding: "utf8", timeout: 15_000 }).status === 0;
  try {
    process.kill(pid, "SIGTERM");
    return true;
  } catch {
    return false;
  }
};

export interface Deps {
  list?: ListProcs;
  api?: ApiRunner;
  kill?: Kill;
  /** writes the handoff of a chat's folder before it closes; returns the file */
  handoff?: (directory: string) => string | undefined;
}

export interface Look {
  verdicts: Verdict[];
  minutes: number;
}

/** The chats on screen and what would happen to each. No chat on screen: nothing is asked of the service. */
export function look(o: JudgeOpts, deps: Deps = {}): Look {
  const viewers = viewersOf((deps.list ?? realList)(o.now));
  const services = new Map<string, Service>();
  for (const server of new Set(viewers.filter((v) => !v.standalone).map((v) => v.server ?? ""))) {
    try {
      services.set(server, askService(server || undefined, deps.api));
    } catch {
      /* this server did not answer: its chats stay open */
    }
  }
  return { verdicts: judge(viewers, services, o), minutes: o.minutes };
}

/** Closes the idle chats: the handoff of each folder first, then the program; what was closed is noted for the bar. */
export function closeIdle(o: JudgeOpts, deps: Deps = {}): { verdicts: Verdict[]; closed: ClosedChat[]; note?: ClosedNote } {
  const { verdicts } = look(o, deps);
  const closed: ClosedChat[] = [];
  for (const v of verdicts.filter((x) => x.close)) {
    let handoff: string | undefined;
    if (v.session && v.directory && existsSync(v.directory)) {
      try {
        handoff = deps.handoff?.(v.directory);
      } catch {
        /* the handoff is a help for the next chat: the conversation itself stays in opencode */
      }
    }
    if (!(deps.kill ?? realKill)(v.pid)) {
      v.close = false;
      v.why = "kept";
      v.reason = "it could not be closed (it may have ended already)";
      continue;
    }
    closed.push({ ...(v.session ? { session: v.session } : {}), ...(v.title ? { title: v.title } : {}), ...(v.directory ? { directory: v.directory } : {}), memMb: v.memMb, idleMinutes: v.idleMinutes, closedAt: new Date(o.now).toISOString(), ...(handoff ? { handoff } : {}), reopen: reopenCommand(v) });
  }
  return { verdicts, closed, ...(closed.length ? { note: noteClosed(o.env, closed, o.now) } : {}) };
}
