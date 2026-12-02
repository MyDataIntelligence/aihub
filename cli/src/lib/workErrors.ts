import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { configHome } from "./configHome.js";
import type { Ctx } from "./context.js";
import { GENERIC_ERROR, matchFixes, normalizeError } from "./errorSignature.js";
import { redact } from "./fabric-redact.js";
import { renameInPlace, withFileLock } from "./fileLock.js";
import { hasTeamSources } from "./teamSource.js";

/**
 * The work error log: the errors of the user's WORK (a failed pipeline, Fabric job or notebook, Robot, pytest or dbt test),
 * never an error of aihub itself. Everything is on this PC, in the user's aihub config folder, never in a work repository:
 *
 *   errors/<yyyy-mm>.jsonl   one line per error seen (the raw log; a month per file, summarised to counts after 90 days)
 *   errors/index.json        one entry per fingerprint: sample line, first, last, count and, once known, cause and fix
 *   errors/team-index.json   the team's approved errors (a copy of the team repository's index, `aihub errors sync`)
 *   errors/summary.json      the counts of the months that were summarised
 *
 * A lookup reads the two small index files: no process, no network. A write happens only when a command shows a failure.
 * Only what the user approves (`aihub errors approve`) leaves this PC, as a pull request to the team repository.
 */

export type ErrorSource = "pipeline" | "fabric-job" | "notebook" | "robot" | "pytest" | "dbt" | "test";
export const ERROR_SOURCES: readonly ErrorSource[] = ["pipeline", "fabric-job", "notebook", "robot", "pytest", "dbt", "test"];

/** One error a command just showed. */
export interface SeenError {
  source: ErrorSource;
  message: string;
  repo?: string;
  branch?: string;
  /** what failed, so the same failure read twice counts once: `run 123`, `job <id>`, a test name */
  ref?: string;
}

export type EntryStatus = "new" | "draft" | "approved";

export interface ErrorEntry {
  /** the fingerprint: the same error gets the same id on every PC */
  id: string;
  source: ErrorSource;
  /** the error line as first seen, secrets removed, at most 300 characters */
  message: string;
  first: string;
  last: string;
  count: number;
  lastRef?: string;
  repo?: string;
  branch?: string;
  story?: number;
  /** new: only seen; draft: cause and fix written down on this PC; approved: proposed to the team repository */
  status: EntryStatus;
  title?: string;
  when?: string;
  cause?: string;
  fix?: string;
  links?: string[];
  area?: string;
  /** the pull request that proposed it to the team repository */
  pr?: string;
}

/** An approved error as the team repository keeps it (`<folder>/index.json`). */
export interface TeamEntry {
  id: string;
  source: ErrorSource;
  area: string;
  slug: string;
  title: string;
  error: string;
  when?: string;
  cause: string;
  fix: string;
  first: string;
  last: string;
  count: number;
  links?: string[];
  approved: string;
}

export interface LocalIndex {
  version: 1;
  entries: Record<string, ErrorEntry>;
  /** the month (yyyy-mm) old raw files were last summarised in */
  compactedIn?: string;
}

export interface TeamIndex {
  version: 1;
  entries: TeamEntry[];
  syncedAt?: string;
  /** a failed sync is remembered too, so a failure path never retries it on every error */
  triedAt?: string;
}

export const RAW_KEEP_DAYS = 90;
/** an error nobody wrote a fix for and that was not seen for this long leaves the index */
export const UNSOLVED_KEEP_DAYS = 365;
const MESSAGE_CHARS = 300;

export const errorsDir = (env: NodeJS.ProcessEnv): string => join(configHome(env), "errors");
const indexFile = (env: NodeJS.ProcessEnv) => join(errorsDir(env), "index.json");
export const teamIndexFile = (env: NodeJS.ProcessEnv) => join(errorsDir(env), "team-index.json");
const summaryFile = (env: NodeJS.ProcessEnv) => join(errorsDir(env), "summary.json");
const rawFile = (env: NodeJS.ProcessEnv, month: string) => join(errorsDir(env), `${month}.jsonl`);

