import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { configHome, readUserSettings } from "./configHome.js";

/**
 * The user's own standing rules, learned from what they say in their chats ("geen unit tests toevoegen"). Local only, in
 * `<config home>/prefs.json`, never in a repository. The opencode plugin (plugins/opencode2/aihub-session-size.js) notes each
 * correction there; said in a second chat, it becomes a proposal; `aihub prefs accept` makes it a personal rule. Personal
 * rules go with `aihub guidelines show` and into the global instruction file of each agent on this PC (opencode, Codex,
 * Claude Code), so every agent and skill gets them before it writes. To the team only through `aihub prefs share`.
 * No model call: a rule is recognised by its words (prefKey), the same in the plugin.
 */
export interface Sighting {
  at: string;
  session: string;
  folder?: string;
}
export interface Pref {
  id: number;
  /** The user's latest words for it. */
  text: string;
  key: string;
  status: "seen" | "proposed" | "accepted" | "rejected";
  said: Sighting[];
  /** The proposal was shown once (one line after an aihub command). */
  told?: boolean;
  acceptedAt?: string;
  /** A newer rule of the user says the opposite: that one counts; this one is proposed for removal. */
  contradictedBy?: number;
  sharedPr?: string;
}
export interface Prefs {
  schema: 1;
  nextId: number;
  rules: Pref[];
}

export const prefsFile = (env: NodeJS.ProcessEnv): string => join(configHome(env), "prefs.json");
/** The list stays small: rules said once and not again within this many days are forgotten. */
const FORGET_SEEN_DAYS = 60;
const MAX_RULES = 60;

const NEGATION = new Set(["geen", "niet", "nooit", "never", "no", "not", "dont", "don't", "zonder", "without"]);
const FILLER = new Set(["aub", "alsjeblieft", "alstublieft", "please", "pls", "svp", "graag", "kun", "kan", "je", "jij", "u", "wil", "even", "maar", "nou", "toch", "ook", "dus", "de", "het", "een", "the", "a", "an", "do", "you", "can", "meer", "more", "wel", "always", "altijd", "just", "gewoon", "hier", "here", "voortaan", "from", "now", "on"]);

/** The words that carry a rule: lower case, no punctuation or filler, a plural "s" dropped. Negation words stay (they are the rule). */
export function prefWords(text: string): string[] {
  return String(text)
    .toLowerCase()
    .replace(/n't\b/g, " not")
    .replace(/[^\p{L}\p{N}\s-]+/gu, " ")
    .split(/\s+/)
    .filter((w) => w && !FILLER.has(w))
    .map((w) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w));
}
/** The comparison key of a rule (plugins/opencode2/aihub-session-size.js computes the same). */
export const prefKey = (text: string): string => prefWords(text).join(" ");
const negative = (key: string): boolean => key.split(" ").some((w) => NEGATION.has(w));
const content = (key: string): Set<string> => new Set(key.split(" ").filter((w) => w && !NEGATION.has(w)));
function overlap(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let n = 0;
  for (const w of a) if (b.has(w)) n++;
  return n / (a.size + b.size - n);
}
/** The same rule in other words ("geen unit tests" / "geen unit test toevoegen aub"). */
export const sameRule = (a: string, b: string): boolean => a === b || (negative(a) === negative(b) && overlap(content(a), content(b)) >= 0.75);
/** The opposite rule ("geen unit tests toevoegen" / "wel unit tests toevoegen"). */
export const opposite = (a: string, b: string): boolean => negative(a) !== negative(b) && overlap(content(a), content(b)) >= 0.75;

export function readPrefs(env: NodeJS.ProcessEnv): Prefs {
  try {
    const p = JSON.parse(readFileSync(prefsFile(env), "utf8").replace(/^﻿/, "")) as Prefs;
    if (p && Array.isArray(p.rules)) return { schema: 1, nextId: Number(p.nextId) || Math.max(0, ...p.rules.map((r) => r.id)) + 1, rules: p.rules };
  } catch {
    /* none yet */
  }
  return { schema: 1, nextId: 1, rules: [] };
}

export function writePrefs(env: NodeJS.ProcessEnv, p: Prefs): void {
  const file = prefsFile(env);
  mkdirSync(configHome(env), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(p, null, 1) + "\n", "utf8");
  renameSync(tmp, file);
}

const sessions = (r: Pref): number => new Set(r.said.map((s) => s.session)).size;
/** After how many chats a correction becomes a personal rule by itself (settings.json; 0 = never, the default: the user accepts). */
export const autoAcceptAfter = (env: NodeJS.ProcessEnv): number => {
  const v = readUserSettings(env).personalRuleAutomaticallyAfterChats;
  return typeof v === "number" && v >= 2 ? Math.floor(v) : 0;
};

/** Notes what the user said in one chat; the same words in a second chat make it a proposal. Returns whether anything changed. */
export function notePrefs(p: Prefs, lines: string[], session: string, at: string, folder?: string): boolean {
  let changed = false;
  for (const text of lines) {
    const key = prefKey(text);
    if (!key) continue;
    let r = p.rules.find((x) => sameRule(x.key, key));
    if (!r) {
      p.rules.push((r = { id: p.nextId++, text, key, status: "seen", said: [] }));
      changed = true;
    }
    if (r.said.some((s) => s.session === session)) continue;
    r.said = [...r.said, { at, session, ...(folder ? { folder } : {}) }].slice(-5);
    r.text = text;
    if (r.status === "seen" && sessions(r) >= 2) r.status = "proposed";
    changed = true;
  }
  const old = Date.parse(at) - FORGET_SEEN_DAYS * 86_400_000;
  const before = p.rules.length;
  p.rules = p.rules.filter((r) => r.status !== "seen" || Date.parse(r.said[r.said.length - 1]?.at ?? at) >= old);
  while (p.rules.length > MAX_RULES) {
    const i = p.rules.findIndex((r) => r.status === "seen" || r.status === "rejected");
    if (i < 0) break;
    p.rules.splice(i, 1);
  }
  return changed || p.rules.length !== before;
}

