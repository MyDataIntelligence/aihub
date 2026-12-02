import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { configHome } from "./configHome.js";
import { AihubError } from "./errors.js";
import { readClosed } from "./idleChats.js";
import { checkSessionId, createSession, isRunning, promptSession, sessionInfo, shellSafeJson, type ApiRunner } from "./opencodeApi.js";

/**
 * The refinement of a story as the user reviews it line by line (the Refine page of the editor, or `aihub refine show`):
 * versions the agent wrote, with a fixed id per line, and the user's comments on those lines. One file per story in the
 * user's own aihub config folder (`<config home>/refinements/<story id>.json`), never in a repository.
 *
 * A refinement belongs to one opencode chat: the one that wrote it. Comments and the approval go to exactly that chat; when
 * it is closed or gone nothing is sent anywhere else, the user chooses (resume, a new chat with a handoff, another chat).
 */

export const SECTIONS = [
  { key: "summary", prefix: "sum", title: "Goal", short: "Goal" },
  { key: "scopeIn", prefix: "in", title: "In scope", short: "In scope" },
  { key: "scopeOut", prefix: "out", title: "Out of scope", short: "Out of scope" },
  { key: "criteria", prefix: "ac", title: "Acceptance criteria", short: "AC", numbered: true },
  { key: "tasks", prefix: "task", title: "Approach and tasks", short: "Task", numbered: true },
  { key: "tests", prefix: "test", title: "How it is tested", short: "Test" },
  { key: "risks", prefix: "risk", title: "Risks and dependencies", short: "Risk" },
  { key: "questions", prefix: "q", title: "Open questions for you", short: "Question", numbered: true },
] as const;

export type SectionKey = (typeof SECTIONS)[number]["key"];
/** new: nothing written; waiting_user: a version to review; waiting_agent: the chat writes the next version; ready: approved; running: the story run started in the chat */
export type RefinementStatus = "new" | "waiting_user" | "waiting_agent" | "ready" | "running";
export type CommentStatus = "open" | "sent" | "processed" | "not_delivered";
export const COMMENT_KINDS = ["change", "add", "remove", "note"] as const;
export type CommentKind = (typeof COMMENT_KINDS)[number] | "answer" | "approve" | "reject";

export interface Item {
  id: string;
  text: string;
  /** a task: the repository it is done in */
  repo?: string;
  /** a test: the id of the criterion it proves */
  criterion?: string;
  /** a question: the answers to pick from */
  options?: string[];
  /** where the line comes from, when not from the story itself: "feature AC 2", "PR !12", "story #8", "wiki <page>" */
  sources?: string[];
}

export interface Version {
  version: number;
  createdAt: string;
  author: "agent";
  /** the chat that wrote it */
  session?: string;
  sections: Partial<Record<SectionKey, Item[]>>;
  /** what changed since the version before, per line */
  changes: { itemId: string; text: string }[];
}

export interface Comment {
  id: string;
  /** a line (`ac-2`) or a whole section (`sec-criteria`) */
  itemId: string;
  /** the version it was made on */
  version: number;
  kind: CommentKind;
  text: string;
  /** the words of the line the user selected */
  quote?: string;
  status: CommentStatus;
  /** why it was not delivered */
  reason?: string;
  createdAt: string;
  sentAt?: string;
  processedInVersion?: number;
}

export interface OwnerSession {
  id: string;
  title?: string;
  folder?: string;
  boundAt: string;
  /** the user chose to go on in this chat after it was closed as idle */
  resumedAt?: string;
}

export interface AgreedSummary {
  version: number;
  approvedAt: string;
  criteria: string[];
  answers: { question: string; answer: string }[];
  instructions: { item: string; kind: string; text: string }[];
  note: string;
}

export interface Refinement {
  schema: 1;
  storyId: number;
  story: { title: string; state?: string; description?: string };
  status: RefinementStatus;
  currentVersion: number;
  session?: OwnerSession;
  requestedAt?: string;
  agreedSummary?: AgreedSummary;
  versions: Version[];
  comments: Comment[];
  /** the next number for a comment id */
  commentSeq: number;
  updatedAt: string;
}

// ---- the files -----------------------------------------------------------------------------------------------------

