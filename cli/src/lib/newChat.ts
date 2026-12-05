import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { aihubDir } from "./aihubDir.js";
import { configHome } from "./configHome.js";
import type { Ctx } from "./context.js";
import { readState, setFolderOf, stateFile, writeState, type RunState } from "./e2e/state.js";
import { AihubError } from "./errors.js";
import { folderKey } from "./folderKey.js";
import { currentBranch, repoRoot, workItemFromBranch } from "./git.js";
import { autopilotOn, goalStory, opencodeGoal, readGoal, writeGoal, type GoalId } from "./goal.js";
import { boardFor, boardText, view } from "./jobs.js";
import { readJournal } from "./journal.js";
import { resume } from "./resume.js";
import { readSetFile } from "./setFile.js";
import { loadTeam } from "./team.js";
import { callerSession, chatListOf, openText, readList, takeTodos } from "./todo.js";

/**
 * A new chat that goes on where this one stopped. A long conversation costs more with every turn (the whole context is sent
 * again), so aihub says at a natural point (after a commit, a PR, a finished task) "this chat is big, a new chat saves costs",
 * writes a short handoff and gives one line to paste into the new chat. The size comes from the opencode 2.0 plugin
 * `aihub-session-size` (plugins/opencode2); other clients have no size, there the agent offers `aihub handoff --new-chat`.
 * Never a stop: the user who goes on, goes on; with an active goal the agent goes on by itself.
 */

export interface Thresholds {
  contextTokens: number;
  costEuro: number;
  compactions: number;
}

/** The defaults; <config home>/settings.json overrides each (0 switches that one off). */
export const DEFAULT_THRESHOLDS: Thresholds = { contextTokens: 150_000, costEuro: 3, compactions: 2 };
const SETTING = { contextTokens: "suggestNewChatAtContextTokens", costEuro: "suggestNewChatAtCostEuro", compactions: "suggestNewChatAfterCompactions" } as const;

/** opencode reports the provider's price in dollars; the message says "about €" (an estimate, not an invoice). */
export const EURO_PER_DOLLAR = 0.9;

export function thresholds(env: NodeJS.ProcessEnv): Thresholds {
  let file: Record<string, unknown> = {};
  try {
    file = JSON.parse(readFileSync(join(configHome(env), "settings.json"), "utf8").replace(/^﻿/, "")) as Record<string, unknown>;
  } catch {
    /* no settings file: the defaults */
  }
  const pick = (k: keyof Thresholds) => {
    const v = file[SETTING[k]];
    return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : DEFAULT_THRESHOLDS[k];
  };
  return { contextTokens: pick("contextTokens"), costEuro: pick("costEuro"), compactions: pick("compactions") };
}

// ---- the size of the conversation (written by the opencode 2.0 plugin) ------------------------------------------------

export interface SessionSize {
  directory: string;
  sessionID: string;
  contextTokens: number;
  costUsd: number;
  /** opencode 2.0: the cost of the subagents of this chat (they count for the budget, not for the context) */
  subagentCostUsd?: number;
  compactions: number;
  turns: number;
  updatedAt: string;
}

export { folderKey };

const sessionsDir = (env: NodeJS.ProcessEnv) => join(configHome(env), "sessions");

/** A size older than this is of a chat that is not running any more (the plugin writes after every turn). */
export const SIZE_FRESH_MS = 2 * 3600_000;

/**
 * The plugin notes which chat just started an aihub command; younger than this it is the chat of this run. The plugin rewrites
 * the note of the same chat at most every 30 s (LAST_CALL_REWRITE_MS), so this leaves a command a minute of its own.
 */
export const LAST_CALL_FRESH_MS = 90_000;

/**
 * "Open this in VS Code": the link of a window's folder to a chat, `<config home>/sessions/<folder key>.open.json`
 * ({ folder, session, at }), never in the work folder. PyCharm Git takes it once when that window starts and opens its opencode
 * terminal on that chat (`opencode --session <id>`) instead of a new one.
 */