const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim();
const day = (iso: string): string => iso.slice(0, 10);

/** The error line as it is kept: one line, secrets out, cut. */
export const cleanMessage = (message: string): string => {
  const t = oneLine(redact(message));
  return t.length > MESSAGE_CHARS ? `${t.slice(0, MESSAGE_CHARS - 3)}...` : t;
};

/** The id of an error: the line without times, ids, GUIDs, paths and numbers, hashed. "" for a line that says nothing. */
export function fingerprint(message: string): string {
  const sig = normalizeError(cleanMessage(message));
  if (sig.split(" ").filter((w) => w.length > 1).length < 2) return "";
  return createHash("sha1").update(sig).digest("hex").slice(0, 10);
}

/** Not a work error: empty, a generic "exited with code 1", or a message of aihub itself. */
export const isWorkError = (message: string): boolean => {
  const t = oneLine(message);
  return !!t && !GENERIC_ERROR.test(t) && !/^aihub\b/i.test(t) && !/\baihub: /.test(t);
};

/** `feature/123-orders` -> 123 */
export const storyOfBranch = (branch: string | undefined): number | undefined => {
  const m = /(?:^|\/)(\d{1,9})(?:[-_/]|$)/.exec(branch ?? "");
  return m ? Number(m[1]) : undefined;
};

export const defaultArea = (source: ErrorSource): string => (source === "pipeline" ? "pipeline" : source === "fabric-job" || source === "notebook" ? "fabric" : source === "dbt" ? "dbt" : "tests");

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(file, "utf8").replace(/^﻿/, "")) as T;
  } catch {
    return fallback;
  }
}

function writeJson(file: string, data: unknown): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 1), "utf8");
  renameInPlace(tmp, file);
}

export function readIndex(env: NodeJS.ProcessEnv): LocalIndex {
  const i = readJson<LocalIndex>(indexFile(env), { version: 1, entries: {} });
  return i && typeof i.entries === "object" && i.entries ? i : { version: 1, entries: {} };
}

export function readTeamIndex(env: NodeJS.ProcessEnv): TeamIndex {
  const i = readJson<TeamIndex>(teamIndexFile(env), { version: 1, entries: [] });
  return i && Array.isArray(i.entries) ? i : { version: 1, entries: [] };
}

export function writeTeamIndex(env: NodeJS.ProcessEnv, index: TeamIndex): void {
  mkdirSync(errorsDir(env), { recursive: true });
  writeJson(teamIndexFile(env), index);
}

/** Changes the local index under its lock (two agents may fail at the same moment). */
export function updateIndex<T>(env: NodeJS.ProcessEnv, change: (index: LocalIndex) => T): T {
  const dir = errorsDir(env);
  mkdirSync(dir, { recursive: true });
  return withFileLock(join(dir, "index.lock"), "the work error log", () => {
    const index = readIndex(env);
    const out = change(index);
    writeJson(indexFile(env), index);
    return out;
  });
}

/** Off with AIHUB_ERROR_LOG=off. A test without its own config folder never writes into the developer's real log. */
export const loggingOn = (env: NodeJS.ProcessEnv): boolean => env.AIHUB_ERROR_LOG !== "off" && !(process.env.VITEST && !env.AIHUB_CONFIG_HOME && !env.XDG_CONFIG_HOME);

/** What is known about an error that was just seen. */
export interface Noted {
  id: string;
  message: string;
  /** known: cause and fix are written down; seen: it came by before, without a fix; new: the first time */
  state: "known" | "seen" | "new";
  count: number;
  first: string;
  cause?: string;
  fix?: string;
  link?: string;
  /** where the fix comes from: the team's approved errors, or this PC (a draft is not approved yet) */
  from?: "team" | "approved" | "draft";
}