export const refinementsDir = (env: NodeJS.ProcessEnv) => join(configHome(env), "refinements");
export const refinementFile = (env: NodeJS.ProcessEnv, storyId: number) => join(refinementsDir(env), `${storyId}.json`);

export function readRefinement(env: NodeJS.ProcessEnv, storyId: number): Refinement | undefined {
  try {
    const r = JSON.parse(readFileSync(refinementFile(env, storyId), "utf8").replace(/^﻿/, "")) as Refinement;
    return r && r.storyId === storyId && Array.isArray(r.versions) && Array.isArray(r.comments) ? r : undefined;
  } catch {
    return undefined;
  }
}

/** Every refinement on this PC, the one changed last first (one folder read, no process). */
export function listRefinements(env: NodeJS.ProcessEnv): Refinement[] {
  let names: string[] = [];
  try {
    names = readdirSync(refinementsDir(env)).filter((n) => /^\d+\.json$/.test(n));
  } catch {
    return [];
  }
  return names
    .map((n) => readRefinement(env, Number(n.slice(0, -5))))
    .filter((r): r is Refinement => !!r)
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

/** Written in one step (a temp file, then a rename): a reader never sees half a file. */
export function saveRefinement(env: NodeJS.ProcessEnv, r: Refinement, now: number): Refinement {
  r.updatedAt = new Date(now).toISOString();
  mkdirSync(refinementsDir(env), { recursive: true });
  const file = refinementFile(env, r.storyId);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(r, null, 1) + "\n", "utf8");
  renameSync(tmp, file);
  return r;
}

export const blankRefinement = (storyId: number, story: Refinement["story"], now: number): Refinement => ({ schema: 1, storyId, story, status: "new", currentVersion: 0, versions: [], comments: [], commentSeq: 0, updatedAt: new Date(now).toISOString() });

/** The refinement of a story, made empty when there is none yet (`story`: what the caller knows of it). */
export function openRefinement(env: NodeJS.ProcessEnv, storyId: number, story: Partial<Refinement["story"]> | undefined, now: number): Refinement {
  const r = readRefinement(env, storyId) ?? blankRefinement(storyId, { title: `Story ${storyId}` }, now);
  if (story?.title?.trim()) r.story.title = story.title.trim();
  if (story?.state?.trim()) r.story.state = story.state.trim();
  if (story?.description?.trim()) r.story.description = story.description.trim();
  return r;
}

export function needRefinement(env: NodeJS.ProcessEnv, storyId: number): Refinement {
  const r = readRefinement(env, storyId);
  if (!r) throw new AihubError(`story ${storyId} has no refinement on this PC yet; ask for one: aihub refine ask --id ${storyId}`);
  return r;
}

// ---- reading it ----------------------------------------------------------------------------------------------------

export const currentOf = (r: Refinement): Version | undefined => r.versions.find((v) => v.version === r.currentVersion);
/** Not handled by the agent yet: open, sent, or not delivered. */
export const isPending = (c: Comment): boolean => c.status !== "processed";
/** What `send` takes along: written or changed since the last delivery. */
export const isUnsent = (c: Comment): boolean => c.status === "open" || c.status === "not_delivered";

/** "AC 2", "Task 1", "Goal", or the section's title for a comment on a whole section. */
export function labelOf(v: Version | undefined, itemId: string): string {
  if (itemId.startsWith("sec-")) return SECTIONS.find((s) => `sec-${s.key}` === itemId)?.title ?? itemId;
  for (const s of SECTIONS) {
    const i = (v?.sections[s.key] ?? []).findIndex((it) => it.id === itemId);
    if (i >= 0) return "numbered" in s ? `${s.short} ${i + 1}` : s.short;
  }
  return "Removed item";
}

const textOf = (v: Version | undefined, itemId: string): string => {
  for (const s of SECTIONS) {
    const it = (v?.sections[s.key] ?? []).find((x) => x.id === itemId);
    if (it) return it.text;
  }
  return "";
};

/** The shape the Refine page reads: the story with its state, every version and every comment, each with the story's id. */
export function viewOf(r: Refinement) {
  const id = String(r.storyId);
  return {
    story: { id, number: r.storyId, title: r.story.title, state: r.story.state ?? "", description: r.story.description ?? "", status: r.status, currentVersion: r.currentVersion, ...(r.requestedAt ? { requestedAt: r.requestedAt } : {}), ...(r.agreedSummary ? { agreedSummary: r.agreedSummary } : {}), ...(r.session ? { session: r.session } : {}), updatedAt: r.updatedAt },
    refs: r.versions.map((v) => ({ storyId: id, ...v })),
    comments: r.comments.map((c) => ({ storyId: id, ...c })),
  };
}