export const openLinkFile = (env: NodeJS.ProcessEnv, folder: string) => join(sessionsDir(env), `${folderKey(folder)}.open.json`);

/**
 * Every way aihub opens a VS Code window (`open vscode`, `worktree open`, a story's set) links it to the chat that runs the command
 * (the plugin notes it at every aihub call), else to the chat of `statusFolder` (its agent status). Returns the session, if any.
 */
export function linkChatToWindow(ctx: Ctx, folders: string[], statusFolder?: string, chat?: string): string | undefined {
  const now = (ctx.now ?? Date.now)();
  const read = <T>(f: string): T | undefined => {
    try {
      return JSON.parse(readFileSync(f, "utf8").replace(/^\uFEFF/, "")) as T;
    } catch {
      return undefined;
    }
  };
  const call = read<{ sessionID?: string; at?: string }>(join(sessionsDir(ctx.env), "last-aihub-call.json"));
  // `chat`: the window is for that chat (a chat of its own, `aihub chat`), not for the one that runs the command
  let session = chat ?? (call?.sessionID && now - Date.parse(call.at ?? "") < LAST_CALL_FRESH_MS ? call.sessionID : undefined);
  if (!session && statusFolder) session = read<{ session?: string }>(join(sessionsDir(ctx.env), `${folderKey(statusFolder)}.agent.json`))?.session || undefined;
  if (!session) return undefined;
  for (const f of new Set(folders.filter(Boolean).map((x) => resolve(x)))) {
    try {
      mkdirSync(sessionsDir(ctx.env), { recursive: true });
      writeFileSync(openLinkFile(ctx.env, f), JSON.stringify({ schema: 1, folder: f, session, at: new Date(now).toISOString() }) + "\n", "utf8");
    } catch {
      /* the link is a convenience: the window still opens */
    }
  }
  return session;
}

function readSize(f: string, now: number): SessionSize | undefined {
  try {
    const s = JSON.parse(readFileSync(f, "utf8").replace(/^\uFEFF/, "")) as SessionSize;
    // the plugin writes a new chat with an empty updatedAt (before its first turn ended): the file's own time counts then
    const at = Date.parse(s.updatedAt) || statSync(f).mtimeMs;
    if (s.sessionID && now - at < SIZE_FRESH_MS) return s;
  } catch {
    /* unreadable: no size */
  }
  return undefined;
}