const knownFrom = (e: ErrorEntry | undefined, t: TeamEntry | undefined): Pick<Noted, "cause" | "fix" | "link" | "from"> | undefined => {
  if (t) return { cause: t.cause, fix: t.fix, link: t.links?.[0], from: "team" };
  if (e?.cause && e.fix) return { cause: e.cause, fix: e.fix, link: e.links?.[0] ?? e.pr, from: e.status === "approved" ? "approved" : "draft" };
  return undefined;
};

/** The entry with a fix whose error line is nearly the same (80% of its words): another table name, the same error. */
function nearFix(index: LocalIndex, team: TeamIndex, message: string): Pick<Noted, "cause" | "fix" | "link" | "from"> | undefined {
  const fixes = [
    ...team.entries.map((t) => ({ error: t.error, fix: t.id, team: true })),
    ...Object.values(index.entries).filter((e) => e.cause && e.fix).map((e) => ({ error: e.message, fix: e.id, team: false })),
  ];
  const hit = matchFixes(fixes, message)[0]?.fix as { fix: string; team?: boolean } | undefined;
  if (!hit) return undefined;
  return hit.team ? knownFrom(undefined, team.entries.find((t) => t.id === hit.fix)) : knownFrom(index.entries[hit.fix], undefined);
}

/**
 * Writes the errors a command just showed into the log and says what is known about each. Never throws: the log is a help,
 * a full disk or a broken file must not break the command that reads a failing run.
 */
export function recordErrors(env: NodeJS.ProcessEnv, items: SeenError[], nowMs: number): Noted[] {
  if (!loggingOn(env)) return [];
  const seen = items.filter((i) => isWorkError(i.message) && fingerprint(i.message));
  if (!seen.length) return [];
  try {
    const at = new Date(nowMs).toISOString().replace(/\.\d+Z$/, "Z");
    const month = at.slice(0, 7);
    const team = readTeamIndex(env);
    return updateIndex(env, (index) => {
      const out: Noted[] = [];
      const raw: string[] = [];
      for (const item of seen) {
        const id = fingerprint(item.message);
        if (out.some((n) => n.id === id)) continue;
        const message = cleanMessage(item.message);
        let e = index.entries[id];
        const again = !!e && !!item.ref && e.lastRef === item.ref; // the same failed run read a second time
        const before = e?.count ?? 0;
        if (!e) e = index.entries[id] = { id, source: item.source, message, first: at, last: at, count: 0, status: "new" };
        if (!again) {
          e.count++;
          e.last = at;
          e.lastRef = item.ref;
          if (item.repo) e.repo = item.repo;
          if (item.branch) e.branch = item.branch;
          const story = storyOfBranch(item.branch);
          if (story) e.story = story;
          raw.push(JSON.stringify({ at, source: item.source, id, message, repo: item.repo, branch: item.branch, story, ref: item.ref }));
        }
        const known = knownFrom(e, team.entries.find((t) => t.id === id)) ?? nearFix(index, team, message);
        out.push({ id, message, state: known ? "known" : before > 0 && !again ? "seen" : "new", count: e.count, first: e.first, ...known });
      }
      if (raw.length) appendFileSync(rawFile(env, month), `${raw.join("\n")}\n`, "utf8");
      if (index.compactedIn !== month) {
        compact(env, index, nowMs);
        index.compactedIn = month;
      }
      return out;
    });
  } catch {
    return [];
  }
}

/** One line per error that came by before: the known cause and fix, or that it was seen without a fix. At most `max` lines. */
export function knownLines(noted: Noted[], max = 2): string[] {
  const out: string[] = [];
  for (const n of noted) {
    if (n.state === "known") {
      const tag = n.from === "draft" ? ", your draft" : "";
      const cause = oneLine(n.cause ?? "");
      out.push(`known error [${n.id}${tag}]: ${cause}${/[.!?]$/.test(cause) ? "" : "."} Fix: ${oneLine(n.fix ?? "")}${n.link ? ` (see ${n.link})` : ""}`);
    } else if (n.state === "seen") out.push(`seen before [${n.id}]: ${n.count}x since ${day(n.first)}, no fix written down yet (after the fix: aihub errors learn ${n.id} --cause "..." --fix "...")`);
    if (out.length >= max) break;
  }
  return out;
}