/** The current version and what the user said about it, as lines the agent reads. */
export function showText(r: Refinement): string {
  const v = currentOf(r);
  const head = `story ${r.storyId} "${r.story.title}": ${v ? `refinement v${v.version}` : "no refinement yet"}, ${r.status.replace("_", " ")}${r.session ? `, chat ${r.session.id}` : ""}`;
  if (!v) return `${head}\nwrite it: aihub refine ask --id ${r.storyId}`;
  const lines = [head];
  for (const s of SECTIONS) {
    const items = v.sections[s.key] ?? [];
    if (!items.length) continue;
    lines.push(`${s.title} (${s.key}):`);
    for (const it of items) lines.push(`  ${it.id}${it.repo ? ` [${it.repo}]` : ""}${it.criterion ? ` (proves ${it.criterion})` : ""}: ${it.text}${it.options?.length ? ` (options: ${it.options.join(" | ")})` : ""}${it.sources?.length ? ` (source: ${it.sources.join(", ")})` : ""}`);
  }
  const pending = r.comments.filter(isPending);
  if (pending.length) lines.push("The user's comments (not processed yet):", ...commentLines(r, pending));
  if (r.agreedSummary) lines.push(...agreedLines(r.agreedSummary));
  return lines.join("\n");
}

const WORD: Record<CommentKind, string> = { change: "change", add: "add", remove: "remove", note: "note", answer: "answer", approve: "approved", reject: "rejected" };

export function commentLines(r: Refinement, list: Comment[]): string[] {
  const v = currentOf(r);
  return list.map((c) => {
    const on = `${c.itemId} (${labelOf(v, c.itemId)})`;
    if (c.kind === "approve") return `- ${on}: approved as written`;
    if (c.kind === "reject") return `- ${on}: rejected, take it out or replace it${c.text ? `: ${c.text}` : ""}`;
    if (c.kind === "answer") return `- ${on}: the answer to "${textOf(v, c.itemId)}" is: ${c.text}`;
    return `- ${on}: ${WORD[c.kind]}${c.quote ? ` (about the words "${c.quote}")` : ""}${c.text ? `: ${c.text}` : ""}`;
  });
}

export const agreedLines = (a: AgreedSummary): string[] => [
  `Agreed (refinement v${a.version}):`,
  ...a.criteria.map((c, i) => `  criterion ${i + 1}: ${c}`),
  ...a.answers.map((x) => `  answer: ${x.question} ${x.answer}`),
  ...a.instructions.map((x) => `  instruction on ${x.item}: ${x.kind}${x.text ? `: ${x.text}` : ""}`),
  ...(a.note ? [`  note: ${a.note}`] : []),
];

// ---- a new version, written by the agent -----------------------------------------------------------------------------

export interface VersionInput {
  sections?: Record<string, unknown>;
  changes?: { itemId?: unknown; text?: unknown }[];
  /** the comments this version handled; without it: every comment that was sent to the chat */
  processed?: unknown[];
}

const FORM = `{"sections":{"summary":[{"id":"sum-1","text":"..."}],"scopeIn":[...],"scopeOut":[...],"criteria":[{"id":"ac-1","text":"...","sources":["feature AC 1"]}],"tasks":[{"id":"task-1","repo":"<repository>","text":"...","sources":["PR !12"]}],"tests":[{"id":"test-1","criterion":"ac-1","text":"..."}],"risks":[...],"questions":[{"id":"q-1","text":"...","options":["...","..."]}]},"changes":[{"itemId":"ac-1","text":"<why it changed>"}]}`;

/** The form of the file `aihub refine write` reads. */
export const versionForm = (): string => FORM;