/** The size of the chat that started this aihub run (it may run in a sister repository or another worktree). */
function sizeOfCaller(ctx: Ctx, now: number): SessionSize | undefined {
  try {
    const call = JSON.parse(readFileSync(join(sessionsDir(ctx.env), "last-aihub-call.json"), "utf8")) as { sessionID?: string; directory?: string; at?: string };
    if (!call.sessionID || !call.directory || !(now - Date.parse(call.at ?? "") < LAST_CALL_FRESH_MS)) return undefined;
    const s = readSize(join(sessionsDir(ctx.env), `${folderKey(call.directory)}.json`), now);
    return s?.sessionID === call.sessionID ? s : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The size of the chat of this run: the chat that just started it (the plugin's note), else the chat that runs in this folder
 * or a folder above it (opencode may run in the set folder, aihub in a repo).
 */
export function sessionSize(ctx: Ctx): SessionSize | undefined {
  const now = (ctx.now ?? Date.now)();
  const caller = sizeOfCaller(ctx, now);
  if (caller) return caller;
  let d = resolve(ctx.cwd);
  for (let i = 0; i < 8; i++) {
    const f = join(sessionsDir(ctx.env), `${folderKey(d)}.json`);
    if (existsSync(f)) return readSize(f, now);
    const up = dirname(d);
    if (up === d) break;
    d = up;
  }
  return undefined;
}

type Reason = keyof Thresholds;

/** Which thresholds this chat has passed. */
export function passed(s: SessionSize, t: Thresholds): Reason[] {
  const out: Reason[] = [];
  if (t.contextTokens > 0 && s.contextTokens >= t.contextTokens) out.push("contextTokens");
  if (t.costEuro > 0 && s.costUsd * EURO_PER_DOLLAR >= t.costEuro) out.push("costEuro");
  if (t.compactions > 0 && s.compactions >= t.compactions) out.push("compactions");
  return out;
}

/** How many steps of the context and cost thresholds this chat has passed: the suggestion comes again at every further one. */
export function growthSteps(s: SessionSize, t: Thresholds): number {
  const context = t.contextTokens > 0 ? Math.floor(s.contextTokens / t.contextTokens) : 0;
  const cost = t.costEuro > 0 ? Math.floor((s.costUsd * EURO_PER_DOLLAR) / t.costEuro) : 0;
  return Math.max(context, cost);
}

const toldFile = (ctx: Ctx, s: SessionSize) => join(sessionsDir(ctx.env), `${folderKey(s.directory)}.told.json`);

/** The user's corrections and prohibitions in the chat of this run, word for word (plugins/opencode2/aihub-session-size.js). */
export function userSaid(ctx: Ctx): string[] {
  const id = sessionSize(ctx)?.sessionID;
  if (!id) return [];
  try {
    const f = join(sessionsDir(ctx.env), `said-${id.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80)}.json`);
    const said = (JSON.parse(readFileSync(f, "utf8")) as { said?: unknown }).said;
    return Array.isArray(said) ? said.filter((l): l is string => typeof l === "string") : [];
  } catch {
    return [];
  }
}

// ---- the handoff ----------------------------------------------------------------------------------------------------------

type Lang = "nl" | "en";

export interface Where {
  root?: string;
  branch?: string;
  story?: number;
  set?: string;
  lang: Lang;
}

export function where(ctx: Ctx, id?: number): Where {
  let root: string | undefined;
  let branch: string | undefined;
  try {
    root = repoRoot(ctx.cwd);
    branch = currentBranch(root);
  } catch {
    /* not in a repository (a set folder, a loose task): no branch */
  }
  const set = setFolderOf(ctx.cwd);
  const setFile = set ? readSetFile(set) : undefined;
  const story = id ?? setFile?.top.story ?? (branch ? workItemFromBranch(branch) : undefined);
  let lang: Lang = "en";
  try {
    // in a set folder (no repository itself) the team of its first repository
    lang = (loadTeam(root ?? setFile?.top.repos[0]?.path ?? ctx.cwd).language ?? "en") === "nl" ? "nl" : "en";
  } catch {
    /* no team.yaml: English */
  }
  return { root, branch, story, set, lang };
}

const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80);

/** Where the handoff is kept: next to the story's run state (set folder or .git/aihub), else per branch, else per folder. */
export function handoffFile(ctx: Ctx, w: Where): string {
  if (w.story) {
    const run = stateFile(ctx, w.story, "run");
    return join(dirname(run), basename(run).startsWith(".aihub-") ? `.aihub-handoff-${w.story}.md` : `handoff-${w.story}.md`);
  }
  if (w.root && w.branch) return aihubDir(w.root, `handoff-${safe(w.branch)}.md`);
  return join(configHome(ctx.env), "handoff", `${folderKey(ctx.cwd)}.md`);
}

/** A copy per story (else per branch) in the user's config folder: a new chat in another set or worktree of it finds it there. */
export function sharedHandoffFile(ctx: Ctx, w: Where): string | undefined {
  if (w.story) return join(configHome(ctx.env), "handoff", `story-${w.story}.md`);
  if (w.branch) return join(configHome(ctx.env), "handoff", `branch-${safe(w.branch)}.md`);
  return undefined;
}

const T = {
  nl: {
    title: "Overdracht", story: "story", branch: "branch", folder: "map", goal: "Doel", active: "actief", paused: "gepauzeerd", reached: "bereikt",
    pr: "PR", board: "Bord", agent: "Open vragen en besluiten", said: "De gebruiker zei (letterlijk, geldt nog)", next: "Volgende stap", none: "geen",
    paste: (what: string, cmd: string) => `Ga verder met ${what}: draai eerst "${cmd}" en ga door met de volgende stap.`,
    big: (size: string) => `Nieuw gesprek: dit gesprek is groot (${size}). Een nieuw gesprek scheelt kosten. Plak daar:`,
    tokens: (n: string) => `${n} tokens`, euro: (n: string) => `ongeveer €${n}`, comp: (n: number) => `${n} keer samengevat`,
    written: "Overdracht",
    goalPaused: (cmd: string) => `Doel gepauzeerd voor het nieuwe gesprek; "aihub resume" zet het daar weer aan (of: ${cmd})`,
    setGoal: "En zet daar het doel (plak het als eigen bericht):",
    goalBack: "Doel weer actief",
  },
  en: {
    title: "Handoff", story: "story", branch: "branch", folder: "folder", goal: "Goal", active: "active", paused: "paused", reached: "reached",
    pr: "PR", board: "Board", agent: "Open questions and decisions", said: "The user said (verbatim, still holds)", next: "Next step", none: "none",
    paste: (what: string, cmd: string) => `Go on with ${what}: first run "${cmd}" and go on with the next step.`,
    big: (size: string) => `New chat: this chat is big (${size}). A new chat saves costs. Paste there:`,
    tokens: (n: string) => `${n} tokens`, euro: (n: string) => `about €${n}`, comp: (n: number) => `summarised ${n} times`,
    written: "Handoff",
    goalPaused: (cmd: string) => `Goal paused for the new chat; "aihub resume" switches it on there (or: ${cmd})`,
    setGoal: "And set the goal there (paste it as a message of its own):",
    goalBack: "Goal active again",
  },
};

/** A path as a chat shows it: forward slashes (Windows takes them), so markdown never eats a backslash ("\." becomes "."). */
export const shownPath = (p: string): string => p.replace(/\\/g, "/");

/** The one line for the new chat. */
export function pasteLine(w: Where, cwd: string): string {
  const t = T[w.lang];
  if (w.story) return t.paste(`${t.story} ${w.story}`, `aihub resume --id ${w.story}`);
  if (w.branch) return t.paste(`${t.branch} ${w.branch}`, "aihub resume");
  return t.paste(`${t.folder} ${basename(resolve(cwd))}`, "aihub resume");
}

export interface Handoff {
  file: string;
  line: string;
  text: string;
  /** the `/goal ...` line for the new chat, when this chat has a goal that is not reached */
  goal?: string;
}

/**
 * The goal the new chat goes on with: the aihub goal of the story or task (not done), else the chat's own opencode /goal (not
 * reached); as the `/goal` line to paste there.
 * @example goalLine(ctx, where(ctx)) // "/goal Story #123 af: integratietest groen ... Klaar als: 1) ..."
 */
export function goalLine(ctx: Ctx, w: Where): string | undefined {
  let text: string | undefined;
  try {
    const g = readGoal(ctx, goalStory(ctx, w.story));
    if (g && g.state !== "done") text = [g.text, ...(g.criteria?.length ? [`${w.lang === "nl" ? "Klaar als" : "Done when"}: ${g.criteria.map((c, i) => `${i + 1}) ${c.text}`).join("; ")}`] : [])].join(" ");
  } catch {
    /* no aihub goal here */
  }
  if (!text) {
    const oc = opencodeGoal(ctx);
    if (oc?.text && oc.status !== "reached") text = oc.text;
  }
  return text ? `/goal ${text.replace(/\s+/g, " ").trim()}` : undefined;
}

/** Writes the handoff (local only: git state, journal, goal, job board, the agent's own words) and returns the paste line. */
export function writeHandoff(ctx: Ctx, o: { id?: number; text?: string } = {}): Handoff {
  const w = where(ctx, o.id);
  const t = T[w.lang];
  const nowMs = (ctx.now ?? Date.now)();
  const d = new Date(nowMs);
  const p2 = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`; // local time: what the user reads
  const subject = w.story ? `${t.story} ${w.story}` : w.branch ? `${t.branch} ${w.branch}` : `${t.folder} ${basename(resolve(ctx.cwd))}`;
  const lines: string[] = [`# ${t.title} ${subject} (${stamp})`];
  if (w.story) {
    const g = readGoal(ctx, w.story);
    if (g) lines.push(`${t.goal}: ${g.text.replace(/\s+/g, " ").slice(0, 300)} (${g.state === "active" ? t.active : g.state === "paused" ? t.paused : t.reached})`);
  }
  if (w.root) {
    try {
      // the same lines as `aihub status --resume`: last step, plan done/left, next step, branch state, note, set
      lines.push(...resume({ ...ctx, cwd: w.root }).text.split("\n"));
    } catch {
      /* a detached HEAD or a broken repository: the rest of the handoff still helps */
    }
    const pr = readJournal(w.root).filter((e) => e.branch === w.branch && e.status === "ok" && /^aihub pr create/.test(e.command)).pop();
    if (pr) lines.push(`${t.pr}: ${pr.result}`);
  }
  if (w.story) {
    try {
      const v = view(boardFor(ctx, { id: String(w.story) }), nowMs);
      if (v.jobs.length) {
        const open = v.jobs.filter((j) => j.shown !== "done").length;
        // only the head and the rows that are not done: the new chat needs what still runs, not the history
        const text = boardText(v).split("\n");
        lines.push(`${t.board}: ${text[0]}`, ...text.slice(1).filter((l) => !/^done\s/.test(l)).slice(0, open + 2).map((l) => `  ${l}`));
      }
    } catch {
      /* no board */
    }
  }
  // the user's own corrections in this chat, verbatim (the opencode 2.0 plugin keeps them): they hold in the new chat too
  const said = userSaid(ctx);
  if (said.length) lines.push(`${t.said}:`, ...said.map((l) => `  - ${l}`));
  const own = (o.text ?? "").trim();
  if (own) lines.push(`${t.agent}:`, ...own.split(/\r?\n/).slice(0, 15).map((l) => (l.trim() ? `  ${l.trim().slice(0, 300)}` : "")).filter(Boolean));
  const line = pasteLine(w, ctx.cwd);
  const goal = goalLine(ctx, w);
  if (goal) lines.push("", t.setGoal, goal);
  const text = lines.join("\n") + "\n";
  const file = handoffFile(ctx, w);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text, "utf8");
  const copy = sharedHandoffFile(ctx, w);
  if (copy) {
    try {
      mkdirSync(dirname(copy), { recursive: true });
      writeFileSync(copy, text, "utf8");
    } catch {
      /* the copy is a convenience */
    }
  }
  // which chat wrote it: a new chat that goes on with it (aihub resume) hands this one over, so they do not both work on
  const writer = sessionSize(ctx)?.sessionID;
  if (writer) {
    try {
      mkdirSync(sessionsDir(ctx.env), { recursive: true });
      writeFileSync(wroteFile(ctx.env, writer), JSON.stringify({ sessionID: writer, at: d.toISOString(), handoff: file, ...(copy ? { copy } : {}) }) + "\n", "utf8");
    } catch {
      /* the note is a convenience */
    }
  }
  return { file, line, text, ...(goal ? { goal } : {}) };
}