/** What a command calls where it shows a failure: log it, get the lines to print under it. No process, no network. */
export function noteWorkErrorsNow(ctx: { env: NodeJS.ProcessEnv; now?: () => number }, items: SeenError[]): string[] {
  return knownLines(recordErrors(ctx.env, items, (ctx.now ?? Date.now)()));
}

/**
 * The same for a command that already talks to Azure DevOps or Fabric: when a team repository is set on this PC and its
 * copy of the approved errors is older than a day, that copy is fetched first (one read, at most once a day).
 */
export async function noteWorkErrors(ctx: Ctx, items: SeenError[]): Promise<string[]> {
  if (!loggingOn(ctx.env) || !items.some((i) => isWorkError(i.message))) return [];
  try {
    if (hasTeamSources(ctx.env)) {
      const t = await import("./workErrorsTeam.js");
      if (t.teamSyncDue(ctx)) await t.autoSync(ctx);
    }
  } catch {
    /* the copy is a help */
  }
  return noteWorkErrorsNow(ctx, items);
}

// ---- growth ----------------------------------------------------------------------------------------------------------

interface MonthSummary {
  total: number;
  bySource: Record<string, number>;
  byError: Record<string, number>;
}

export const readSummary = (env: NodeJS.ProcessEnv): Record<string, MonthSummary> => readJson<{ months?: Record<string, MonthSummary> }>(summaryFile(env), {}).months ?? {};

/**
 * Keeps the log small: a raw month file whose last day is more than 90 days ago becomes counts in summary.json and is
 * removed; an error without a fix that was not seen for a year leaves the index. Runs once per month, on a write.
 */
export function compact(env: NodeJS.ProcessEnv, index: LocalIndex, nowMs: number): { summarised: string[]; dropped: number } {
  const dir = errorsDir(env);
  const summarised: string[] = [];
  const months = readSummary(env);
  for (const f of existsSync(dir) ? readdirSync(dir) : []) {
    const m = /^(\d{4})-(\d{2})\.jsonl$/.exec(f);
    if (!m) continue;
    const monthEnd = Date.UTC(Number(m[1]), Number(m[2]), 1); // the first day of the next month
    if (nowMs - monthEnd < RAW_KEEP_DAYS * 86_400_000) continue;
    const sum: MonthSummary = months[`${m[1]}-${m[2]}`] ?? { total: 0, bySource: {}, byError: {} };
    for (const line of readFileSync(join(dir, f), "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line) as { source?: string; id?: string };
        sum.total++;
        if (r.source) sum.bySource[r.source] = (sum.bySource[r.source] ?? 0) + 1;
        if (r.id) sum.byError[r.id] = (sum.byError[r.id] ?? 0) + 1;
      } catch {
        /* a half-written line */
      }
    }
    months[`${m[1]}-${m[2]}`] = sum;
    summarised.push(f);
  }
  if (summarised.length) {
    writeJson(summaryFile(env), { version: 1, months });
    for (const f of summarised) rmSync(join(dir, f), { force: true });
  }
  let dropped = 0;
  for (const e of Object.values(index.entries)) {
    if (e.status === "new" && nowMs - Date.parse(e.last) > UNSOLVED_KEEP_DAYS * 86_400_000) {
      delete index.entries[e.id];
      dropped++;
    }
  }
  return { summarised, dropped };
}

// ---- reading and learning --------------------------------------------------------------------------------------------

export interface ErrorRow {
  id: string;
  source: ErrorSource;
  status: EntryStatus | "team";
  count: number;
  first: string;
  last: string;
  message: string;
  title?: string;
  when?: string;
  cause?: string;
  fix?: string;
  links?: string[];
  area?: string;
  repo?: string;
  branch?: string;
  story?: number;
  pr?: string;
}