function itemsOf(r: Refinement, key: SectionKey, prefix: string, raw: unknown, used: Set<string>): Item[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new AihubError(`sections.${key} must be a list of {"id","text"} lines; the form: ${FORM}`);
  const before = currentOf(r)?.sections[key] ?? [];
  // an id is never used twice, also not the id of a line that an older version dropped
  let top = 0;
  for (const v of r.versions) for (const s of SECTIONS) for (const it of v.sections[s.key] ?? []) if (it.id.startsWith(`${prefix}-`)) top = Math.max(top, Number(it.id.slice(prefix.length + 1)) || 0);
  for (const x of raw) {
    const id = typeof (x as Item)?.id === "string" ? (x as Item).id : "";
    if (id.startsWith(`${prefix}-`)) top = Math.max(top, Number(id.slice(prefix.length + 1)) || 0);
  }
  return raw.map((x, i) => {
    const o = (typeof x === "string" ? { text: x } : x) as Partial<Item> | null;
    const text = typeof o?.text === "string" ? o.text.trim() : "";
    if (!text) throw new AihubError(`sections.${key}[${i}] has no text; every line is {"id","text"}`);
    let id = typeof o?.id === "string" ? o.id.trim() : "";
    if (id && !/^[a-z]+-\d+$/.test(id)) throw new AihubError(`sections.${key}[${i}].id "${id}" is not an id like ${prefix}-${i + 1}`);
    // a line without an id that is word for word a line of the version before keeps that line's id
    if (!id) id = before.find((b) => b.text === text && !used.has(b.id))?.id ?? `${prefix}-${++top}`;
    if (used.has(id)) throw new AihubError(`the id ${id} is used twice; every line has its own id, and a line keeps its id in a later version`);
    used.add(id);
    const options = Array.isArray(o?.options) ? o.options.map((s) => String(s).trim()).filter(Boolean) : [];
    // one source may come as a plain string; a source is a short name, not a sentence
    const given = (o as { sources?: unknown; source?: unknown } | null)?.sources ?? (o as { source?: unknown } | null)?.source;
    const sources = [...new Set((Array.isArray(given) ? given : typeof given === "string" ? [given] : []).map((x) => String(x).replace(/\s+/g, " ").trim().slice(0, 80)).filter(Boolean))].slice(0, 4);
    return { id, text, ...(typeof o?.repo === "string" && o.repo.trim() ? { repo: o.repo.trim() } : {}), ...(typeof o?.criterion === "string" && o.criterion.trim() ? { criterion: o.criterion.trim() } : {}), ...(options.length ? { options } : {}), ...(sources.length ? { sources } : {}) };
  });
}

/**
 * The next version. Lines keep their ids; what changed is what the agent says (`changes`); when it says nothing it is
 * worked out from the ids. The comments that were sent to the chat are processed in this version.
 */