/** The marker the opencode 2.0 plugin reads: this chat was handed off, so its goal and restart continuations are stopped. */
export const handedOffFile = (env: NodeJS.ProcessEnv, sessionID: string) => join(sessionsDir(env), `handed-off-${safe(sessionID)}.json`);

export interface HandOver extends Handoff {
  /** the goal that was active and is now paused (the new chat resumes it) */
  pausedGoal?: GoalId;
  /** the chat that was handed off, when the plugin told its size */
  sessionID?: string;
}

/**
 * The user goes on in a new chat: the handoff, the active goal paused (else the old chat goes on by itself next to the new one)
 * and the old chat marked as handed off for the plugin. Soft: the old chat finishes its step and starts no new work.
 */
export function handOver(ctx: Ctx, o: { id?: number; text?: string } = {}): HandOver {
  let pausedGoal: GoalId | undefined;
  try {
    const id = goalStory(ctx, o.id);
    if (readGoal(ctx, id)?.state === "active") {
      writeGoal(ctx, id, (g) => g && { ...g, state: "paused", pausedForNewChat: true });
      pausedGoal = id;
    }
  } catch {
    /* no goal here */
  }
  const h = writeHandoff(ctx, o);
  if (pausedGoal !== undefined) {
    const t = T[where(ctx, o.id).lang];
    appendFileSync(h.file, `${t.goalPaused(`aihub goal resume --id ${pausedGoal}`)}\n`, "utf8");
  }
  const sessionID = sessionSize(ctx)?.sessionID;
  if (sessionID) {
    const f = handedOffFile(ctx.env, sessionID);
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, JSON.stringify({ sessionID, at: new Date((ctx.now ?? Date.now)()).toISOString(), handoff: h.file }) + "\n", "utf8");
  }
  return { ...h, pausedGoal, sessionID };
}