/** Everything known on this PC: the local entries, and the team's approved errors that were never seen here. Most seen first. */
export function allRows(env: NodeJS.ProcessEnv): ErrorRow[] {
  const local = readIndex(env).entries;
  const rows: ErrorRow[] = Object.values(local).map((e) => ({ ...e }));
  for (const t of readTeamIndex(env).entries) {
    const mine = rows.find((r) => r.id === t.id);
    // the team's text wins over a local draft of the same error: it is the approved one
    if (mine) Object.assign(mine, { status: "team" as const, title: t.title, when: t.when, cause: t.cause, fix: t.fix, links: t.links, area: t.area });
    else rows.push({ id: t.id, source: t.source, status: "team", count: t.count, first: t.first, last: t.last, message: t.error, title: t.title, when: t.when, cause: t.cause, fix: t.fix, links: t.links, area: t.area });
  }
  return rows.sort((a, b) => b.count - a.count || b.last.localeCompare(a.last));
}

/** Rows whose error line, title, cause or fix holds every word of the query, or whose error line is nearly the query. */
export function searchRows(rows: ErrorRow[], query: string): ErrorRow[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const near = new Set(matchFixes(rows.map((r) => ({ error: r.message, fix: r.id })), query).map((m) => m.fix.fix));
  return rows.filter((r) => r.id === query.trim() || near.has(r.id) || words.every((w) => `${r.message} ${r.title ?? ""} ${r.cause ?? ""} ${r.fix ?? ""}`.toLowerCase().includes(w)));
}

export interface Lesson {
  id?: string;
  /** without an id: the error line itself (an error that was never logged) */
  error?: string;
  source?: ErrorSource;
  cause: string;
  fix: string;
  when?: string;
  title?: string;
  area?: string;
  links?: string[];
}

/**
 * Writes cause and fix of an error down as a local draft. Without an id it is the error that was logged last. Nothing
 * leaves this PC: only `aihub errors approve` proposes a draft to the team.
 */
export function learn(env: NodeJS.ProcessEnv, l: Lesson, nowMs: number): ErrorEntry {
  const at = new Date(nowMs).toISOString().replace(/\.\d+Z$/, "Z");
  return updateIndex(env, (index) => {
    let e: ErrorEntry | undefined;
    if (l.error) {
      const id = fingerprint(l.error);
      if (!id || !isWorkError(l.error)) throw new Error(`'${oneLine(l.error).slice(0, 80)}' is not an error line of your work (too short, generic, or an aihub message); pass the line the log prints`);
      e = index.entries[id] ?? (index.entries[id] = { id, source: l.source ?? "pipeline", message: cleanMessage(l.error), first: at, last: at, count: 1, status: "new" });
    } else if (l.id) {
      e = index.entries[l.id] ?? Object.values(index.entries).find((x) => x.id.startsWith(l.id!));
      if (!e) throw new Error(`no logged error with id '${l.id}' (aihub errors list shows them)`);
    } else {
      e = Object.values(index.entries).sort((a, b) => b.last.localeCompare(a.last))[0];
      if (!e) throw new Error('no error is logged yet; pass the line itself: aihub errors learn --error "<error line>" --cause "..." --fix "..."');
    }
    e.cause = oneLine(l.cause);
    e.fix = l.fix.trim();
    if (l.when) e.when = oneLine(l.when);
    if (l.title) e.title = oneLine(l.title);
    if (l.area) e.area = slugOf(l.area);
    const links = [...(e.links ?? []), ...(l.links ?? []), ...(e.story && !(e.links ?? []).concat(l.links ?? []).some((x) => x.includes(String(e!.story))) ? [`AB#${e.story}`] : [])];
    if (links.length) e.links = [...new Set(links.map(oneLine).filter(Boolean))];
    if (e.status === "new") e.status = "draft";
    return { ...e };
  });
}