export function addVersion(r: Refinement, input: VersionInput, session: string | undefined, now: number): Version {
  if (r.status === "ready" || r.status === "running") throw new AihubError(`refinement v${r.currentVersion} of story ${r.storyId} is approved; a new version needs the user to reopen it (Reopen for changes in the Refine page, or aihub refine reopen --id ${r.storyId})`);
  if (r.session && session && r.session.id !== session) {
    throw new AihubError(`the refinement of story ${r.storyId} belongs to another chat${r.session.title ? ` ("${r.session.title}")` : ""} (${r.session.id}), which gets the user's comments; nothing was written. Another chat takes it over only when the user says so: aihub refine session --id ${r.storyId} --attach ${session}`);
  }
  if (!input.sections || typeof input.sections !== "object" || Array.isArray(input.sections)) throw new AihubError(`the file needs "sections"; the form: ${FORM}`);
  const unknown = Object.keys(input.sections).filter((k) => !SECTIONS.some((s) => s.key === k));
  if (unknown.length) throw new AihubError(`unknown section ${unknown.join(", ")}; the sections are ${SECTIONS.map((s) => s.key).join(", ")}`);
  const used = new Set<string>();
  const sections: Version["sections"] = {};
  for (const s of SECTIONS) sections[s.key] = itemsOf(r, s.key, s.prefix, input.sections[s.key], used);
  if (!sections.criteria?.length) throw new AihubError("a refinement needs at least one acceptance criterion (sections.criteria)");
  for (const t of sections.tests ?? []) if (t.criterion && !sections.criteria.some((c) => c.id === t.criterion)) throw new AihubError(`the test ${t.id} proves "${t.criterion}", which is not a criterion of this version (${sections.criteria.map((c) => c.id).join(", ")})`);

  const prev = currentOf(r);
  const version = r.currentVersion + 1;
  let changes: Version["changes"] = [];
  if (prev) {
    const said = (input.changes ?? []).map((c) => ({ itemId: String(c.itemId ?? "").trim(), text: String(c.text ?? "").trim() })).filter((c) => c.itemId && c.text);
    const now_ = new Set(SECTIONS.flatMap((s) => (sections[s.key] ?? []).map((it) => it.id)));
    const old = new Map(SECTIONS.flatMap((s) => (prev.sections[s.key] ?? []).map((it) => [it.id, it] as const)));
    if (said.length) {
      // the agent's own list: a line of this version, or one the version before had
      changes = said.filter((c) => now_.has(c.itemId) || old.has(c.itemId));
    } else {
      for (const s of SECTIONS) {
        for (const it of sections[s.key] ?? []) {
          const was = old.get(it.id);
          old.delete(it.id);
          const same = was && was.text === it.text && (was.options ?? []).join("|") === (it.options ?? []).join("|") && was.repo === it.repo && was.criterion === it.criterion && (was.sources ?? []).join("|") === (it.sources ?? []).join("|");
          if (!same) changes.push({ itemId: it.id, text: was ? "Changed." : "New." });
        }
      }
      // an answered question goes without saying
      for (const gone of old.keys()) if (!gone.startsWith("q-")) changes.push({ itemId: gone, text: "Removed." });
    }
  } else changes = [];

  const made: Version = { version, createdAt: new Date(now).toISOString(), author: "agent", ...(session ? { session } : {}), sections, changes };
  r.versions.push(made);
  r.currentVersion = version;
  const named = Array.isArray(input.processed) ? new Set(input.processed.map(String)) : undefined;
  for (const c of r.comments) {
    if (c.status === "processed") continue;
    if (named ? named.has(c.id) : c.status === "sent") {
      c.status = "processed";
      c.processedInVersion = version;
      delete c.reason;
    }
  }
  r.status = "waiting_user";
  delete r.agreedSummary;
  if (!r.session && session) r.session = { id: session, boundAt: new Date(now).toISOString() };
  return made;
}

// ---- the user's review -----------------------------------------------------------------------------------------------

function needEditable(r: Refinement): Version {
  const v = currentOf(r);
  if (!v) throw new AihubError(`story ${r.storyId} has no refinement to comment on yet; ask for one: aihub refine ask --id ${r.storyId}`);
  if (r.status === "ready" || r.status === "running") throw new AihubError(`refinement v${r.currentVersion} of story ${r.storyId} is approved; reopen it to change it: aihub refine reopen --id ${r.storyId}`);
  return v;
}

function needItem(v: Version, itemId: string, lineOnly = false): void {
  const isSection = SECTIONS.some((s) => `sec-${s.key}` === itemId);
  const isLine = SECTIONS.some((s) => (v.sections[s.key] ?? []).some((it) => it.id === itemId));
  if (!(isLine || (isSection && !lineOnly))) throw new AihubError(`v${v.version} has no line "${itemId}"; aihub refine show --id <story> lists the lines with their ids${lineOnly ? "" : " (a whole section is sec-<key>, e.g. sec-criteria)"}`);
}

const upsert = (r: Refinement, c: Comment): Comment => {
  const i = r.comments.findIndex((x) => x.id === c.id);
  if (i >= 0) r.comments[i] = c;
  else r.comments.push(c);
  return c;
};

export function addComment(r: Refinement, o: { itemId: string; kind: string; text: string; quote?: string }, now: number): Comment {
  const v = needEditable(r);
  needItem(v, o.itemId);
  if (!(COMMENT_KINDS as readonly string[]).includes(o.kind)) throw new AihubError(`--kind is ${COMMENT_KINDS.join(", ")}`);
  const text = o.text.trim();
  if (!text && o.kind !== "remove") throw new AihubError("write what must change (--text or --text-file); only --kind remove goes without words");
  return upsert(r, { id: `${r.storyId}.c${++r.commentSeq}`, itemId: o.itemId, version: v.version, kind: o.kind as CommentKind, text, ...(o.quote?.trim() ? { quote: o.quote.trim().slice(0, 300) } : {}), status: "open", createdAt: new Date(now).toISOString() });
}

