import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { AihubError } from "./errors.js";
import { readUtf8 } from "./team.js";

export const TEMPLATE_DIRS = [".azuredevops", ".vsts", "docs", ""];
export const DEFAULT_EMPTY = "n.v.t.";

/** What an empty template section says: team.yaml `pullRequest.emptySection`, else "n.v.t." for a Dutch team and "-" otherwise. */
export function emptyFor(team: { language?: unknown; pullRequest?: { emptySection?: string } }, own?: string): string {
  return own || team.pullRequest?.emptySection || (String(team.language ?? "").toLowerCase() === "nl" ? DEFAULT_EMPTY : "-");
}
export const MAX_DESCRIPTION = 4000;

/** The title of the PR comment that holds what did not fit in the description. */
export const overflowTitle = (lang?: string): string => (String(lang ?? "").toLowerCase() === "nl" ? "Volledige beschrijving" : "Full description");

/**
 * Azure DevOps refuses a description over 4000 characters; never an error here. Over it, the longest sections are cut at a
 * line until it fits, each cut section ends with a pointer, and the cut text (under its headings) is returned as `overflow`
 * for one PR comment.
 */
export function splitOverflow(description: string, lang?: string): { description: string; overflow?: string } {
  if (description.length <= MAX_DESCRIPTION) return { description };
  const title = overflowTitle(lang);
  const pointer = String(lang ?? "").toLowerCase() === "nl" ? `_(Vervolg in de PR-comment "${title}".)_` : `_(Continued in the PR comment "${title}".)_`;
  const parsed = parseSections(description);
  const parts = parsed.sections.length ? parsed.sections.map((s) => ({ ...s })) : [{ heading: "", body: description.trim() }];
  const cut = parts.map(() => "");
  const fence = (s: string) => ((s.match(/^\s*(```|~~~)/gm) ?? []).length % 2 ? "\n```" : "");
  const shown = (i: number) => (cut[i] ? `${parts[i].body}${fence(parts[i].body)}\n\n${pointer}`.trim() : parts[i].body);
  const render = () =>
    parsed.sections.length ? (parsed.preamble ? `${parsed.preamble}\n\n` : "") + renderSections(parts.map((p, i) => ({ heading: p.heading, body: shown(i) }))) : `${shown(0)}\n`;
  let text = render();
  while (text.length > MAX_DESCRIPTION) {
    const i = parts.reduce((best, p, j) => (p.body.length > (parts[best]?.body.length ?? 0) ? j : best), 0);
    const body = parts[i].body;
    if (!body) break;
    const keep = Math.max(0, body.length - (text.length - MAX_DESCRIPTION) - (cut[i] ? 0 : pointer.length + 6));
    const nl = body.lastIndexOf("\n", keep);
    const at = nl > 0 ? nl : keep;
    const moved = body.slice(at);
    cut[i] = `${fence(body.slice(0, at)) ? "```" : ""}${moved}${cut[i] ? `\n${cut[i]}` : ""}`;
    parts[i].body = body.slice(0, at).trimEnd();
    text = render();
  }
  if (text.length > MAX_DESCRIPTION) return { description: `${text.slice(0, MAX_DESCRIPTION - pointer.length - 4).trimEnd()}\n\n${pointer}\n`, overflow: description };
  const overflow = parts
    .map((p, i) => (cut[i].trim() ? (p.heading ? `## ${p.heading}\n\n${cut[i].trim()}` : cut[i].trim()) : ""))
    .filter(Boolean)
    .join("\n\n");
  return { description: text, overflow };
}

export interface TemplateSource {
  /** Content of a file at origin/<target> (preferred), or undefined. */
  readRef?: (branch: string, path: string) => string | undefined;
  /** Working-tree root for the local fallback. */
  localRoot?: string;
  /** All file paths at origin/<target>: only asked when no candidate matches exactly, to find a case variant of the name. */
  listRef?: (branch: string) => string[] | undefined;
}

export interface ResolvedTemplate {
  path: string;
  content: string;
  from: "ref" | "local";
}

/** "template: <path> (origin/<target>)" for a result line; says so when there is none. */
export function templateSourceText(t: ResolvedTemplate | undefined, target: string): string {
  if (!t) return "template: none (no pull_request_template.md in .azuredevops, .vsts, docs or the root; the body is used as is)";
  // a PR template that is a branch block after the default (lib/prTemplate.ts) names both; aihub's own default says so
  const source = (t as { source?: string }).source;
  if (source === "aihub default") return "template: aihub default (no pull request template in the repository)";
  return `template: ${source && source !== t.path ? source : t.path} (${t.from === "ref" ? `origin/${target}` : "working tree"})`;
}

/** The same path in another case, from a list of existing paths. */
function caseVariant(paths: string[], candidate: string): string | undefined {
  const want = candidate.toLowerCase();
  return paths.find((p) => p.toLowerCase() === want);
}

/** Files under the template folders of a working tree (two levels: the folder and pull_request_template/branches). */
function localPaths(root: string): string[] {
  const out: string[] = [];
  const list = (rel: string) => {
    try {
      return readdirSync(join(root, rel), { withFileTypes: true });
    } catch {
      return [];
    }
  };
  const walk = (rel: string, depth: number) => {
    for (const e of list(rel)) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isFile()) out.push(p);
      else if (e.isDirectory() && depth > 0 && (rel !== "" || TEMPLATE_DIRS.some((d) => d && d.toLowerCase() === e.name.toLowerCase()) || e.name.toLowerCase() === "pull_request_template")) walk(p, depth - 1);
    }
  };
  walk("", 3);
  return out;
}

/** Candidate paths in Azure DevOps order: branch-specific first, then the default template. */
export function templateCandidates(target: string): string[] {
  const join2 = (d: string, f: string) => (d ? `${d}/${f}` : f);
  const out: string[] = [];
  for (const d of TEMPLATE_DIRS) out.push(join2(d, `pull_request_template/branches/${target}.md`));
  for (const d of TEMPLATE_DIRS) out.push(join2(d, "pull_request_template.md"));
  return out;
}

export function resolveTemplate(target: string, src: TemplateSource): ResolvedTemplate | undefined {
  return findTemplate(templateCandidates(target), target, src);
}

/** The first of `cands` that exists at origin/<target> (also in another case), else in the working tree. */
export function findTemplate(cands: string[], target: string, src: TemplateSource): ResolvedTemplate | undefined {
  if (src.readRef) {
    for (const p of cands) {
      const c = src.readRef(target, p);
      if (c !== undefined) return { path: p, content: c.replace(/\r\n/g, "\n"), from: "ref" };
    }
  }
  if (src.readRef && src.listRef) {
    const paths = src.listRef(target);
    for (const p of paths ? cands : []) {
      const hit = caseVariant(paths!, p);
      const c = hit ? src.readRef(target, hit) : undefined;
      if (hit && c !== undefined) return { path: hit, content: c.replace(/\r\n/g, "\n"), from: "ref" };
    }
  }
  if (src.localRoot) {
    for (const p of cands) {
      const full = join(src.localRoot, p);
      if (existsSync(full)) return { path: p, content: readUtf8(full), from: "local" };
    }
    const paths = localPaths(src.localRoot);
    for (const p of cands) {
      const hit = caseVariant(paths, p);
      if (hit) return { path: hit, content: readUtf8(join(src.localRoot, hit)), from: "local" };
    }
  }
  return undefined;
}

// ---- sections --------------------------------------------------------------

export interface Section {
  heading: string;
  body: string;
}
export interface ParsedMarkdown {
  preamble: string;
  sections: Section[];
}

/** Split markdown at `## ` headings (outside code fences). */
export function parseSections(md: string): ParsedMarkdown {
  const lines = md.replace(/^﻿/, "").replace(/\r\n/g, "\n").split("\n");
  const sections: { heading: string; lines: string[] }[] = [];
  const pre: string[] = [];
  let fence = false;
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const m = !fence ? /^##\s+(.+?)\s*#*\s*$/.exec(line) : null;
    if (m && !line.startsWith("###")) sections.push({ heading: m[1].trim(), lines: [] });
    else if (sections.length) sections[sections.length - 1].lines.push(line);
    else pre.push(line);
  }
  return {
    preamble: pre.join("\n").trim(),
    sections: sections.map((s) => ({ heading: s.heading, body: s.lines.join("\n").trim() })),
  };
}

export function renderSections(sections: Section[]): string {
  return sections.map((s) => `## ${s.heading}\n\n${s.body}`.trimEnd()).join("\n\n") + "\n";
}

const stripComments = (s: string) => s.replace(/<!--[\s\S]*?-->/g, "").trim();

export function normHeading(h: string): string {
  return h
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/\(.*?\)/g, "")
    .replace(/[^a-z0-9]+/g, "");
}