export function forget(env: NodeJS.ProcessEnv, id: string): boolean {
  return updateIndex(env, (index) => {
    if (!index.entries[id]) return false;
    delete index.entries[id];
    return true;
  });
}

export const slugOf = (s: string): string =>
  s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .split("-")
    .filter(Boolean)
    .slice(0, 8)
    .join("-")
    .slice(0, 60);

// ---- the team repository's files (pure) ------------------------------------------------------------------------------

/** team.yaml `knownErrors`: where the approved errors and the FAQ live in the team repository, and the wiki page of the FAQ. */
export interface KnownErrorsSettings {
  folder: string;
  faqFile: string;
  wikiProject?: string;
  wikiName?: string;
  wikiPage?: string;
}

export function settingsOf(team: Record<string, unknown> | undefined): KnownErrorsSettings {
  const k = (team?.knownErrors ?? {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const path = (v: unknown, fallback: string) => (str(v) ?? fallback).replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  return { folder: path(k.folderInTeamRepository, "known-errors"), faqFile: path(k.faqFileInTeamRepository, "FAQ.md"), wikiProject: str(k.wikiProject), wikiName: str(k.wikiName), wikiPage: str(k.wikiPage) };
}

const T = (nl: boolean) =>
  nl
    ? { error: "Fout", when: "Wanneer", cause: "Oorzaak", fix: "Oplossing", seen: "Gezien", status: "Status", links: "Links", first: "eerste", last: "laatste", times: "aantal", approved: "Goedgekeurd op", source: "bron", file: "Bestand", faq: "FAQ: bekende fouten", index: "Bekende fouten", generated: "Gegenereerd door `aihub errors approve` uit", edit: "wijzig de items daar, niet dit bestand", none: "-", details: "details" }
    : { error: "Error", when: "When", cause: "Cause", fix: "Fix", seen: "Seen", status: "Status", links: "Links", first: "first", last: "last", times: "count", approved: "Approved on", source: "source", file: "File", faq: "FAQ: known errors", index: "Known errors", generated: "Generated by `aihub errors approve` from", edit: "change the items there, not this file", none: "-", details: "details" };

const cell = (s: string) => oneLine(s).replace(/\|/g, "\\|");
const code = (s: string) => `\`${oneLine(s).replace(/`/g, "'")}\``;

/** A draft as the team keeps it. The title is the user's, else the start of the error line. */
export function toTeamEntry(e: ErrorEntry, taken: Set<string>, today: string): TeamEntry {
  const title = e.title || oneLine(e.message).slice(0, 80);
  const area = e.area || defaultArea(e.source);
  let slug = slugOf(title) || e.id;
  if (taken.has(`${area}/${slug}`)) slug = `${slug}-${e.id.slice(0, 6)}`;
  return { id: e.id, source: e.source, area, slug, title, error: e.message, when: e.when, cause: e.cause ?? "", fix: e.fix ?? "", first: day(e.first), last: day(e.last), count: e.count, links: e.links, approved: today };
}

export function renderItem(t: TeamEntry, nl: boolean): string {
  const w = T(nl);
  return [
    `# ${t.title}`,
    "",
    `- ${w.error}: ${code(t.error)}`,
    `- Id: ${t.id} (${w.source}: ${t.source})`,
    "",
    `## ${w.when}`,
    "",
    t.when || w.none,
    "",
    `## ${w.cause}`,
    "",
    t.cause,
    "",
    `## ${w.fix}`,
    "",
    t.fix,
    "",
    `## ${w.seen}`,
    "",
    `${w.first}: ${t.first}, ${w.last}: ${t.last}, ${w.times}: ${t.count}`,
    "",
    `## ${w.status}`,
    "",
    `${w.approved} ${t.approved}`,
    "",
    `## ${w.links}`,
    "",
    ...(t.links?.length ? t.links.map((l) => `- ${l}`) : [w.none]),
    "",
  ].join("\n");
}

