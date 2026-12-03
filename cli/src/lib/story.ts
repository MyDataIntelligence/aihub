import type { AdoClient } from "./ado.js";
import { repoClient, type Ctx } from "./context.js";
import { AihubError } from "./errors.js";
import { compose, DEFAULT_EMPTY, emptyFor, headingsMatch, normHeading, parseSections, renderSections, type Section } from "./templates.js";
import { DEFAULT_LAYOUT, typeLayout, type FieldLayout } from "./fieldLayout.js";
import { loadTeam, readUtf8, type TeamConfig } from "./team.js";
import { findTypeTemplate, knownType } from "./workItemType.js";
import { findWorkItemTemplate, localTemplate, type FoundTemplate } from "./workItemTemplate.js";

export const DEFAULT_STORY_TEMPLATE = `## Description
As a <role>, I want <goal>, so that <benefit>.

## Acceptance criteria
- [ ] <observable result 1>

## Technical notes
<constraints, affected components, open questions>

## Out of scope
<what this story deliberately does not do>
`;

/** heading -> field. team.yaml `sectionFields` first; unmapped headings live inside the type's main text field (Description, or ReproSteps for a Bug) under their own `##` heading. */
export function fieldFor(team: TeamConfig, heading: string, layout: FieldLayout = DEFAULT_LAYOUT): string {
  for (const [h, f] of Object.entries(team.workItems?.sectionFields ?? {})) if (headingsMatch(h, heading)) return f;
  return normHeading(heading) === "acceptancecriteria" ? layout.acceptance : layout.primary;
}

export function isPrimaryDescription(heading: string) {
  return normHeading(heading) === "description";
}