export function headingsMatch(a: string, b: string): boolean {
  const x = normHeading(a);
  const y = normHeading(b);
  if (!x || !y) return false;
  if (x === y) return true;
  // the short form of a heading is its first whole words ("Beschrijving" for "Beschrijving van de wijziging"); a word inside
  // another word never matches ("Integratietests voor featurebranches" is not "Tests")
  const words = (h: string) => h.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\(.*?\)/g, "").split(/[^a-z0-9]+/).filter(Boolean);
  const [wa, wb] = [words(a), words(b)];
  const [short, long] = wa.length <= wb.length ? [wa, wb] : [wb, wa];
  return short.length > 0 && short.every((w, i) => w === long[i]);
}

export type CodeKind = "story" | "commits" | "linked";

export function codeKindOf(heading: string): CodeKind | undefined {
  const words = heading.trim().split(/\s+/).length;
  if (/(gerelateerde|gekoppelde|linked|related)\W+(pr|prs|pull)|(pr|prs|pull requests?)\W+(link|gerelateerd)/i.test(heading)) return "linked";
  if (/commit/i.test(heading)) return "commits";
  if (words <= 4 && /(stor(y|ies)|work ?items?|werk ?items?|tickets?|ab#)/i.test(heading)) return "story";
  // The bundled templates end with a bare "Related" / "Gerelateerd" section holding the story link.
  if (/^(related|gerelateerd|gekoppeld)$/i.test(heading.trim())) return "story";
  return undefined;
}

/** Sections the CLI can fill from git when the agent left them empty. */
export function fallbackKindOf(heading: string): "changes" | "tests" | undefined {
  const h = heading.trim();
  if (/^(changes|changed|wijzigingen|what changed|wat is er gewijzigd)(?:\s|$)/i.test(h)) return "changes";
  if (/^(tests?|testen|testing|validatie|validation|verification)(?:\s|$)/i.test(h)) return "tests";
  return undefined;
}

/** A section about tests or about the changes, whatever its exact words ("Functionele tests", "Testresultaten", "Wat is er gewijzigd"). */
export function resultKindOf(heading: string): "changes" | "tests" | undefined {
  const h = heading.trim();
  if (fallbackKindOf(h)) return fallbackKindOf(h);
  if (/\b(functional tests?|functionele tests?|tests?|testen|testresultaten|test results|validatie|validation|verificatie|verification)\b/i.test(h)) return "tests";
  if (/\b(changes|wijzigingen)\b/i.test(h)) return "changes";
  return undefined;
}

export interface CodeValues {
  story?: string;
  commits?: string;
  linked?: string;
}

export interface ComposeInput {
  template: string;
  /** Markdown with `##` sections written by the agent. */
  body: string;
  code: CodeValues;
  emptyText?: string;
  optionalSections?: string[];
  /** Used only where the agent wrote nothing: a Changes section from the commits, an honest not-run line for Tests. */
  fallback?: { changes?: string; tests?: string };
  /** Sections of the body that the template does not have are left out (and listed in `dropped`) instead of appended. */
  dropExtra?: boolean;
  /** Template sections whose own text stays when nobody fills them (a branch template's block: "- Release: ", "- Rollback plan: "). */
  keepBody?: string[];
  /** a pull request description that `splitOverflow` fits later (the rest goes to a PR comment): not cut here */
  uncapped?: boolean;
}

export interface Composed {
  text: string;
  /** heading -> how it was filled */
  filled: { heading: string; by: "body" | "code" | "empty" | "extra" }[];
  /** Headings of the body that the template does not have and that were left out (only with `dropExtra`). */
  dropped: string[];
}

export function compose(input: ComposeInput): Composed {
  const empty = input.emptyText || DEFAULT_EMPTY;
  const tpl = parseSections(input.template).sections;
  const body = parseSections(input.body);
  const pool = body.sections.map((s) => ({ ...s, used: false }));
  const filled: Composed["filled"] = [];
  const out: Section[] = [];

  // A body without any `##` heading is free text: it goes to the first non-code section.
  const freeText = body.sections.length === 0 ? stripComments(input.body) : "";
  let freeUsed = false;

  const take = (heading: string): string | undefined => {
    const exact = pool.find((p) => !p.used && normHeading(p.heading) === normHeading(heading));
    // "Functionele tests" written by the agent fills the team's "Testen" (the same kind of section), instead of being left out
    // only a section that would be left out otherwise (no template heading of its own, not kept by --as-is)
    const kind = input.dropExtra ? resultKindOf(heading) : undefined;
    const orphan = (h: string) => !tpl.some((t) => normHeading(t.heading) === normHeading(h) || headingsMatch(t.heading, h));
    const hit = exact ?? pool.find((p) => !p.used && headingsMatch(p.heading, heading)) ?? (kind ? pool.find((p) => !p.used && orphan(p.heading) && resultKindOf(p.heading) === kind) : undefined);
    if (!hit) return undefined;
    hit.used = true;
    const t = stripComments(hit.body);
    return t || undefined;
  };

  for (const s of tpl) {
    const kind = codeKindOf(s.heading);
    const fromBody = take(s.heading);
    let text: string | undefined;
    let by: Composed["filled"][number]["by"] = "empty";
    const codeVal = kind ? input.code[kind] : undefined;
    if (codeVal) {
      text = codeVal;
      by = "code";
    } else if (fromBody) {
      text = fromBody;
      by = "body";
    } else if (!kind && fallbackKindOf(s.heading) && input.fallback?.[fallbackKindOf(s.heading)!]) {
      text = input.fallback[fallbackKindOf(s.heading)!];
      by = "code";
    } else if (freeText && !freeUsed && !kind) {
      text = freeText;
      freeUsed = true;
      by = "body";
    }
    if (!text && s.body.split("\n").some((line) => line.trim() === "<!-- aihub:optional -->")) continue;
    // the block of a branch template keeps its own lines for the author to fill, never the empty-section text
    if (!text && input.keepBody?.some((h) => normHeading(h) === normHeading(s.heading)) && stripComments(s.body)) {
      out.push({ heading: s.heading, body: stripComments(s.body) });
      filled.push({ heading: s.heading, by: "empty" });
      continue;
    }
    out.push({ heading: s.heading, body: text ?? empty });
    filled.push({ heading: s.heading, by: text ? by : "empty" });
  }

  // Sections the template does not know: appended in order (never lose prose), or left out when the caller keeps to the team template.
  const dropped: string[] = [];
  for (const p of pool) {
    const t = stripComments(p.body);
    if (p.used || !t) continue;
    if (input.dropExtra) {
      dropped.push(p.heading);
      continue;
    }
    out.push({ heading: p.heading, body: t });
    filled.push({ heading: p.heading, by: "extra" });
  }
  return { text: input.uncapped ? renderSections(out) : capLength(renderSections(out), input.code.commits), filled, dropped };
}

/** Azure DevOps caps descriptions at 4000 characters; shrink the commit list first. */
function capLength(text: string, commits?: string): string {
  if (text.length <= MAX_DESCRIPTION) return text;
  let t = text;
  if (commits) {
    const lines = commits.split("\n");
    while (t.length > MAX_DESCRIPTION && lines.length > 1) {
      const before = lines.join("\n");
      lines.pop();
      t = t.replace(before, lines.join("\n") + "\n- ...");
    }
  }
  return t.length > MAX_DESCRIPTION ? t.slice(0, MAX_DESCRIPTION - 4).trimEnd() + "\n..." : t;
}

/**
 * A replaced section keeps the team's HTML comments of its old text (template hints, markers a release pipeline looks for, such
 * as `<!-- AUTO_RELEASE_NOTES_START -->`): those before the text stay on top, the others at the end, a START...END pair with
 * what it holds as one block. Only the prose between them is replaced; a comment the new text has itself is not doubled.
 */
export function withTeamMarkers(old: string, text: string): string {
  const head: string[] = [];
  const tail: string[] = [];
  const re = /<!--([\s\S]*?)-->/g;
  for (let m = re.exec(old); m; m = re.exec(old)) {
    if (m[0] === LAST_MARK) continue;
    let piece = m[0];
    const start = /^\s*([\w-]*?)[_-]?START\s*$/i.exec(m[1]);
    if (start) {
      const end = new RegExp(`<!--\\s*${start[1].replace(/[-]/g, "\\-")}[_-]?END\\s*-->`, "i").exec(old.slice(re.lastIndex));
      if (end) {
        piece = old.slice(m.index, re.lastIndex + end.index + end[0].length);
        re.lastIndex += end.index + end[0].length;
      }
    }
    if (text.includes(piece)) continue;
    (stripComments(old.slice(0, m.index)) ? tail : head).push(piece);
  }
  return [head.join("\n"), text, tail.join("\n\n")].filter(Boolean).join("\n\n");
}

/** Replace/append content of one section in an existing description; other sections stay intact. */
export function editSection(
  description: string,
  heading: string,
  change: { append?: string; replace?: string },
): string {
  const parsed = parseSections(description);
  const exact = parsed.sections.findIndex((s) => normHeading(s.heading) === normHeading(heading));
  const idx = exact >= 0 ? exact : parsed.sections.findIndex((s) => headingsMatch(s.heading, heading));
  if (idx < 0) {
    // a new section goes above the block that stays last (a branch template's block, see LAST_MARK)
    const last = parsed.sections.findIndex((s) => s.body.includes(LAST_MARK));
    const sec = { heading, body: (change.replace ?? change.append ?? "").trim() };
    if (last >= 0) parsed.sections.splice(last, 0, sec);
    else parsed.sections.push(sec);
  } else {
    const cur = parsed.sections[idx];
    const curText = stripComments(cur.body);
    const placeholder = curText === "" || normHeading(curText) === normHeading(DEFAULT_EMPTY);
    const marked = cur.body.includes(LAST_MARK);
    cur.body =
      change.replace !== undefined
        ? withTeamMarkers(cur.body, change.replace.trim())
        : placeholder
          ? (change.append ?? "").trim()
          : `${cur.body}\n\n${(change.append ?? "").trim()}`;
    if (marked && !cur.body.includes(LAST_MARK)) cur.body = `${LAST_MARK}\n${cur.body}`;
  }
  const head = parsed.preamble ? `${parsed.preamble}\n\n` : "";
  return keepMarkedLast(head + renderSections(parsed.sections));
}

/**
 * The block of a branch template (e.g. "Release metadata" of `pull_request_template/branches/staging.md`) stays the last part
 * of a PR description, below every result aihub or the agent adds later. Each of its sections carries this invisible marker.
 */
export const LAST_MARK = "<!-- aihub: this block stays last -->";

const unmark = (body: string) => body.split(LAST_MARK).join("").trim();

/** Marks the sections with these headings as the block that stays last, and moves them to the end. */
export function markLast(description: string, headings: string[]): string {
  const parsed = parseSections(description);
  const isBlock = (h: string) => headings.some((b) => normHeading(b) === normHeading(h) || headingsMatch(b, h));
  if (!parsed.sections.some((s) => isBlock(s.heading))) return keepMarkedLast(description);
  const sections = parsed.sections.map((s) => (isBlock(s.heading) ? { ...s, body: `${LAST_MARK}\n${unmark(s.body)}`.trim() } : s));
  const head = parsed.preamble ? `${parsed.preamble}\n\n` : "";
  return keepMarkedLast(head + renderSections(sections));
}

/** The marked sections go to the end, in their order; nothing marked: unchanged. */
export function keepMarkedLast(description: string): string {
  if (!description.includes(LAST_MARK)) return description;
  const parsed = parseSections(description);
  const marked = parsed.sections.filter((s) => s.body.includes(LAST_MARK));
  if (!marked.length) return description;
  const rest = parsed.sections.filter((s) => !s.body.includes(LAST_MARK));
  const head = parsed.preamble ? `${parsed.preamble}\n\n` : "";
  return head + renderSections([...rest, ...marked]);
}

/** Merge sections of `patch` into `description` (matching headings replace, new ones append). */
export function mergeSections(description: string, patch: string): string {
  const p = parseSections(patch);
  if (p.sections.length === 0) return patch.trim() + "\n";
  let out = description;
  const have = parseSections(description).sections;
  for (const s of p.sections) {
    // story link, commit list and related PRs belong to the CLI: a body written from the bare template must not wipe them
    if (codeKindOf(s.heading) && have.some((h) => headingsMatch(h.heading, s.heading))) continue;
    out = editSection(out, s.heading, { replace: s.body });
  }
  return out;
}
