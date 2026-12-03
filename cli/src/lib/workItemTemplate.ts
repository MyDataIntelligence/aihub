import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AdoClient } from "./ado.js";
import { aihubDir, ensureDir } from "./aihubDir.js";
import { ACCEPTANCE_FIELD, DEFAULT_LAYOUT, typeLayout, type FieldLayout } from "./fieldLayout.js";
import { readUtf8, type TeamConfig } from "./team.js";

/** Where a work item template lives in a team repository, in this order (after the path named in team.yaml). */
export const TEMPLATE_ASSET_DIRS = [".agents/skills/_shared/assets", "skills/_shared/assets"];

export interface FoundTemplate {
  text: string;
  /** For the one result line: a repo path, Azure DevOps "<name>", or built-in with the reason. */
  source: string;
  kind: "file" | "devops" | "built-in";
}

/** (a) the path in team.yaml, (b) the standard files of the repository. Undefined when neither exists. */
export function localTemplate(root: string, configured: string | undefined, fileName: string): FoundTemplate | undefined {
  const candidates = [configured, ...TEMPLATE_ASSET_DIRS.map((d) => `${d}/${fileName}`)].filter(Boolean) as string[];
  for (const c of candidates) {
    const p = join(root, c);
    if (existsSync(p)) return { text: readUtf8(p), source: c, kind: "file" };
  }
  return undefined;
}

const TTL_OK_MS = 24 * 60 * 60 * 1000;
const TTL_FAILED_MS = 10 * 60 * 1000;

type Cached = { at: number; ok: boolean; text?: string; name?: string; note?: string };

const cacheFile = (root: string) => aihubDir(root, "cache", "devops-templates.json");

function readCache(root: string): Record<string, Cached> {
  try {
    return JSON.parse(readFileSync(cacheFile(root), "utf8")) as Record<string, Cached>;
  } catch {
    return {};
  }
}

function writeCache(root: string, key: string, v: Cached): void {
  try {
    const f = cacheFile(root);
    ensureDir(dirname(f));
    writeFileSync(f, JSON.stringify({ ...readCache(root), [key]: v }), "utf8");
  } catch {
    /* a cache that cannot be written only costs a later call */
  }
}

const htmlToMarkdown = (html: string): string =>
  html
    .replace(/<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/gi, "\n\n## $1\n\n")
    .replace(/<li[^>]*>/gi, "\n- ")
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

/** The template's main text field (Description, or ReproSteps for a Bug) and acceptance criteria as markdown with `## ` sections; undefined without headings. */
export function devopsTemplateText(fields: Record<string, unknown>, layout: FieldLayout = DEFAULT_LAYOUT): string | undefined {
  const desc = htmlToMarkdown(String(fields[layout.primary] ?? ""));
  const ac = layout.acceptance === layout.primary ? "" : htmlToMarkdown(String(fields[ACCEPTANCE_FIELD] ?? ""));
  const text = [desc, ac && !/^##\s+acceptance/im.test(desc) ? `## Acceptance criteria\n\n${ac}` : ""].filter(Boolean).join("\n\n");
  return /^##\s+\S/m.test(text) ? `${text}\n` : undefined;
}

/**
 * (c) the work item template of the team in Azure DevOps for this type. Called only when (a) and (b) found nothing,
 * once per day per type (a failure once per ten minutes); no access or no network is skipped without a message.
 * Several templates: the one whose name contains the type or "story"; otherwise none is chosen and `note` says why.
 */
export async function devopsTemplate(root: string, client: AdoClient, team: TeamConfig, type: string, now = Date.now(), refresh = false): Promise<{ text?: string; name?: string; note?: string }> {
  const teamName = String((team.azureDevOps as { team?: string } | undefined)?.team ?? `${client.remote.project} Team`);
  const key = `${client.remote.org}/${client.remote.project}/${teamName}/${type}`;
  const hit = readCache(root)[key];
  // a found template is kept a day; "none found" and failures ten minutes, so a template added in Azure DevOps is seen soon
  if (!refresh && hit && now - hit.at < (hit.ok && hit.text ? TTL_OK_MS : TTL_FAILED_MS)) return { text: hit.text, name: hit.name, note: hit.note };
  // the same lookup already on its way (the item and its criteria are read side by side): its answer, not a second read
  const flight = `${root}|${key}`;
  const same = asking.get(flight);
  if (same) return same;
  const p = askDevops(root, client, teamName, key, type, now);
  asking.set(flight, p);
  try {
    return await p;
  } finally {
    asking.delete(flight);
  }
}

const asking = new Map<string, Promise<{ text?: string; name?: string; note?: string }>>();

async function askDevops(root: string, client: AdoClient, teamName: string, key: string, type: string, now: number): Promise<{ text?: string; name?: string; note?: string }> {
  const tc = client.forTeam(teamName);
  let result: Cached;
  try {
    const list = (await tc.get<{ value?: { id: string; name: string }[] }>("wit/templates", { workitemtypename: type })).value ?? [];
    const want = (n: string) => n.toLowerCase().includes(type.toLowerCase()) || /story/i.test(n);
    const pick = list.length === 1 ? list[0] : list.filter((t) => want(t.name)).length === 1 ? list.find((t) => want(t.name)) : undefined;
    if (!pick) {
      result = { at: now, ok: true, note: list.length ? `Azure DevOps has ${list.length} templates for ${type} and none is clearly the one: ${list.map((t) => t.name).join(", ")}` : undefined };
    } else {
      const t = await tc.get<{ fields?: Record<string, unknown> }>(`wit/templates/${encodeURIComponent(pick.id)}`);
      const text = devopsTemplateText(t.fields ?? {}, await typeLayout(root, client, type, now));
      result = text ? { at: now, ok: true, text, name: pick.name } : { at: now, ok: true, note: `Azure DevOps template "${pick.name}" has no ## headings in its text` };
    }
  } catch {
    result = { at: now, ok: false };
  }
  writeCache(root, key, result);
  return { text: result.text, name: result.name, note: result.note };
}

export interface FindOpts {
  root: string;
  client?: AdoClient;
  team: TeamConfig;
  type: string;
  configured?: string;
  fileName: string;
  builtIn: string;
  now?: number;
  /** Ask Azure DevOps again instead of using the cached answer (`--refresh-template`). */
  refresh?: boolean;
}

/** The fixed order: (a) team.yaml path, (b) repository files, (c) the team's Azure DevOps template, (d) built-in. */
export async function findWorkItemTemplate(o: FindOpts): Promise<FoundTemplate> {
  const local = localTemplate(o.root, o.configured, o.fileName);
  if (local) return local;
  const d = o.client ? await devopsTemplate(o.root, o.client, o.team, o.type, o.now, o.refresh) : {};
  if (d.text) return { text: d.text, source: `Azure DevOps "${d.name}"`, kind: "devops" };
  const why = d.note ?? "no team template found";
  const again = o.client && !o.refresh ? "; added one in Azure DevOps? run again with --refresh-template" : "";
  return { text: o.builtIn, source: `built-in (${why}; add ${TEMPLATE_ASSET_DIRS[0]}/${o.fileName} to use your own${again})`, kind: "built-in" };
}