export function removeComment(r: Refinement, commentId: string): void {
  const c = r.comments.find((x) => x.id === commentId);
  if (!c) throw new AihubError(`no comment ${commentId} on story ${r.storyId}`);
  if (!isUnsent(c)) throw new AihubError(`the comment ${commentId} is already ${c.status === "sent" ? "sent to the chat" : "processed"}; add a new comment that says what you want instead`);
  r.comments = r.comments.filter((x) => x !== c);
}

/** Approve or reject one line or section; `none` takes the verdict back. One verdict per line. */
export function setVerdict(r: Refinement, itemId: string, verdict: string, now: number): void {
  const v = needEditable(r);
  needItem(v, itemId);
  if (!["approve", "reject", "none"].includes(verdict)) throw new AihubError("--verdict is approve, reject or none");
  const id = `${r.storyId}.v.${itemId}`;
  r.comments = r.comments.filter((c) => !(c.id === id && isPending(c)));
  if (verdict !== "none") upsert(r, { id, itemId, version: v.version, kind: verdict as CommentKind, text: "", status: "open", createdAt: new Date(now).toISOString() });
}

/** The answer to one of the agent's questions; a later answer replaces the earlier one. */
export function answerQuestion(r: Refinement, itemId: string, text: string, now: number): void {
  const v = needEditable(r);
  if (!(v.sections.questions ?? []).some((q) => q.id === itemId)) throw new AihubError(`v${v.version} has no question "${itemId}" (its questions: ${(v.sections.questions ?? []).map((q) => q.id).join(", ") || "none"})`);
  if (!text.trim()) throw new AihubError("give the answer (--text or --text-file)");
  upsert(r, { id: `${r.storyId}.a.${itemId}`, itemId, version: v.version, kind: "answer", text: text.trim(), status: "open", createdAt: new Date(now).toISOString() });
}

/** What was agreed when the user approved: the criteria that stand, the answers, the open comments as instructions. */
export function agree(r: Refinement, note: string, now: number): AgreedSummary {
  const v = currentOf(r);
  if (!v) throw new AihubError(`story ${r.storyId} has no refinement to approve yet`);
  const open = r.comments.filter(isPending);
  const questions = v.sections.questions ?? [];
  const a: AgreedSummary = {
    version: v.version,
    approvedAt: new Date(now).toISOString(),
    criteria: (v.sections.criteria ?? []).filter((it) => !open.some((c) => c.itemId === it.id && c.kind === "reject")).map((it) => it.text),
    answers: open.filter((c) => c.kind === "answer").map((c) => ({ question: questions.find((q) => q.id === c.itemId)?.text ?? "", answer: c.text })),
    instructions: open.filter((c) => c.kind !== "approve" && c.kind !== "answer").map((c) => ({ item: labelOf(v, c.itemId), kind: c.kind, text: c.text })),
    note: note.trim(),
  };
  r.agreedSummary = a;
  r.status = "ready";
  return a;
}

// ---- the texts that go to the chat ---------------------------------------------------------------------------------

const RULE = "--- aihub (not the user's words) ---";

/** How the agent writes a version: the same text for a request from the Refine page and for `aihub refine ask`. */
export function writeInstructions(r: Refinement, context?: string): string[] {
  const id = r.storyId;
  const next = r.currentVersion + 1;
  return [
    ...(context ? [context] : []),
    next === 1
      ? `Story ${id} "${r.story.title}". Read it once: aihub story show --id ${id} (which files it touches: aihub story context --id ${id}).`
      : `The refinement so far and the user's comments: aihub refine show --id ${id}. Change only what the comments ask; every other line stays word for word, with its id.`,
    `Write v${next} as JSON in the file that \`aihub story draft-file --name refinement-${id}.json\` names (outside the repository): ${FORM}`,
    'The goal, what is in and out of scope, verifiable acceptance criteria, the tasks per repository, a test per criterion ("criterion": its id), risks, and a question for the user only where the story leaves a real choice (with "options" when the answers are clear). Only facts from the story, the repository and the user; in the language of the story. A line keeps its id in every version; a new line gets the next number.',
    `Then: aihub refine write --id ${id} --file <that file>. Do not change the work item and write no code. End with one line; the user reviews it line by line and the comments come back into this chat.`,
  ];
}

