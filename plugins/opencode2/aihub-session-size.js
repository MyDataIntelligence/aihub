// aihub (opencode 2.0): how big the conversation of this folder is, so aihub can say at a natural point (after a commit, a PR,
// a finished task) "this chat is big, a new chat saves costs, paste this there". opencode itself reports it in its events:
// - session.step.ended: the tokens of one model call; input + cache read + cache write is what the context holds now;
// - session.usage.updated: the cost of the session so far (the provider's price; 0 on a subscription), and of its subagents;
// - session.compaction.ended: the conversation was summarised.
// One small JSON file per folder in the user's aihub config folder (<config home>/sessions/<key>.json, never in a work folder,
// so no editor sees a change): written when a turn ends, after a compaction, when the context passed another 10K tokens within
// a turn, and when another top-level session of this folder starts. Subagent
// sessions (with a parent) are not counted. No process is started, no network is used.
// Two more, so the CLI finds the right chat and the user hears in time that a new chat saves costs:
// - <config home>/sessions/last-aihub-call.json: which chat (and its folder) just started an aihub command, so an aihub run in a
//   sister repository or another worktree reads the size of the chat that started it, not of the folder it runs in;
// - at the end of a turn above the threshold (settings.json suggestNewChatAtContextTokens, default 150K, 0 = off) the
//   suggestion, again only after the context grew by another 50K: in the size file (`newChat`, for the bar and the CLI, which
//   says it at the next natural point). Before opencode 2.4 also one line in the chat (a synthetic message that starts no model
//   call); opencode 2.4 and later queue such a message in the chat's inbox until the user's next message, and `opencode run`
//   waits for that inbox forever, so there it stays out of the chat.
// - <config home>/sessions/said-<session>.json: the user's own corrections and prohibitions in this chat ("geen unit tests"),
//   verbatim. A summary (compaction) tends to soften them, so after each compaction they go back into the chat word for word,
//   and `aihub handoff --new-chat` puts them in the handoff.
// - <config home>/prefs.json: the same corrections across chats (cli/src/lib/prefs.ts). Said in a second chat, a correction
//   becomes a proposal for one of the user's own rules; the CLI says it once (`aihub prefs accept <n>`). Written only when a
//   message holds a correction that is new for this chat.
// - <config home>/sessions/asks-<session>.json: the last messages of the user in this chat, word for word (one write per
//   message of the user). `aihub todo add` reads them: a list starts only when the user asked for one, and a point gets the
//   user's own words. A message is never put on a list by itself.
// - <config home>/sessions/mode-<session>.json: the user switched aihub off for this chat ("zonder aihub", "negeer aihub",
//   "gewoon even snel", "geen proces"); "met aihub" removes it. While it is there the plugins send nothing into that chat (no
//   follow-up, no new-chat line, no words after a summary), except one line after a summary that says aihub is still off.
// - <config home>/sessions/todo-<session>.json (written by `aihub todo`, only read here): the to-do list of this chat, when the
//   user asked for one. After a summary in the middle of a turn its points that are not closed go back into the chat.
// - <config home>/sessions/once/: one empty file per event that led to a write or a line in the chat (onceForEvent), so a chat
//   that moved to another folder, whose events every folder's plugin sees, gets each of them once.
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** The folder as one key: the same on every spelling of a Windows path (the CLI computes the same key). */
export function folderKey(directory) {
  let d = resolve(String(directory)).replace(/\\/g, "/").replace(/\/+$/, "");
  if (process.platform === "win32" || /^[a-z]:\//i.test(d)) d = d.toLowerCase();
  return createHash("sha1").update(d).digest("hex").slice(0, 16);
}

/** The aihub config folder, as the CLI finds it (AIHUB_CONFIG_HOME, else XDG_CONFIG_HOME/aihub, else ~/.config/aihub). */
export const configHome = (env = process.env) => env.AIHUB_CONFIG_HOME || join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "aihub");