// ---- html <-> markdown ----------------------------------------------------

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** A line with its markdown links ([text](https://...)) as real links, everything else escaped. Only http(s) addresses. */
function inline(line: string): string {
  let out = "";
  let at = 0;
  for (const m of line.matchAll(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g)) {
    const i = m.index ?? 0;
    out += esc(line.slice(at, i)) + `<a href="${esc(m[2]).replace(/"/g, "%22")}">${esc(m[1])}</a>`;
    at = i + m[0].length;
  }
  return out + esc(line.slice(at));
}

export function mdToHtml(md: string): string {
  const out: string[] = [];
  let list = false;
  let para: string[] = [];
  const flush = () => {
    if (para.length) out.push(`<p>${para.map(inline).join("<br>")}</p>`);
    para = [];
  };
  const closeList = () => {
    if (list) out.push("</ul>");
    list = false;
  };
  for (const raw of md.replace(/\r\n/g, "\n").split("\n")) {
    const line = raw.trimEnd();
    let m: RegExpExecArray | null;
    if ((m = /^#{2,6}\s+(.*)$/.exec(line))) {
      flush();
      closeList();
      out.push(`<h2>${esc(m[1])}</h2>`);
    } else if ((m = /^\s*[-*]\s+(.*)$/.exec(line))) {
      flush();
      if (!list) out.push("<ul>");
      list = true;
      out.push(`<li>${inline(m[1])}</li>`);
    } else if (line.trim() === "") {
      flush();
      closeList();
    } else {
      closeList();
      para.push(line);
    }
  }
  flush();
  closeList();
  return out.join("");
}

export function htmlToMd(html: string): string {
  return html
    .replace(/<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/gi, "\n\n## $1\n\n")
    .replace(/<li[^>]*>/gi, "\n- ")
    // a link back to markdown (the entities of its address are undone below, with the rest)
    .replace(/<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, text: string) => `[${text.replace(/<[^>]+>/g, "")}](${href})`)
    .replace(/<\/(p|div|ul|ol)>|<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// ---- sections <-> fields --------------------------------------------------

export function sectionsToFields(team: TeamConfig, sections: Section[], layout: FieldLayout = DEFAULT_LAYOUT): Record<string, string> {
  const out: Record<string, string> = {};
  let desc = "";
  for (const s of sections) {
    const f = fieldFor(team, s.heading, layout);
    if (f !== layout.primary) {
      out[f] = mdToHtml(s.body);
      continue;
    }
    desc += isPrimaryDescription(s.heading) ? `${s.body}\n\n` : `## ${s.heading}\n\n${s.body}\n\n`;
  }
  if (desc.trim() || sections.some((s) => fieldFor(team, s.heading, layout) === layout.primary)) out[layout.primary] = mdToHtml(desc.trim());
  return out;
}

export function fieldsToSections(team: TeamConfig, fields: Record<string, any>, templateHeadings: string[], layout: FieldLayout = DEFAULT_LAYOUT): Section[] {
  const descMd = htmlToMd(String(fields[layout.primary] ?? ""));
  const parsed = parseSections(descMd);
  const sections: Section[] = [];
  const used = new Set<string>();
  const pushed = (h: string) => sections.some((s) => normHeading(s.heading) === normHeading(h));
  const take = (heading: string): string => {
    const f = fieldFor(team, heading, layout);
    if (f !== layout.primary) return htmlToMd(String(fields[f] ?? ""));
    if (isPrimaryDescription(heading)) return parsed.preamble;
    const hit = parsed.sections.find((s) => headingsMatch(s.heading, heading));
    if (hit) used.add(hit.heading);
    return hit?.body ?? "";
  };
  for (const h of templateHeadings) sections.push({ heading: h, body: take(h) });
  for (const s of parsed.sections) if (!used.has(s.heading) && !pushed(s.heading)) sections.push(s);
  return sections;
}

/** Main-field text before the first `##` heading when no template heading holds it (a story written by hand). */
export function currentText(team: TeamConfig, fields: Record<string, any>, templateHeadings: string[], layout: FieldLayout = DEFAULT_LAYOUT): string {
  if (templateHeadings.some((h) => isPrimaryDescription(h) && fieldFor(team, h, layout) === layout.primary)) return "";
  return parseSections(htmlToMd(String(fields[layout.primary] ?? ""))).preamble.trim();
}

const STORY_TEMPLATE_FILE = "story-template.md";
const storyTypeOf = (team: TeamConfig) => team.workItems?.storyType ?? "User Story";

/** The story template from the repository (team.yaml path, then the standard files), else the built-in one. No network. */
export function loadStoryTemplate(root: string, team: TeamConfig): string {
  return localTemplate(root, team.workItems?.storyTemplate, STORY_TEMPLATE_FILE)?.text ?? DEFAULT_STORY_TEMPLATE;
}

/** The story template in the fixed order, with its source: team.yaml path, repository files, the team's Azure DevOps template, built-in. */
export function findStoryTemplate(root: string, client: AdoClient | undefined, team: TeamConfig, refresh = false): Promise<FoundTemplate> {
  return findWorkItemTemplate({ root, client, team, refresh, type: storyTypeOf(team), configured: team.workItems?.storyTemplate, fileName: STORY_TEMPLATE_FILE, builtIn: DEFAULT_STORY_TEMPLATE });
}

const emptyOf = (team: TeamConfig) => emptyFor(team, team.workItems?.emptySection);

export function isGap(body: string, empty: string): boolean {
  const t = body.replace(/<!--[\s\S]*?-->/g, "").trim();
  if (!t || normHeading(t) === normHeading(empty)) return true;
  return t.split("\n").every((l) => /^(?:[-*]\s*(?:\[.\]\s*)?)?<[^>]+>\s*$/.test(l.trim()) || l.trim() === "");
}

// ---- ADO ------------------------------------------------------------------

export interface Story {
  id: number;
  type: string;
  state: string;
  title: string;
  parent?: number;
  url: string;
  fields: Record<string, any>;
}

export async function getStory(client: AdoClient, id: number): Promise<Story> {
  return storyOf(client, id, await client.get<{ id: number; fields: Record<string, any>; relations?: { rel: string; url: string }[] }>(`wit/workitems/${id}`, { $expand: "relations" }));
}

/** The story from a work item read with its relations (`wit/workitems/<id>?$expand=relations`). */
export function storyOf(client: AdoClient, id: number, r: { id?: number; fields: Record<string, any>; relations?: { rel: string; url: string }[] }): Story {
  const parentRel = (r.relations ?? []).find((x) => x.rel === "System.LinkTypes.Hierarchy-Reverse");
  const parent = parentRel ? Number(/(\d+)$/.exec(parentRel.url)?.[1]) : undefined;
  return {
    id: r.id ?? id,
    type: r.fields["System.WorkItemType"] ?? "",
    state: r.fields["System.State"] ?? "",
    title: r.fields["System.Title"] ?? "",
    parent,
    url: client.workItemUrl(id),
    fields: r.fields,
  };
}

function templateHeadings(tpl: string): string[] {
  return parseSections(tpl).sections.map((s) => s.heading);
}

/** The template and the field layout of a work item by its type: Bug/Task use their own template, everything else the story template. */
async function forType(root: string, client: AdoClient, team: TeamConfig, type: string, refresh = false): Promise<{ found: FoundTemplate; layout: FieldLayout }> {
  const own = type && type.toLowerCase() !== storyTypeOf(team).toLowerCase() ? knownType(team, type) : undefined;
  const found = own ? await findTypeTemplate(root, client, team, own, refresh) : await findStoryTemplate(root, client, team, refresh);
  return { found, layout: await typeLayout(root, client, type || storyTypeOf(team)) };
}

/** "Story" for the story type, otherwise the type itself ("Bug 123 refined"). */
const labelOf = (team: TeamConfig, type: string) => (!type || type.toLowerCase() === storyTypeOf(team).toLowerCase() ? "Story" : type);

export async function storyShow(ctx: Ctx, o: { id: number; json?: boolean; refreshTemplate?: boolean }): Promise<string> {
  const { root, client } = repoClient(ctx);
  const team = loadTeam(root);
  const s = await getStory(client, o.id);
  const { found, layout } = await forType(root, client, team, s.type, o.refreshTemplate);
  const heads = templateHeadings(found.text);
  const sections = fieldsToSections(team, s.fields, heads, layout);
  const current = currentText(team, s.fields, heads, layout);
  if (o.json) return JSON.stringify({ id: s.id, type: s.type, state: s.state, title: s.title, parent: s.parent, url: s.url, sections, ...(current ? { currentText: current } : {}) });
  const head = `${labelOf(team, s.type)} ${s.id} [${s.type}, ${s.state}] ${s.title}\n${s.url}${s.parent ? `\nparent: ${s.parent}` : ""}`;
  // text outside the template headings would hide behind "(empty)" sections, yet it holds the only facts there are
  const text = current ? `\n\nCurrent text (not in template form; use it as the facts for the sections):\n${current}` : "";
  return `${head}${text}\n\n${renderSections(sections.map((x) => ({ heading: x.heading, body: x.body || "(empty)" })))}`.trimEnd();
}

export async function storyCreate(ctx: Ctx, o: { title?: string; bodyFile?: string; parent?: number; type?: string; json?: boolean; refreshTemplate?: boolean; project?: string }): Promise<string> {
  if (!o.title) throw new AihubError("aihub story create needs --title");
  if (!o.bodyFile) throw new AihubError("aihub story create needs --body-file <file.md>");
  const { root, client: here } = repoClient(ctx);
  // the team's stories may live in another project of the organisation than the repository (--project, team.yaml workItems.project)
  const client = o.project && o.project.toLowerCase() !== here.remote.project.toLowerCase() ? here.forProject(o.project) : here;
  const team = loadTeam(root);
  const found = await findStoryTemplate(root, client, team, o.refreshTemplate);
  const composed = compose({ template: found.text, body: readUtf8(o.bodyFile), code: {}, emptyText: emptyOf(team) });
  const type = o.type ?? storyTypeOf(team);
  const fields = sectionsToFields(team, parseSections(composed.text).sections, await typeLayout(root, client, type));
  const wi = team.workItems ?? {};
  const ops: unknown[] = [{ op: "add", path: "/fields/System.Title", value: o.title }];
  for (const [f, v] of Object.entries(fields)) ops.push({ op: "add", path: `/fields/${f}`, value: v });
  // an area or iteration path starts with its project: one of another project is left out (the project's default applies)
  const inProject = (path: string) => path.split("\\")[0].toLowerCase() === client.remote.project.toLowerCase();
  if (wi.areaPath && inProject(wi.areaPath)) ops.push({ op: "add", path: "/fields/System.AreaPath", value: wi.areaPath });
  if (wi.iterationPath && inProject(wi.iterationPath)) ops.push({ op: "add", path: "/fields/System.IterationPath", value: wi.iterationPath });
  if (wi.tags?.length) ops.push({ op: "add", path: "/fields/System.Tags", value: wi.tags.join("; ") });
  if (o.parent) {
    ops.push({
      op: "add",
      path: "/relations/-",
      value: { rel: "System.LinkTypes.Hierarchy-Reverse", url: `${client.remote.orgUrl}/_apis/wit/workItems/${o.parent}` },
    });
  }
  const created = await client.jsonPatch<{ id: number }>("POST", `wit/workitems/$${encodeURIComponent(type)}`, ops);
  const url = client.workItemUrl(created.id);
  const by = (k: string) => composed.filled.filter((f) => f.by === k).map((f) => f.heading);
  const empties = by("empty");
  return o.json
    ? JSON.stringify({ id: created.id, url, type, emptySections: empties, template: found.source })
    : `Story ${created.id} created: ${url}${empties.length ? ` (${emptyOf(team)}: ${empties.join(", ")})` : ""}; template: ${found.source}`;
}

export async function storyRefine(ctx: Ctx, o: { id: number; bodyFile?: string; json?: boolean; refreshTemplate?: boolean }): Promise<string> {
  const { root, client } = repoClient(ctx);
  const team = loadTeam(root);
  const empty = emptyOf(team);
  const s = await getStory(client, o.id);
  const { found, layout } = await forType(root, client, team, s.type, o.refreshTemplate);
  const label = labelOf(team, s.type);
  const heads = templateHeadings(found.text);
  const current = fieldsToSections(team, s.fields, heads, layout);

  if (!o.bodyFile) {
    const gaps = current.filter((x) => isGap(x.body, empty)).map((x) => x.heading);
    if (o.json) return JSON.stringify({ id: s.id, type: s.type, title: s.title, gaps, template: found.source });
    return gaps.length
      ? `${label} ${s.id} '${s.title}': ${gaps.length} gap(s): ${gaps.join(", ")}; template: ${found.source}\n(no changes written; pass --body-file with the missing sections to update)`
      : `${label} ${s.id} '${s.title}': no gaps; all template sections are filled; template: ${found.source}`;
  }

  const patch = parseSections(readUtf8(o.bodyFile));
  if (!patch.sections.length) throw new AihubError("the body file has no '## ' sections; write one section per template heading");
  const merged = current.map((x) => ({ ...x }));
  // text written outside the template headings (a hand-written Description or Repro steps) is kept as the opening text, never overwritten
  const kept = currentText(team, s.fields, heads, layout);
  if (kept && fieldFor(team, "Description", layout) === layout.primary) merged.unshift({ heading: "Description", body: kept });
  const changed: string[] = [];
  for (const p of patch.sections) {
    const hit = merged.find((m) => headingsMatch(m.heading, p.heading));
    if (hit) hit.body = p.body;
    else merged.push({ heading: p.heading, body: p.body });
    changed.push(hit?.heading ?? p.heading);
  }
  const fields = sectionsToFields(team, merged.map((m) => ({ heading: m.heading, body: m.body.trim() ? m.body : empty })), layout);
  const ops: unknown[] = Object.entries(fields)
    .filter(([f, v]) => v !== (s.fields[f] ?? "") && v !== "")
    .map(([f, v]) => ({ op: "add", path: `/fields/${f}`, value: v }));
  ops.push({ op: "add", path: "/fields/System.History", value: `Refined with aihub: ${changed.join(", ")}` });
  await client.jsonPatch("PATCH", `wit/workitems/${o.id}`, ops);
  return o.json ? JSON.stringify({ id: o.id, type: s.type, url: s.url, changed, template: found.source }) : `${label} ${o.id} refined: ${s.url} (${changed.join(", ")}); template: ${found.source}`;
}