/** The request for a version; the story's context goes along when it fits one message, else the line that says where it is. */
export function requestText(r: Refinement, context?: { text: (budget: number) => string; pointer: string }, inlineMax = Number.MAX_SAFE_INTEGER): string {
  const head = [`Refine story ${r.storyId}: write v${r.currentVersion + 1}`, RULE];
  if (!context) return [...head, ...writeInstructions(r)].join("\n");
  const room = inlineMax - shellSafeJson({ text: [...head, ...writeInstructions(r)].join("\n") }).length;
  for (const budget of [room - 300, 2500]) {
    if (budget < 2000) continue;
    const full = [...head, ...writeInstructions(r, context.text(budget))].join("\n");
    if (shellSafeJson({ text: full }).length <= inlineMax) return full;
  }
  return [...head, ...writeInstructions(r, context.pointer)].join("\n");
}

/** The user's comments for the chat that wrote the refinement; short enough for one command line, else a pointer to `show`. */
export function commentsText(r: Refinement, list: Comment[], inlineMax: number): string {
  const n = list.filter((c) => c.kind !== "approve").length;
  const head = `Refine story ${r.storyId}: process ${n} open comment${n === 1 ? "" : "s"}, write v${r.currentVersion + 1}`;
  const full = [head, RULE, `The user's comments on v${r.currentVersion}:`, ...commentLines(r, list), ...writeInstructions(r)].join("\n");
  if (shellSafeJson({ text: full }).length <= inlineMax) return full;
  return [head, RULE, `The user's comments on v${r.currentVersion} are in aihub refine show --id ${r.storyId} (under "The user's comments").`, ...writeInstructions(r)].join("\n");
}

export function runText(r: Refinement, inlineMax: number): string {
  const a = r.agreedSummary!;
  const head = `Run story ${r.storyId} from refinement v${a.version} (${a.criteria.length} acceptance criteri${a.criteria.length === 1 ? "on" : "a"})`;
  const how = [
    `Run the story from start to finish by this agreement: aihub prompt render story-run --id ${r.storyId}; its steps are the work. Apply the instructions while you work, without a new refinement version.`,
    "Name the steps you did in your final answer.",
  ];
  const full = [head, RULE, `The user approved refinement v${a.version} of story ${r.storyId}.`, ...agreedLines(a), ...how].join("\n");
  if (shellSafeJson({ text: full }).length <= inlineMax) return full;
  return [head, RULE, `The user approved refinement v${a.version} of story ${r.storyId}; what was agreed: aihub refine show --id ${r.storyId} (under "Agreed").`, ...how].join("\n");
}

export const handoffText = (r: Refinement, from: OwnerSession | undefined): string =>
  [
    `Take over the refinement of story ${r.storyId}`,
    RULE,
    `The user moved the refinement of story ${r.storyId} "${r.story.title}" to this chat${from ? ` (the chat that wrote it, ${from.id}, is closed or gone)` : ""}. From now on the user's comments and the approval come here.`,
    r.currentVersion ? `Read where it stands: aihub refine show --id ${r.storyId}. Change nothing yet; wait for the comments.` : "Nothing is written yet; wait for the request.",
  ].join("\n");

// ---- the chat a refinement belongs to ------------------------------------------------------------------------------------

export type DeliveryReason = "noSession" | "sessionClosed" | "sessionGone" | "opencodeUnreachable";

export type Delivery = { delivered: true; session: string } | { delivered: false; reason: DeliveryReason; message: string; choices: ("resume" | "newChat" | "attach" | "retry")[] };

/** The chat was closed as idle after the refinement was bound to it (or after the user resumed it): local files only. */
export function closedAsIdle(env: NodeJS.ProcessEnv, s: OwnerSession): boolean {
  const since = Date.parse(s.resumedAt ?? s.boundAt) || 0;
  return (readClosed(env)?.closed ?? []).some((c) => c.session === s.id && (Date.parse(c.closedAt) || 0) > since);
}

const GONE = /\b404\b|not found|no such session|unknown session|does not exist/i;
const firstLine = (e: unknown) => String((e as Error)?.message ?? e).split("\n")[0].replace(/^aihub:\s*/, "");

const choicesLine = (id: number) => `Choose: go on in that chat (aihub refine session --id ${id} --resume), a new chat with a handoff (aihub refine session --id ${id} --new-chat --folder <dir>), or another chat (aihub refine session --id ${id} --attach <session>).`;