export const sizeFile = (directory, env = process.env) => join(configHome(env), "sessions", `${folderKey(directory)}.json`);
/** The budget of the chat in a folder (`aihub budget`, read by the bar): it moves with the chat ("Moved to"). */
export const budgetFile = (directory, env = process.env) => join(configHome(env), "sessions", `${folderKey(directory)}.budget.json`);

/** Within a turn the size is written again each time the context passes another multiple of this many tokens. */
export const STEP_WRITE = 10_000;

/** The CLI's default (cli/src/lib/newChat.ts DEFAULT_THRESHOLDS); settings.json suggestNewChatAtContextTokens overrides it. */
export const SUGGEST_AT = 150_000;
/** After a suggestion the next one comes only when the context grew by this many tokens. */
export const SUGGEST_AGAIN_AFTER = 50_000;

export const lastCallFile = (env = process.env) => join(configHome(env), "sessions", "last-aihub-call.json");
/**
 * The same chat in the same folder rewrites last-aihub-call.json only when it is this old: a turn of ten aihub calls is one
 * write, not ten. Half of what the CLI still accepts (cli/src/lib/newChat.ts LAST_CALL_FRESH_MS, 90 s), so a command that runs
 * up to a minute still finds its chat. Another chat or folder, or a file another process wrote since, is written at once.
 */
export const LAST_CALL_REWRITE_MS = 30_000;

export const saidFile = (sessionID, env = process.env) => join(configHome(env), "sessions", `said-${String(sessionID).replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80)}.json`);
export const SAID_MAX = 12;

/** The user's own messages in a chat, newest last: at most ASKS_KEEP, each cut at ASK_MAX characters. */
export const asksFile = (sessionID, env = process.env) => join(configHome(env), "sessions", `asks-${String(sessionID).replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80)}.json`);
export const ASKS_KEEP = 12;
export const ASK_MAX = 2000;
/** A follow-up a plugin sent as a message (the to-do list, a goal, a retry) is not the user speaking. */
/** "Hoe staat het?", "status?": a question about the work, not work. */
export const STATUS_QUESTION = /^(hoe staat het( ermee)?|hoe ver( ben je| is het)?|status|how far( are you)?|how is it going|where are we)[\s?.!]*$/i;
const notTheUser = (text) => /^(aihub: |The goal is not reached yet|Still not reached and no progress|The last attempt stopped on an error)/.test(text);

/** The user switched aihub off for this chat (cli/src/lib/chatMode.ts reads the same file). */
export const modeFile = (sessionID, env = process.env) => join(configHome(env), "sessions", `mode-${String(sessionID).replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80)}.json`);
const OFF_WORDS =
  /\b(?:zonder|negeer|ignore|without)\s+(?:(?:anders|even|ff|effe|maar|nu|now|dan|gewoon|just|de|het|the)\s+){0,3}aihub\b|(?:^|[,;:]\s*|\b(?:aub|graag|even|ff|dus|en|please|and)\s+)(?:geen|no)\s+(?:aihub[- ]?)?proce(?:s|ss)\b|\b(?:geen|no)\s+aihub\b|\bgewoon\s+(?:even|ff|effe)\s+snel\b|\baihub\s+(?:uit|off)\b/i;
const ON_WORDS = /\b(?:met|with)\s+aihub\b|\baihub\s+(?:(?:mag|kan|weer|maar|back)\s+){0,3}(?:aan|on)\b|\bgebruik\s+(?:weer\s+)?aihub\b|\buse\s+aihub\s+again\b/i;

/**
 * What a message of the user says about aihub for the rest of the chat: off ("zonder aihub", "negeer aihub", "gewoon even
 * snel", "geen proces", "aihub uit") or on again ("met aihub", "aihub weer aan"). Only the user's own lines: the first lines
 * of a message, sentence by sentence; the last one that says something wins. Undefined: nothing about it.
 */
