import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { configHome } from "./configHome.js";
import type { Ctx } from "./context.js";
import { AihubError } from "./errors.js";
import { renderSections, parseSections, headingsMatch } from "./templates.js";

/**
 * Commands that only need Azure DevOps (story show, refine, create, template; workitem state) must not need a git
 * repository: a colleague runs them from any folder. Without a clone the organisation comes from --org, AIHUB_ADO_ORG or
 * the last one used; the project from --project, the saved choice, or the work item itself (one organisation-wide read).
 * The team template is then the team's Azure DevOps template or the built-in one.
 */

/** Errors that mean "this folder is not a clone of an Azure DevOps repository" (then the command works without one). */
export function isNoRepo(e: unknown): boolean {
  return /not a git repository|show-toplevel|is not an Azure DevOps remote|no remote|remote 'origin'|No such remote/i.test(String((e as Error)?.message ?? e));
}

export interface NoRepoOpts {
  org?: string;
  project?: string;
}

const hint = "run it from a clone of a repository of the project, or pass --org <organisation> --project <project> (or set AIHUB_ADO_ORG)";

/** The story-browser context for one item (its own project) or for a project; a clear message when neither is known. */
export async function noRepoStories(ctx: Ctx, o: NoRepoOpts, id?: number) {
  const core = await import("./stories/core.js");
  let s;
  try {
    s = core.storiesOf(ctx, { org: o.org, project: o.project }, !id);
  } catch (e) {
    const what = /organisation/i.test((e as Error).message) ? "which Azure DevOps organisation and project?" : "which project?";
    throw new AihubError(`${what} ${hint}`);
  }
  if (id) s = await core.storiesForItem(ctx, s, id);
  if (!s.project) throw new AihubError(`which project? ${hint}`);
  return s;
}

const labelOf = (story: string, type: string) => (!type || type.toLowerCase() === story.toLowerCase() ? "Story" : type);

export async function storyShowNoRepo(ctx: Ctx, o: NoRepoOpts & { id: number; json?: boolean; askedProject?: string }): Promise<string> {
  const s = await noRepoStories(ctx, o, o.id);
  // an id is unique in the organisation: the item is shown from its own project; say so when --project named another
  if (o.askedProject && o.askedProject.toLowerCase() !== s.project.toLowerCase()) ctx.err(`note: work item ${o.id} is in project ${s.project}, not ${o.askedProject}; shown from ${s.project}`);
  const { readItem } = await import("./stories/read.js");
  const core = await import("./stories/core.js");
  const item = await readItem(s, o.id, await core.me(s));
  const sections = item.sections.map((x) => ({ heading: x.heading, body: x.markdown }));
  if (o.json) return JSON.stringify({ id: item.id, type: item.type, state: item.state, title: item.title, parent: item.parentItem?.id, url: item.url, project: s.project, sections, template: item.template });
  const head = `${labelOf(await core.storyTypeOf(s), item.type)} ${item.id} [${item.type}, ${item.state}] ${item.title}\n${item.url}${item.parentItem ? `\nparent: ${item.parentItem.id}` : ""}`;
  return `${head}\n\n${renderSections(sections.map((x) => ({ heading: x.heading, body: x.body || "(empty)" })))}`.trimEnd();
}

export async function storyRefineNoRepo(ctx: Ctx, o: NoRepoOpts & { id: number; body?: string; json?: boolean }): Promise<string> {
  const s = await noRepoStories(ctx, o, o.id);
  const { readItem } = await import("./stories/read.js");
  const core = await import("./stories/core.js");
  const { isGap } = await import("./story.js");
  const { DEFAULT_EMPTY } = await import("./templates.js");
  const item = await readItem(s, o.id, await core.me(s));
  const label = labelOf(await core.storyTypeOf(s), item.type);
  if (o.body === undefined) {
    const gaps = item.sections.filter((x) => isGap(x.markdown, DEFAULT_EMPTY)).map((x) => x.heading);
    if (o.json) return JSON.stringify({ id: item.id, type: item.type, title: item.title, gaps, template: item.template });
    return gaps.length ? `${label} ${item.id} '${item.title}': ${gaps.length} gap(s): ${gaps.join(", ")}; template: ${item.template}\n(no changes written; pass --body-file with the missing sections to update)` : `${label} ${item.id} '${item.title}': no gaps; template: ${item.template}`;
  }
  const patch = parseSections(o.body).sections;
  if (!patch.length) throw new AihubError("the body file has no '## ' sections; write one section per template heading");
  const { storyEdit } = await import("./stories/write.js");
  const r = await storyEdit(s, { id: o.id, rev: item.rev, sections: o.body });
  if (r.status === "conflict") throw new AihubError(`${label} ${o.id} was changed by someone else just now (rev ${r.rev}); nothing written, run it again`);
  const changed = patch.map((p) => item.sections.find((x) => headingsMatch(x.heading, p.heading))?.heading ?? p.heading);
  return o.json ? JSON.stringify({ id: o.id, type: item.type, url: item.url, changed, template: item.template }) : `${label} ${o.id} refined: ${item.url} (${changed.join(", ")}); template: ${item.template}`;
}

export async function storyCreateNoRepo(ctx: Ctx, o: NoRepoOpts & { title: string; body: string; parent?: number; type?: string; json?: boolean }): Promise<string> {
  const s = await noRepoStories(ctx, o);
  const { storyNew } = await import("./stories/write.js");
  const r = await storyNew(s, { type: o.type, title: o.title, sections: o.body, parent: o.parent });
  return o.json ? JSON.stringify({ id: r.id, url: r.url, type: r.type, template: r.template }) : `Story ${r.id} created: ${r.url}; template: ${r.template}`;
}

/** Where a story draft (or a refinement) is written: aihub's own stories folder, never the repository's working folder. */
export function draftFile(ctx: Ctx, name: string): string {
  const base = (name || "story.md").replace(/[\\/:*?"<>|]+/g, "-");
  const dir = join(configHome(ctx.env), "stories", "drafts");
  mkdirSync(dir, { recursive: true });
  return join(dir, base);
}

export async function storyTemplateNoRepo(ctx: Ctx, o: NoRepoOpts & { json?: boolean }): Promise<string> {
  const s = await noRepoStories(ctx, o);
  const { templateOf } = await import("./stories/template.js");
  const core = await import("./stories/core.js");
  const t = await templateOf(s, await core.storyTypeOf(s));
  return o.json ? JSON.stringify({ template: t.source, kind: "no-repository", text: t.text }) : `template: ${t.source}\n\n${t.text.trimEnd()}`;
}