/** Which chat wrote a handoff (also the one the size hint writes): `aihub resume` in another chat hands that chat over. */
const wroteFile = (env: NodeJS.ProcessEnv, sessionID: string) => join(sessionsDir(env), `wrote-handoff-${safe(sessionID)}.json`);

/** The chat that wrote this handoff file (`aihub handoff --new-chat`, or the hint of a big chat), newest first. */
function handedOffBy(env: NodeJS.ProcessEnv, file: string): string | undefined {
  const dir = dirname(handedOffFile(env, "x"));
  let best: { sessionID: string; at: string } | undefined;
  try {
    for (const name of readdirSync(dir)) {
      if (!name.startsWith("handed-off-") && !name.startsWith("wrote-handoff-")) continue;
      const m = JSON.parse(readFileSync(join(dir, name), "utf8")) as { sessionID?: string; at?: string; handoff?: string; copy?: string };
      const same = [m.handoff, m.copy].some((f) => f && resolve(f) === resolve(file));
      if (m.sessionID && same && (!best || String(m.at) > best.at)) best = { sessionID: m.sessionID, at: String(m.at) };
    }
  } catch {
    /* no marker: nothing to take over */
  }
  return best?.sessionID;
}

/** A handoff is for the next chat: one older than this is history, not the state. */
export const HANDOFF_FRESH_MS = 7 * 24 * 3600_000;