export function aihubSwitch(text) {
  let out;
  for (const sentence of String(text || "").split(/\r?\n/).slice(0, 8).join("\n").split(/(?<=[.!?])\s+|\n/)) {
    const t = sentence.trim();
    if (t.length < 6 || t.length > 300) continue;
    if (OFF_WORDS.test(t)) out = { aihub: "off", words: t };
    else if (ON_WORDS.test(t)) out = { aihub: "on", words: t };
  }
  return out;
}
export function aihubOff(sessionID, env = process.env) {
  const m = sessionID ? read(modeFile(sessionID, env)) : undefined;
  return m && m.aihub === "off" ? m : undefined;
}
/** After a summary: the one line that keeps the user's choice (the summary may have lost it). */
export const offAgain = (mode) =>
  `aihub: off for this chat (the user said: ${JSON.stringify(String(mode.words || "").slice(0, 200))}; it still holds after the summary). No aihub process: no to-do list, worktree, guidelines step, story or pull request steps, research report. Own tools and git/az; a skill only as reference; an aihub command only when the user asks for it. The refusals stay: PRD, own force push, a protected branch, the workspaces never to touch.`;

/** The to-do list of a chat as `aihub todo` notes it (cli/src/lib/todo.ts): counts, the current point and the lines that are not closed. */
export const todoFile = (sessionID, env = process.env) => join(configHome(env), "sessions", `todo-${String(sessionID).replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80)}.json`);
export function readTodo(sessionID, env = process.env) {
  const p = sessionID ? read(todoFile(sessionID, env)) : undefined;
  // a note of before the list was per chat (a story's or a folder's list): gone, so the bar shows no list for this chat
  if (p && !String(p.key || "").startsWith("chat-")) {
    try {
      unlinkSync(todoFile(sessionID, env));
    } catch {
      // gone already
    }
    return undefined;
  }
  return p && typeof p.total === "number" && Array.isArray(p.lines) ? p : undefined;
}

/** The open points again after a summary: the list itself is in a file, the summary may have lost it. */
export const todoAgain = (todo) =>
  `aihub: the to-do list of this chat (${todo.done}/${todo.total} done; it still holds after the summary):\n${todo.lines.join("\n")}\nGo on with it; close a point in one call: aihub todo done <n> --note "<result>".`;

/**
 * The user's corrections and prohibitions in one message, verbatim: short sentences with "geen", "nooit", "never", "don't",
 * "do not", "no more", or "niet ... toevoegen/aanpassen/..." ("kun je aub geen unit test meenemen", "docs niet bijwerken").
 * Only the user's own lines: a long paste (a log, a conversation) is context, not a rule. A question is no rule, except a
 * polite prohibition ("kun je aub geen unit test meenemen?"); a later message can take a rule back (takenBack).
 */