/** The rules that count now: accepted and not overruled by a newer opposite rule. */
export const activeRules = (p: Prefs): Pref[] => p.rules.filter((r) => r.status === "accepted" && !r.contradictedBy);

/** Accepts a rule; an older accepted rule that says the opposite is marked (the newer one wins). Returns that older rule. */
export function acceptRule(p: Prefs, r: Pref, at: string): Pref | undefined {
  r.status = "accepted";
  r.acceptedAt = at;
  delete r.contradictedBy;
  const older = p.rules.find((x) => x !== r && x.status === "accepted" && !x.contradictedBy && opposite(x.key, r.key));
  if (older) older.contradictedBy = r.id;
  return older;
}

/** The accepted rules that oppose each other, newest wins: [older, newer]. */
export const contradictions = (p: Prefs): [Pref, Pref][] =>
  p.rules.filter((r) => r.contradictedBy).flatMap((r) => {
    const n = p.rules.find((x) => x.id === r.contradictedBy);
    return n ? [[r, n] as [Pref, Pref]] : [];
  });

// ---- every agent on this PC: one marked block in its global instruction file ----

const START = "<!-- aihub personal rules: written by `aihub prefs`; change them with aihub prefs edit/remove -->";
const END = "<!-- end aihub personal rules -->";

/** The global instruction files of the agents on this PC whose folder exists: opencode, Codex, Claude Code. */
export function agentRuleFiles(env: NodeJS.ProcessEnv): string[] {
  const home = env.HOME || env.USERPROFILE;
  const out: string[] = [];
  const opencode = env.XDG_CONFIG_HOME ? join(env.XDG_CONFIG_HOME, "opencode") : home ? join(home, ".config", "opencode") : undefined;
  if (opencode && existsSync(opencode)) out.push(join(opencode, "AGENTS.md"));
  const codex = env.CODEX_HOME || (home ? join(home, ".codex") : undefined);
  if (codex && existsSync(codex)) out.push(join(codex, "AGENTS.md"));
  if (home && existsSync(join(home, ".claude"))) out.push(join(home, ".claude", "CLAUDE.md"));
  return out;
}

export function withBlock(current: string, rules: string[]): string {
  const text = current.replace(/\r\n/g, "\n");
  const i = text.indexOf(START);
  const j = i >= 0 ? text.indexOf(END, i) : -1;
  const rest = i >= 0 && j >= 0 ? (text.slice(0, i) + text.slice(j + END.length)).replace(/\n{3,}/g, "\n\n").trim() : text.trim();
  if (!rules.length) return rest ? rest + "\n" : "";
  const block = [START, "## The user's own rules (every repository)", "", ...rules.map((r) => `- ${r}`), END].join("\n");
  return (rest ? `${rest}\n\n` : "") + block + "\n";
}

/** Writes the active rules into every agent's global instruction file; only files whose text changes are written. */
export function syncAgentFiles(env: NodeJS.ProcessEnv, p: Prefs): string[] {
  const rules = activeRules(p).map((r) => r.text);
  const written: string[] = [];
  for (const f of agentRuleFiles(env)) {
    let cur = "";
    try {
      cur = readFileSync(f, "utf8");
    } catch {
      /* a new file */
    }
    const next = withBlock(cur, rules);
    if (next === cur.replace(/\r\n/g, "\n") || (!cur && !next)) continue;
    try {
      if (!next) unlinkSync(f);
      else writeFileSync(f, next, "utf8");
      written.push(f);
    } catch {
      /* a file we may not write: guidelines show still carries the rules */
    }
  }
  return written;
}

/**
 * One line after an aihub command for each new proposal, said once ("You said this in 2 chats: ..."); with
 * personalRuleAutomaticallyAfterChats it becomes a rule by itself. Reads one small file; writes only when it tells something.
 */
export function prefsNotice(env: NodeJS.ProcessEnv, now: number): string[] {
  if (!existsSync(prefsFile(env))) return [];
  const p = readPrefs(env);
  const fresh = p.rules.filter((r) => r.status === "proposed" && !r.told);
  if (!fresh.length) return [];
  const auto = autoAcceptAfter(env);
  const at = new Date(now).toISOString();
  const lines: string[] = [];
  for (const r of fresh) {
    r.told = true;
    if (auto && sessions(r) >= auto) {
      const older = acceptRule(p, r, at);
      lines.push(`aihub: you said this in ${sessions(r)} chats, so it is now one of your own rules (${r.id}): "${r.text}". Undo: aihub prefs remove ${r.id}`);
      if (older) lines.push(`aihub: it says the opposite of your older rule ${older.id} ("${older.text}"); the newer one counts. Remove the old one: aihub prefs remove ${older.id}`);
      continue;
    }
    const clash = activeRules(p).find((x) => opposite(x.key, r.key));
    lines.push(`aihub: you said this in ${sessions(r)} chats: "${r.text}". Make it a standing rule? aihub prefs accept ${r.id} (or aihub prefs reject ${r.id})${clash ? `; it replaces your rule ${clash.id} ("${clash.text}")` : ""}`);
  }
  writePrefs(env, p);
  if (lines.some((l) => l.includes("now one of your own rules"))) syncAgentFiles(env, p);
  return lines;
}