/** `aihub resume`: the handoff (when there is a recent one) and what is true now, in few tokens. */
export function resumeText(ctx: Ctx, o: { id?: number } = {}): { file?: string; handoff?: string; now?: string; todo?: string[]; text: string } {
  const w = where(ctx, o.id);
  const nowMs = (ctx.now ?? Date.now)();
  // the handoff of this set or worktree, else the newest of the story's (or branch's) shared copy: written in another set
  const age = (f: string | undefined) => {
    try {
      return f && existsSync(f) ? nowMs - statSync(f).mtimeMs : Infinity;
    } catch {
      return Infinity;
    }
  };
  const local = handoffFile(ctx, w);
  const shared = sharedHandoffFile(ctx, w);
  const file = age(shared) < age(local) ? shared! : local;
  let handoff: string | undefined;
  try {
    if (age(file) < HANDOFF_FRESH_MS) handoff = readFileSync(file, "utf8").trim();
  } catch {
    /* unreadable: no handoff */
  }
  let now: string | undefined;
  if (w.root) {
    try {
      now = resume({ ...ctx, cwd: w.root }).text;
    } catch {
      /* not a branch: no live state */
    }
  }
  // `aihub resume` is the user asking to go on: the points the handed-off chat left open move to this chat's list. No handoff
  // of a chat, or no chat here: this chat keeps its own list (a new chat has none).
  let todo: string[] = [];
  let handedOver: string | undefined;
  try {
    const from = handoff ? handedOffBy(ctx.env, file) : undefined;
    if (from && callerSession(ctx) && from !== callerSession(ctx)) {
      takeTodos(ctx, from);
      // the chat that wrote the handoff goes on no more by itself (its goal, a restart, a background result): two chats on
      // one branch overwrote each other's commits. The user can still type in it; that work is the user's own.
      const marker = handedOffFile(ctx.env, from);
      if (!existsSync(marker)) {
        mkdirSync(dirname(marker), { recursive: true });
        writeFileSync(marker, JSON.stringify({ sessionID: from, at: new Date(nowMs).toISOString(), handoff: file, by: "resume" }) + "\n", "utf8");
        handedOver = from;
      }
    }
    const mine = chatListOf(ctx);
    if (mine) todo = openText(readList(mine));
  } catch {
    /* no list */
  }
  // the goal the handed-off chat paused for this one: on again here, so this chat goes on until it is reached
  let goalBack: string | undefined;
  try {
    const id = goalStory(ctx, w.story);
    const g = readGoal(ctx, id);
    if (g?.state === "paused" && g.pausedForNewChat) {
      writeGoal(ctx, id, (x) => x && { ...x, state: "active", pausedForNewChat: undefined });
      goalBack = `${T[w.lang].goalBack}: ${g.text.replace(/\s+/g, " ").slice(0, 300)}`;
    }
  } catch {
    /* no goal here */
  }
  if (!handoff && !now && !todo.length) throw new AihubError(w.lang === "nl" ? "geen overdracht en geen repository hier: aihub status, of aihub story recall --id <story>" : "no handoff and no repository here: aihub status, or aihub story recall --id <story>");
  // the live state wins: from the handoff only what the live lines do not say again (goal, PR, board, the agent's words)
  const live = new Set((now ?? "").split("\n"));
  // the "last time" line of the handoff only differs from the live one by its "... ago": the live one is enough
  const lastLine = /^(Vorige keer|Last time): /;
  const kept = handoff ? handoff.split("\n").filter((l) => !live.has(l) && !(now && lastLine.test(l))) : [];
  const todoLines = todo.length ? [...todo, '  (the to-do list of this chat: do the first open point; close it with aihub todo done <n> --note "<result>")'] : [];
  const over = handedOver
    ? [w.lang === "nl" ? `De vorige chat (${handedOver}) gaat niet meer vanzelf door (doel, herstart, achtergrondresultaten); typen daar kan nog.` : `The previous chat (${handedOver}) goes on no more by itself (goal, restart, background results); typing there still works.`]
    : [];
  const text = [...(goalBack ? [goalBack] : []), ...over, ...kept, ...(now ? [w.lang === "nl" ? "Nu:" : "Now:", ...now.split("\n").map((l) => `  ${l}`)] : []), ...todoLines].join("\n");
  return { file: handoff ? file : undefined, handoff, now, todo: todo.length ? todo : undefined, text };
}