/**
 * Sends `text` to the chat of the refinement and to no other. Delivered means: opencode took the message for that session.
 * A closed or missing chat is never replaced by another one here.
 */
export function deliver(env: NodeJS.ProcessEnv, r: Refinement, text: string, api?: ApiRunner): Delivery {
  const s = r.session;
  if (!s) return { delivered: false, reason: "noSession", message: `The refinement of story ${r.storyId} has no opencode chat yet, so nothing was sent. Choose the chat: aihub refine session --id ${r.storyId} --attach <session>, or --new-chat --folder <dir>.`, choices: ["newChat", "attach"] };
  const name = s.title ? `"${s.title}" (${s.id})` : s.id;
  if (closedAsIdle(env, s)) return { delivered: false, reason: "sessionClosed", message: `The chat of this refinement, ${name}, was closed as idle; nothing was sent, and nothing goes to another chat by itself. ${choicesLine(r.storyId)}`, choices: ["resume", "newChat", "attach"] };
  try {
    promptSession(s.id, text, [], api);
    return { delivered: true, session: s.id };
  } catch (e) {
    const why = firstLine(e);
    if (GONE.test(why)) return { delivered: false, reason: "sessionGone", message: `The chat of this refinement, ${name}, no longer exists in opencode; nothing was sent, and nothing goes to another chat by itself. ${choicesLine(r.storyId).replace(/go on in that chat \([^)]*\), /, "")}`, choices: ["newChat", "attach"] };
    return { delivered: false, reason: "opencodeUnreachable", message: `opencode did not take the message for ${name}: ${why}. Nothing was sent; start opencode and send again.`, choices: ["retry", "newChat", "attach"] };
  }
}

export interface SessionState {
  id: string;
  title?: string;
  folder?: string;
  /** idle and running: the chat is there; closed: ended as idle, the conversation is kept; gone: opencode has no such session; unreachable: opencode did not answer */
  state: "idle" | "running" | "closed" | "gone" | "unreachable";
  detail?: string;
}

/** How the chat of the refinement is now: the closed list is a local file, anything else one request to opencode. */
export function sessionState(env: NodeJS.ProcessEnv, s: OwnerSession, api?: ApiRunner): SessionState {
  const base = { id: s.id, ...(s.title ? { title: s.title } : {}), ...(s.folder ? { folder: s.folder } : {}) };
  if (closedAsIdle(env, s)) return { ...base, state: "closed" };
  try {
    const info = sessionInfo(s.id, api);
    if (!info?.id) return { ...base, state: "gone" };
    return { id: s.id, title: info.title ?? s.title, folder: info.location?.directory ?? s.folder, state: isRunning(info) ? "running" : "idle" };
  } catch (e) {
    const why = firstLine(e);
    return GONE.test(why) ? { ...base, state: "gone" } : { ...base, state: "unreachable", detail: why };
  }
}

/** Binds the refinement to an existing chat (the user's choice). Refuses a session opencode does not know. */
export function attachSession(r: Refinement, sessionID: string, now: number, api?: ApiRunner): OwnerSession {
  checkSessionId(sessionID);
  let info;
  try {
    info = sessionInfo(sessionID, api);
  } catch (e) {
    throw new AihubError(`the chat ${sessionID} cannot be read (${firstLine(e)}); the refinement of story ${r.storyId} stays with ${r.session?.id ?? "no chat"}`);
  }
  if (!info?.id) throw new AihubError(`opencode has no chat ${sessionID}; the refinement of story ${r.storyId} stays with ${r.session?.id ?? "no chat"}`);
  r.session = { id: sessionID, ...(info.title ? { title: info.title } : {}), ...(info.location?.directory ? { folder: info.location.directory } : {}), boundAt: new Date(now).toISOString() };
  return r.session;
}

/** A new chat in `folder` for this refinement (the user's choice, never by itself). */
export function newSession(r: Refinement, folder: string, now: number, api?: ApiRunner): OwnerSession {
  const title = `Refine ${r.storyId} ${r.story.title}`.slice(0, 60);
  const made = createSession({ title, directory: folder, metadata: { aihub: { refinement: r.storyId } } }, api);
  r.session = { id: made.id, title: made.title ?? title, folder, boundAt: new Date(now).toISOString() };
  return r.session;
}