export function correctionsIn(text) {
  const lines = String(text || "").split(/\r?\n/).slice(0, 8);
  const out = [];
  for (const sentence of lines.join("\n").split(/(?<=[.!?])\s+|\n/)) {
    const t = sentence.trim();
    if (t.length < 6 || t.length > 200) continue;
    // a question asks for something ("kun je niet gewoon even een schedule maken?"); only a polite prohibition counts
    if (ASKS_FOR_IT.test(t)) continue;
    if (t.endsWith("?")) {
      if (/\b(geen|nooit|never|no more|niet meer)\b/i.test(t)) out.push(t);
      continue;
    }
    if (/\b(geen|nooit|never|don'?t|do not|no more|niet meer)\b/i.test(t) || /\bniet\b.*\b(toevoegen|aanpassen|wijzigen|bijwerken|meenemen|maken|veranderen|committen|pushen|verwijderen)\b/i.test(t)) out.push(t);
  }
  return out;
}

/** How many of the agent's own answers are kept per chat (in memory), and how much of each. */
export const AGENT_TEXTS_KEEP = 6;
export const AGENT_TEXT_MAX = 8000;
/** A shorter sentence of the user can be in the agent's words by chance ("geen tests"): only a longer one counts as pasted. */
export const QUOTE_MIN = 30;

const plain = (text) =>
  String(text || "")
    .toLowerCase()
    .replace(/[*_`>#]+/g, "")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, " ")
    .trim();

/**
 * True when the sentence stands in what the agent said in this chat: the user pasted the agent's answer back, to ask about
 * it. Such a sentence is context, never a rule of the user ("Er is geen eerdere groene run gevonden ..." came back after a
 * summary as the user's own words, and the agent then argued against a run that was green).
 */
export function agentsOwnWords(sentence, agentTexts) {
  const s = plain(sentence).replace(/[.!?;:,]+$/, "");
  return s.length >= QUOTE_MIN && agentTexts.some((t) => t.includes(s));
}

/** "Kun je niet gewoon ...", "can't you just ...", "waarom niet ...": asks for the thing, never forbids it. */
const ASKS_FOR_IT = /\b(kun(nen)? (je|jij|we|u) (\w+ )?niet|kan (je|jij|het|dat) (\w+ )?niet|can'?t (you|we)|could(n'?t| not) (you|we)|why not|waarom niet)\b/i;
/** A later message that takes a rule back: "hoeft niet meer", "laat maar", "toch wel", "never mind". */
const TAKES_BACK = /\b(hoeft niet( meer)?|niet meer nodig|laat (dat |het )?maar|vergeet (dat|het)|toch wel|mag (toch )?wel|never mind|no longer needed|scratch that)\b/i;
const contentWords = (text) => new Set(prefKey(text).split(" ").filter((w) => w.length >= 4 && !NEGATION.has(w)));

/**
 * The said lines a later message of the user takes back: it says so ("hoeft niet meer", "toch wel") about the same thing (a
 * shared word), or it asks for the thing itself without a negation ("voeg toch unit tests toe" after "geen unit tests").
 */
export function takenBack(said, text) {
  const sentences = String(text || "").split(/(?<=[.!?])\s+|\n/).map((x) => x.trim()).filter(Boolean).slice(0, 8);
  return said.filter((line) => {
    const words = contentWords(line);
    if (!words.size) return false;
    return sentences.some((s) => {
      const mine = contentWords(s);
      let n = 0;
      for (const w of words) if (mine.has(w)) n++;
      if (TAKES_BACK.test(s)) return n >= 1;
      return !negative(prefKey(s)) && !correctionsIn(s).length && n >= Math.min(2, words.size);
    });
  });
}

export const prefsFile = (env = process.env) => join(configHome(env), "prefs.json");
const NEGATION = new Set(["geen", "niet", "nooit", "never", "no", "not", "dont", "don't", "zonder", "without"]);
const FILLER = new Set(["aub", "alsjeblieft", "alstublieft", "please", "pls", "svp", "graag", "kun", "kan", "je", "jij", "u", "wil", "even", "maar", "nou", "toch", "ook", "dus", "de", "het", "een", "the", "a", "an", "do", "you", "can", "meer", "more", "wel", "always", "altijd", "just", "gewoon", "hier", "here", "voortaan", "from", "now", "on"]);
/** The comparison key of a rule: the same as prefKey in cli/src/lib/prefs.ts (a test holds them equal). */
export function prefKey(text) {
  return String(text)
    .toLowerCase()
    .replace(/n't\b/g, " not")
    .replace(/[^\p{L}\p{N}\s-]+/gu, " ")
    .split(/\s+/)
    .filter((w) => w && !FILLER.has(w))
    .map((w) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w))
    .join(" ");
}
const negative = (key) => key.split(" ").some((w) => NEGATION.has(w));
function sameRule(a, b) {
  if (a === b) return true;
  if (negative(a) !== negative(b)) return false;
  const x = new Set(a.split(" ").filter((w) => w && !NEGATION.has(w)));
  const y = new Set(b.split(" ").filter((w) => w && !NEGATION.has(w)));
  if (!x.size || !y.size) return false;
  let n = 0;
  for (const w of x) if (y.has(w)) n++;
  return n / (x.size + y.size - n) >= 0.75;
}

/** Notes the corrections of one chat in prefs.json (cli/src/lib/prefs.ts notePrefs); a second chat makes a proposal. */
export function notePrefs(lines, sessionID, folder, env = process.env, at = new Date().toISOString()) {
  const file = prefsFile(env);
  const p = read(file) || { schema: 1, nextId: 1, rules: [] };
  if (!Array.isArray(p.rules)) return;
  let changed = false;
  for (const text of lines) {
    const key = prefKey(text);
    if (!key) continue;
    let r = p.rules.find((x) => sameRule(x.key, key));
    if (!r) {
      r = { id: Number(p.nextId) || p.rules.length + 1, text, key, status: "seen", said: [] };
      p.nextId = r.id + 1;
      p.rules.push(r);
      changed = true;
    }
    if (r.said.some((s) => s.session === sessionID)) continue;
    r.said = [...r.said, { at, session: sessionID, folder }].slice(-5);
    r.text = text;
    if (r.status === "seen" && new Set(r.said.map((s) => s.session)).size >= 2) r.status = "proposed";
    changed = true;
  }
  if (changed) write(file, p);
}

/** The said lines again after a summary: word for word, so the summary did not soften them. */
export const saidAgain = (said) =>
  `aihub: what the user said in this chat, word for word (it still holds after the summary):\n${said.map((l) => `- ${l}`).join("\n")}`;

/** How long the claim of an event is kept (onceForEvent): far longer than one event takes to reach every plugin. */
export const ONCE_KEEP_MS = 3600_000;

/**
 * True for the first plugin that claims this event for `what` (a write or a message in the chat); false for every later one.
 * After a chat moved to another folder ("Moved to") the plugins of the old and the new folder (and of a folder before that)
 * all see its events: without this the user's message was noted three times and a follow-up came three times. The claim is
 * one empty file per event (<config home>/sessions/once/<what>-<event id>), made exclusively, so it also holds across
 * processes; claims older than ONCE_KEEP_MS are removed. An event without an id is always acted on.
 */
export function onceForEvent(event, what, env = process.env, nowMs = Date.now()) {
  const id = event && event.id;
  if (!id) return true;
  const dir = join(configHome(env), "sessions", "once");
  const file = join(dir, `${what}-${String(id).replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 100)}`);
  try {
    mkdirSync(dir, { recursive: true });
    closeSync(openSync(file, "wx"));
  } catch (e) {
    return !(e && e.code === "EEXIST");
  }
  try {
    for (const f of readdirSync(dir)) {
      const old = join(dir, f);
      if (nowMs - statSync(old).mtimeMs > ONCE_KEEP_MS) rmSync(old, { force: true });
    }
  } catch {
    // an old claim that cannot be removed stays; it only costs a file
  }
  return true;
}

/** The context size from which a new chat is suggested (settings.json suggestNewChatAtContextTokens, 0 = off). */
export function suggestAt(env) {
  const v = read(join(configHome(env), "settings.json"))?.suggestNewChatAtContextTokens;
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : SUGGEST_AT;
}

const kTokens = (n) => (n >= 1000 ? `${Math.round(n / 1000)}K` : String(n));

/**
 * Whether a line in the chat (a synthetic message without resume) shows at once: true before opencode 2.4 (the 2.0 preview is
 * 0.0.0-*); 2.4 and later queue it in the inbox until the user's next message (and `opencode run` hangs on it).
 */
export function chatLineShows(version) {
  const m = /^v?(\d+)\.(\d+)\.\d+/.exec(String(version || ""));
  if (!m) return true;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  return !(major > 2 || (major === 2 && minor >= 4));
}

/** The line in the chat: the user decides; "nieuw gesprek" makes the agent write the handoff (aihub handoff --new-chat). */
export const suggestion = (contextTokens) =>
  `aihub: this chat is big (${kTokens(contextTokens)} tokens); every turn sends it all again. A new chat saves costs: say "nieuw gesprek" (new chat) and the agent writes the handoff and gives you the line to paste there.`;

const same = (a, b) => typeof a === "string" && typeof b === "string" && a.replace(/[\\/]+$/, "").toLowerCase() === b.replace(/[\\/]+$/, "").toLowerCase();
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function read(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8").replace(/^﻿/, ""));
  } catch {
    return undefined;
  }
}

function write(file, size) {
  try {
    mkdirSync(join(file, ".."), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(size) + "\n", "utf8");
    renameSync(tmp, file);
  } catch {
    // a size that cannot be written only means no suggestion; it never breaks the chat
  }
}

/**
 * The size tracker of one folder: `onEvent` takes opencode 2.0's events; `state.current` is the top-level session that ran last.
 * `env` and `now` are injectable for tests.
 */
export function tracker(directory, env = process.env, now = () => Date.now(), notify = undefined, opts = {}) {
  const chatLine = opts.chatLine !== false;
  // the folder each chat is in now: "Moved to <folder>" (session.moved) moves that chat's size file; another chat in this folder
  // (a new one after the move) stays in this folder
  const dirs = new Map();
  const hereOf = (sessionID) => dirs.get(sessionID) || directory;
  const fileOf = (sessionID) => sizeFile(hereOf(sessionID), env);
  const ours = new Set(); // sessions of this folder
  const children = new Set(); // subagent sessions: their context is not counted, their cost is
  const childCost = new Map();
  const ourChildren = new Set();
  const state = { current: undefined };
  const busy = new Set(); // chats in the middle of a turn
  const spoke = new Map(); // per chat: the agent's last answers (agentsOwnWords)
  let lastCall; // what this tracker wrote last into last-aihub-call.json: { key, at, mtimeMs }
  const fresh = (sessionID) => {
    const old = read(fileOf(sessionID));
    // after a restart of the server the same session goes on with what was counted
    if (old && old.sessionID === sessionID) return { ...old };
    return { schema: 1, directory: resolve(String(hereOf(sessionID))), sessionID, contextTokens: 0, costUsd: 0, compactions: 0, turns: 0, updatedAt: "" };
  };
  const save = () => {
    state.current.updatedAt = new Date(now()).toISOString();
    write(fileOf(state.current.sessionID), state.current);
  };
  const onEvent = (event) => {
    const type = event && event.type;
    const data = (event && event.data) || {};
    const id = data.sessionID;
    if (!id) return;
    // a subagent session, wherever its event says it runs: never counted
    if (type === "session.created" && data.parentID) {
      children.add(id);
      // a subagent of this folder's chat (or of one of its subagents)
      if (ours.has(data.parentID) || ourChildren.has(data.parentID)) ourChildren.add(id);
    }
    if (children.has(id)) {
      // a subagent's cost counts with its chat (its context does not: it has its own)
      if (type === "session.usage.updated" && ourChildren.has(id) && num(data.cost) > 0 && state.current) {
        childCost.set(id, num(data.cost));
        state.current.subagentCostUsd = [...childCost.values()].reduce((x, y) => x + y, 0);
      }
      return;
    }
    const where = event.location && event.location.directory;
    const to = type === "session.moved" && data.location && data.location.directory;
    if (to && ours.has(id)) {
      const here = hereOf(id);
      if (same(to, here)) return;
      // the chat's budget (its first reading, warnings) goes along; another chat's budget in the old folder stays
      const budget = read(budgetFile(here, env));
      if (budget && budget.sessionID === id) {
        write(budgetFile(to, env), budget);
        try {
          unlinkSync(budgetFile(here, env));
        } catch {
          // gone already
        }
      }
      dirs.set(id, to);
      if (state.current && state.current.sessionID === id) {
        state.current.directory = resolve(String(to));
        save();
      }
      return;
    }
    if (where !== undefined) {
      if (!same(where, directory) && !same(where, dirs.get(id))) return;
      ours.add(id);
    } else if (!ours.has(id)) return;
    if (type === "session.inbox.enqueued" && data.item && data.item.type === "user") {
      // one note per message, also when the plugins of several folders see it (a chat that moved)
      if (!onceForEvent(event, "ask", env, now())) return;
      const text = String((data.item.payload && data.item.payload.text) || "").trim();
      if (text && !notTheUser(text) && !STATUS_QUESTION.test(text)) {
        const old = (read(asksFile(id, env)) || {}).asks;
        const asks = Array.isArray(old) ? old : [];
        const before = asks.length ? Number(asks[asks.length - 1].turn) || 0 : 0;
        // a message while the agent works belongs to the turn of the message that started the work
        const turn = busy.has(id) && before ? before : before + 1;
        write(asksFile(id, env), { sessionID: id, asks: [...asks, { at: new Date(now()).toISOString(), turn, text: text.slice(0, ASK_MAX) }].slice(-ASKS_KEEP) });
      }
      // "zonder aihub" / "met aihub": the mode of this chat, for the plugins and the CLI
      const mode = notTheUser(text) ? undefined : aihubSwitch(text);
      if (mode && mode.aihub === "off") write(modeFile(id, env), { sessionID: id, aihub: "off", words: mode.words, at: new Date(now()).toISOString() });
      else if (mode) {
        try {
          unlinkSync(modeFile(id, env));
        } catch {
          // it was on already
        }
      }
      // a sentence of the agent that the user pasted back is context, not a rule of the user
      const found = notTheUser(text) ? [] : correctionsIn(text).filter((l) => !agentsOwnWords(l, spoke.get(id) || []));
      const f = saidFile(id, env);
      const before = text && !notTheUser(text) ? (read(f) || {}).said : undefined;
      // a later message that takes a rule back removes it: it does not come back after a summary
      const gone = Array.isArray(before) ? takenBack(before, text) : [];
      if (found.length || gone.length) {
        const said = (Array.isArray(before) ? before : []).filter((l) => !gone.includes(l));
        const fresh = found.filter((l) => !said.includes(l));
        for (const l of fresh) said.push(l);
        write(f, { sessionID: id, said: said.slice(-SAID_MAX) });
        if (fresh.length) notePrefs(fresh, id, resolve(String(hereOf(id))), env, new Date(now()).toISOString());
      }
      return;
    }
    if (type === "session.text.ended") {
      // what the agent said, kept in memory only: a sentence of it in the user's next message is a paste, not a rule
      const t = plain(data.text).slice(-AGENT_TEXT_MAX);
      if (t) spoke.set(id, [...(spoke.get(id) || []), t].slice(-AGENT_TEXTS_KEEP));
      return;
    }
    if (type === "session.tool.called" && /\baihub\b/.test(String((data.input && (data.input.command || data.input.cmd)) || ""))) {
      // the chat that starts an aihub command: the CLI reads its size, wherever the command runs
      const file = lastCallFile(env);
      const directory = resolve(String(hereOf(id)));
      const key = `${id}|${directory}`;
      const t = now();
      // skipped only while the file still holds this tracker's own note: its content, not its time (on Windows two writes in
      // the same moment can leave the same modification time)
      const cur = lastCall && lastCall.key === key && t - lastCall.at < LAST_CALL_REWRITE_MS ? read(file) : undefined;
      if (cur && cur.sessionID === id && cur.directory === directory && cur.at === lastCall.iso) return;
      const iso = new Date(t).toISOString();
      write(file, { sessionID: id, directory, at: iso });
      lastCall = { key, at: t, iso };
      return;
    }
    if (type === "session.execution.succeeded" || type === "session.execution.failed") busy.delete(id);
    if (type === "session.execution.started") {
      busy.add(id);
      if (!state.current || state.current.sessionID !== id) {
        state.current = fresh(id);
        childCost.clear();
        save(); // a new chat starts at zero, before its first aihub call reads the size
      }
      return;
    }
    if (!state.current || state.current.sessionID !== id) state.current = fresh(id);
    const s = state.current;
    if (type === "session.step.ended" && data.tokens) {
      const t = data.tokens;
      const context = num(t.input) + num(t.cache && t.cache.read) + num(t.cache && t.cache.write);
      if (context > 0) s.contextTokens = context;
      // a long turn (a goal run is one turn of many steps): also written when the context grew by another 10K tokens
      if (Math.floor(s.contextTokens / STEP_WRITE) !== Math.floor(num(s.written) / STEP_WRITE)) {
        s.written = s.contextTokens;
        save();
      }
    } else if (type === "session.usage.updated") {
      if (num(data.cost) > 0) s.costUsd = num(data.cost);
    } else if (type === "session.compaction.ended") {
      s.compactions = num(s.compactions) + 1;
      save();
      const said = (read(saidFile(id, env)) || {}).said;
      // in the middle of a turn only: such a line is delivered into the running turn; at rest it would wait in the inbox (opencode 2.4)
      const todo = busy.has(id) ? readTodo(id, env) : undefined;
      // aihub is off for this chat: only that, so the summary does not bring the process back
      const off = aihubOff(id, env);
      const lines = off ? [offAgain(off)] : [...(Array.isArray(said) && said.length ? [saidAgain(said)] : []), ...(todo && todo.lines.length ? [todoAgain(todo)] : [])];
      if (notify && lines.length && onceForEvent(event, "said", env, now())) notify(id, lines.join("\n"), off ? "aihub: off for this chat" : "aihub: the user's own words");
    } else if (type === "session.execution.succeeded") {
      s.turns = num(s.turns) + 1;
      const at = suggestAt(env);
      if (at > 0 && s.contextTokens < at) delete s.suggestedAt; // summarised: a new suggestion once it is big again
      if (at > 0 && s.contextTokens < at) delete s.newChat;
      if (at > 0 && s.contextTokens >= at && (s.suggestedAt === undefined || s.contextTokens >= num(s.suggestedAt) + SUGGEST_AGAIN_AFTER) && !aihubOff(id, env)) {
        s.suggestedAt = s.contextTokens;
        s.newChat = { contextTokens: s.contextTokens, at: new Date(now()).toISOString(), line: suggestion(s.contextTokens) };
        if (notify && chatLine && onceForEvent(event, "newchat", env, now())) notify(id, suggestion(s.contextTokens));
      }
      save();
    }
  };
  return {
    onEvent,
    state,
    get file() {
      return fileOf(state.current ? state.current.sessionID : "");
    },
  };
}

export default {
  id: "aihub-session-size",
  setup: async (ctx) => {
    const directory = ctx && ctx.location && ctx.location.directory;
    if (!directory) return;
    // a synthetic message without resume: the user sees it, no model call starts
    const notify = (sessionID, text, description = "aihub: a new chat saves costs") =>
      void Promise.resolve(ctx.session && ctx.session.synthetic && ctx.session.synthetic({ sessionID, text, description, resume: false })).catch(() => {});
    const t = tracker(directory, process.env, () => Date.now(), notify, { chatLine: chatLineShows(ctx && ctx.app && ctx.app.version) });
    const events = ctx.event.subscribe();
    void (async () => {
      try {
        for await (const event of events) t.onEvent(event);
      } catch {
        // the event stream ended (the server stops): nothing to clean up
      }
    })();
  },
};