// ---- the suggestion at a natural point -------------------------------------------------------------------------------------

/** A natural point to stop a chat: a step is finished (commit, PR, review answered, story finished, goal reached, build green). */
export function isNaturalPoint(name: string, args: string[]): boolean {
  if (args.includes("--help") || args.includes("--dry-run") || args.includes("--json")) return false;
  const sub = args[0] ?? "";
  if (name === "commit") return true;
  if (name === "pr") return sub === "create" || sub === "update";
  if (name === "comments") return sub === "reply";
  if (name === "story") return sub === "finish";
  if (name === "goal") return sub === "done";
  if (name === "pipeline") return sub === "follow";
  if (name === "jobs") return sub === "done";
  return false;
}

const k = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}K` : String(n));

/**
 * After a natural point: the lines that suggest a new chat, once per threshold per chat and again each time the chat passed
 * another step of the context or cost threshold; [] when the chat is small, has no size (not opencode 2.0) or was told already. With an active goal the agent goes on and the run state carries the suggestion.
 */
export function newChatHint(ctx: Ctx, nowMs = (ctx.now ?? Date.now)()): string[] {
  // a subagent never suggests a new chat: the size is its orchestrator's chat, and only the user can start a new one
  if (ctx.env.AIHUB_JOB?.trim()) return [];
  const s = sessionSize(ctx);
  if (!s) return [];
  if (ctx.env.OPENCODE_SESSION_ID && s.sessionID && ctx.env.OPENCODE_SESSION_ID !== s.sessionID) return [];
  const reasons = passed(s, thresholds(ctx.env));
  if (!reasons.length) return [];
  const tf = toldFile(ctx, s);
  let told: { sessionID?: string; reasons?: string[]; steps?: number } = {};
  try {
    told = JSON.parse(readFileSync(tf, "utf8")) as typeof told;
  } catch {
    /* never told */
  }
  const sameChat = told.sessionID === s.sessionID;
  const before = sameChat ? (told.reasons ?? []) : [];
  // a chat that goes on growing is told again at every further step (150K, 300K, 450K ...; €3, €6 ...), not only the first time
  const steps = growthSteps(s, thresholds(ctx.env));
  const toldSteps = sameChat ? (told.steps ?? 1) : 0;
  // the same step as when it was told: quiet. Fewer steps means it was summarised and is big again: told again
  if (reasons.every((r) => before.includes(r)) && steps === toldSteps) return [];
  const h = writeHandoff(ctx);
  mkdirSync(dirname(tf), { recursive: true });
  writeFileSync(tf, JSON.stringify({ sessionID: s.sessionID, reasons: [...new Set([...before, ...reasons])], steps, at: new Date(nowMs).toISOString() }) + "\n", "utf8");
  const w = where(ctx);
  const t = T[w.lang];
  const euro = s.costUsd * EURO_PER_DOLLAR;
  const size = [t.tokens(k(s.contextTokens)), ...(euro >= 0.01 ? [t.euro(euro.toFixed(2).replace(".", w.lang === "nl" ? "," : "."))] : []), ...(s.compactions ? [t.comp(s.compactions)] : [])].join(", ");
  const auto = autopilotOn(ctx);
  if (auto && w.story) {
    // the bar shows it; the run goes on
    try {
      const file = stateFile(ctx, w.story, "run");
      if (existsSync(file)) {
        const run = readState<RunState & { newChat?: unknown }>(file, {} as RunState);
        run.newChat = { at: new Date(nowMs).toISOString(), contextTokens: s.contextTokens, costEuro: Math.round(euro * 100) / 100, compactions: s.compactions, line: h.line, handoff: h.file };
        writeState(file, run);
      }
    } catch {
      /* the run state is a convenience */
    }
  }
  return [
    `${t.big(size)} ${h.line}`,
    ...(h.goal ? [`${t.setGoal} ${h.goal}`] : []),
    // forward slashes: a chat renders markdown, and "\." in a Windows path there loses its backslash (the pasted path broke)
    `${t.written}: ${shownPath(h.file)}`,
    auto || h.goal
      ? "(agent: the goal is active: give the lines above in your next report and go on with the next task; no stop, never pause the goal for it)"
      : "(agent: give the two lines above to the user once, word for word, at the end of your answer; it is no stop: if the user goes on, go on)",
  ];
}