const mostSeen = (a: TeamEntry, b: TeamEntry) => b.count - a.count || b.last.localeCompare(a.last) || a.title.localeCompare(b.title);

export function renderAreaIndex(area: string, entries: TeamEntry[], nl: boolean): string {
  const w = T(nl);
  const rows = entries.filter((e) => e.area === area).sort(mostSeen);
  return [`# ${w.index}: ${area}`, "", `| ${w.error} | ${w.cause} | ${w.seen} | ${w.file} |`, "|---|---|---|---|", ...rows.map((e) => `| ${cell(e.title)} | ${cell(e.cause)} | ${e.count}x, ${w.last} ${e.last} | [${e.slug}.md](${e.slug}.md) |`), ""].join("\n");
}

export function renderFaq(entries: TeamEntry[], s: KnownErrorsSettings, nl: boolean): string {
  const w = T(nl);
  const out = [`# ${w.faq}`, "", `${w.generated} \`${s.folder}/\`; ${w.edit}.`, ""];
  for (const area of [...new Set(entries.map((e) => e.area))].sort()) {
    out.push(`## ${area}`, "");
    for (const e of entries.filter((x) => x.area === area).sort(mostSeen)) {
      out.push(`### ${e.title}`, "", `- ${w.error}: ${code(e.error)}`, ...(e.when ? [`- ${w.when}: ${oneLine(e.when)}`] : []), `- ${w.cause}: ${oneLine(e.cause)}`, `- ${w.fix}: ${oneLine(e.fix)}`, `- ${w.seen}: ${e.count}x, ${w.last} ${e.last} ([${w.details}](${s.folder}/${e.area}/${e.slug}.md))`, "");
    }
  }
  return out.join("\n");
}

/**
 * The files of the team repository after these drafts are approved: one file per error, an INDEX.md per touched area (most
 * seen first), the machine index and the FAQ. An error the team has already keeps its file name; its text and counts are
 * replaced.
 */
export function teamFiles(current: TeamEntry[], drafts: ErrorEntry[], s: KnownErrorsSettings, nl: boolean, today: string): { entries: TeamEntry[]; added: TeamEntry[]; files: Record<string, string> } {
  const entries = [...current];
  const added: TeamEntry[] = [];
  for (const d of drafts) {
    const at = entries.findIndex((e) => e.id === d.id);
    const taken = new Set(entries.filter((e) => e.id !== d.id).map((e) => `${e.area}/${e.slug}`));
    const t = toTeamEntry(d, taken, today);
    if (at >= 0) {
      // the same file as before, and never fewer sightings than the team already counted
      t.area = d.area ? t.area : entries[at].area;
      t.slug = entries[at].area === t.area ? entries[at].slug : t.slug;
      t.count = Math.max(t.count, entries[at].count);
      t.first = [t.first, entries[at].first].sort()[0];
      entries[at] = t;
    } else entries.push(t);
    added.push(t);
  }
  entries.sort((a, b) => a.area.localeCompare(b.area) || a.slug.localeCompare(b.slug));
  const files: Record<string, string> = {};
  for (const t of added) files[`${s.folder}/${t.area}/${t.slug}.md`] = renderItem(t, nl);
  for (const area of new Set(added.map((t) => t.area))) files[`${s.folder}/${area}/INDEX.md`] = renderAreaIndex(area, entries, nl);
  files[`${s.folder}/index.json`] = `${JSON.stringify({ version: 1, entries }, null, 1)}\n`;
  files[s.faqFile] = renderFaq(entries, s, nl);
  return { entries, added, files };
}

export function parseTeamIndex(text: string | null | undefined): TeamEntry[] {
  if (!text) return [];
  try {
    const j = JSON.parse(text.replace(/^﻿/, "")) as { entries?: TeamEntry[] };
    return Array.isArray(j.entries) ? j.entries.filter((e) => e && typeof e.id === "string" && typeof e.cause === "string" && typeof e.fix === "string") : [];
  } catch {
    return [];
  }
}
