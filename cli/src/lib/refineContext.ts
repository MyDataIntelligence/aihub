import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cached, pool, TTL } from "./browse/core.js";
import { browsePipelines } from "./browse/pipelines.js";
import { crossRepoConfig } from "./crossRepo.js";
import { refinementsDir } from "./refinement.js";
import { F, statesOf, type Stories } from "./stories/core.js";
import { artifactLinks, repoNames } from "./stories/read.js";
import { htmlToMd } from "./story.js";
import { parseSections } from "./templates.js";
import { wikiSearch } from "./wiki/search.js";

/**
 * The context a refinement needs beyond the story itself, read in one go and kept small: the feature above the story (with
 * its acceptance criteria), the sister stories under that feature, the branches and pull requests linked to any of them,
 * how completed pull requests under the feature did it (repositories, folders, the kind of files, how it was tested), the
 * repositories this story probably touches, wiki pages and pipelines. Read-only, nothing leaves this PC; the text has a
 * fixed budget and says per part how much was left out (`--expand` gives the rest).
 */

export const CONTEXT_BUDGET = 7000;
/** A package read less than this ago is used again (the Refine page opens, the agent asks right after). */
export const CONTEXT_FRESH_MS = 2 * 60_000;
const MAX_FAMILY = 40;
const MAX_PRS = 12;
const AC = "Microsoft.VSTS.Common.AcceptanceCriteria";
const DESCRIPTION = "System.Description";

type Rel = { rel: string; url: string };
type RawItem = { id: number; fields?: Record<string, any>; relations?: Rel[] };
export type Progress = "new" | "running" | "done";

export interface CtxItem {
  id: number;
  type: string;
  title: string;
  state: string;
  progress: Progress;
  url: string;
  /** the first line of the description */
  goal: string;
  description: string;
  criteria: string[];
  tags: string[];
  assignedTo?: string;
  prs: number[];
  branches: { repo: string; branch: string }[];
}

export interface CtxPr {
  id: number;
  repo: string;
  project: string;
  title: string;
  /** open, draft, completed or abandoned */
  status: string;
  source: string;
  target: string;
  url: string;
  /** the stories of this feature it belongs to */
  stories: number[];
  /** link: an artifact link on the work item; mention: the pull request names the work item (#id, or its branch) */
  linkedBy: "link" | "mention";
  summary: string;
  /** the lines of its test section */
  tests: string[];
  files: string[];
  /** the kinds of files it changed, e.g. "job yaml + dbt model + test" */
  pattern: string;
  openThreads: { file?: string; text: string }[];
}

export interface RefineContext {
  schema: 1;
  storyId: number;
  readAt: string;
  story: CtxItem;
  feature?: CtxItem & { noCriteria: boolean };
  epic?: { id: number; title: string; state: string; url: string };
  siblings: CtxItem[];
  prs: CtxPr[];
  earlier: { repo: string; folders: string[]; pattern: string; tests: string[]; pr: number; story?: number }[];
  repos: { repo: string; paths: string[]; from: string[]; pipelines: { name: string; integrationTest: boolean }[] }[];
  /** files an open pull request of a sister story changes */
  inFlight: { repo: string; path: string; pr: number; story?: number }[];
  wiki: { title: string; url: string; line: string }[];
  /** what was not read or not kept, per part */
  omitted: Record<string, number>;
  /** a part that could not be read, in words */
  problems: string[];
}

// ---- small text helpers ----------------------------------------------------------------------------------------------

const one = (s: string) => s.replace(/\s+/g, " ").trim();
export const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, Math.max(0, n - 1)).trimEnd()}…` : s);
const idOfUrl = (u: string) => Number(/(\d+)$/.exec(u)?.[1] ?? 0);

/** The lines of a criteria text: list items when it has any, else its non-empty lines. */
export function criteriaLines(md: string): string[] {
  const lines = md.split("\n").map((l) => l.trim()).filter(Boolean).filter((l) => !/^#{1,6}\s/.test(l));
  const items = lines.filter((l) => /^([-*+]|\d+[.)])\s+/.test(l));
  return (items.length ? items : lines).map((l) => one(l.replace(/^([-*+]|\d+[.)])\s+/, "").replace(/^\[[ xX]?\]\s*/, ""))).filter(Boolean);
}

const CRITERIA_HEADING = /accept|criteri/i;
const TEST_HEADING = /\btest|getest|validat|verif|bewijs|evidence/i;
const SUMMARY_HEADING = /samenvatting|summary|resultaat|result|wat|what|context|doel|goal/i;

function itemOf(s: Stories, w: RawItem, progress: (type: string, state: string) => Progress, repoName: (id: string) => string): CtxItem {
  const f = w.fields ?? {};
  const md = htmlToMd(String(f[DESCRIPTION] ?? ""));
  const parsed = parseSections(md);
  const acField = htmlToMd(String(f[AC] ?? ""));
  const acSection = parsed.sections.find((x) => CRITERIA_HEADING.test(x.heading))?.body ?? "";
  const body = one([parsed.preamble, ...parsed.sections.filter((x) => !CRITERIA_HEADING.test(x.heading)).map((x) => x.body)].join(" "));
  const first = (parsed.preamble || parsed.sections.find((x) => x.body.trim())?.body || "").split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  const links = artifactLinks((w.relations ?? []) as any);
  const who = f[F.assignedTo];
  const type = String(f[F.type] ?? "");
  const state = String(f[F.state] ?? "");
  return {
    id: w.id,
    type,
    title: String(f[F.title] ?? ""),
    state,
    progress: progress(type, state),
    url: s.c.workItemUrl(w.id),
    goal: cut(one(first.replace(/^[-*]\s+/, "")), 160),
    description: cut(body, 1200),
    criteria: criteriaLines(acField || acSection),
    tags: String(f[F.tags] ?? "").split(";").map((t) => t.trim()).filter(Boolean),
    ...(who ? { assignedTo: typeof who === "string" ? who : String(who.displayName ?? "") } : {}),
    prs: [...new Set(links.prs.map((p) => p.id))],
    branches: links.branches.map((b) => ({ repo: repoName(b.repoId), branch: b.branch })),
  };
}

/** The kind of a changed file, generic (no team knowledge): what a reader would call it. */
export function kindOfFile(path: string): string {
  const p = path.toLowerCase();
  if (/(^|\/)(tests?|spec|__tests__|robot)(\/|$)|\.robot$|(^|[._/-])test[._-]|_test\.|\.test\.|\.spec\./.test(p)) return "test";
  if (/\.ya?ml$/.test(p)) return /(^|\/)(jobs?|pipelines?|workflows?|\.azuredevops|\.github|deploy)(\/|$)|pipeline|job/.test(p) ? "job yaml" : /(^|\/)models?\//.test(p) ? "dbt yaml" : "yaml";
  if (/\.sql$/.test(p)) return /(^|\/)(models?|snapshots|macros|seeds)\//.test(p) ? "dbt model" : "sql";
  if (/\.(ipynb)$|\.notebook\//.test(p)) return "notebook";
  if (/\.(md|mdx|rst|txt)$/.test(p)) return "docs";
  if (/\.py$/.test(p)) return "python";
  if (/\.(ts|tsx|js|jsx)$/.test(p)) return "script";
  if (/\.(json|toml|ini|cfg)$/.test(p)) return "config";
  return (/\.([a-z0-9]+)$/.exec(p)?.[1] ?? "file");
}

export const patternOf = (files: string[]): string => {
  const count = new Map<string, number>();
  for (const f of files) count.set(kindOfFile(f), (count.get(kindOfFile(f)) ?? 0) + 1);
  return [...count.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 4).map(([k]) => k).join(" + ");
};

/** The folder a file counts under: two levels deep (models/staging), the top folder for a shallow file, "." for the root. */
const folderOf = (path: string) => {
  const parts = path.split("/");
  return parts.length <= 1 ? "." : parts.slice(0, Math.min(2, parts.length - 1)).join("/");
};

/** Changed files grouped per folder, the folder with most files first. */
export function folders(files: string[]): { folder: string; files: number }[] {
  const m = new Map<string, number>();
  for (const f of files) m.set(folderOf(f), (m.get(folderOf(f)) ?? 0) + 1);
  return [...m.entries()].map(([folder, n]) => ({ folder, files: n })).sort((a, b) => b.files - a.files || a.folder.localeCompare(b.folder));
}

/** The summary and the test lines of a pull request description. */
export function readDescription(description: string): { summary: string; tests: string[] } {
  const p = parseSections(description.replace(/\r\n/g, "\n"));
  const text = (b: string) => one(b.replace(/<!--[\s\S]*?-->/g, "").replace(/^\s*[-*]\s+/gm, "").replace(/[*`]/g, "").replace(/\|/g, " "));
  const summarySection = p.sections.find((x) => SUMMARY_HEADING.test(x.heading) && !TEST_HEADING.test(x.heading) && x.body.trim());
  const summary = text(p.preamble) || text(summarySection?.body ?? "") || text(p.sections.find((x) => !TEST_HEADING.test(x.heading) && x.body.trim())?.body ?? "");
  const tests = p.sections
    .filter((x) => TEST_HEADING.test(x.heading))
    .flatMap((x) => x.body.split("\n"))
    .map((l) => l.trim())
    // a table's header and its ruler say nothing
    .filter((l, i, all) => l && !RULER.test(l) && !RULER.test(all[i + 1] ?? "") && !/^<!--/.test(l))
    .map((l) => one(l.replace(/^([-*+]|\d+[.)])\s+/, "").replace(/^\[[ xX]?\]\s*/, "").replace(/^\||\|$/g, "").replace(/\s*\|\s*/g, " | ")))
    .filter((l) => l.length > 3);
  return { summary: cut(summary, 400), tests: tests.slice(0, 8).map((t) => cut(t, 200)) };
}

const RULER = /^\|?\s*:?-{2,}/;
const INTEGRATION = /robot|integrati|e2e|end[-_ ]?to[-_ ]?end|acceptance|regressi/i;

// ---- reading it ----------------------------------------------------------------------------------------------------

async function itemsWithRelations(s: Stories, ids: number[]): Promise<RawItem[]> {
  const out: RawItem[] = [];
  for (let i = 0; i < ids.length; i += 200) {
    const r = await s.c.get<{ value?: RawItem[] }>("wit/workitems", { ids: ids.slice(i, i + 200).join(","), $expand: "relations", errorPolicy: "omit" });
    out.push(...(r.value ?? []).filter((w) => w && w.fields));
  }
  return out;
}

interface RawPr {
  pullRequestId: number;
  title?: string;
  description?: string;
  status?: string;
  isDraft?: boolean;
  sourceRefName?: string;
  targetRefName?: string;
  repository?: { id?: string; name?: string; project?: { name?: string } };
}
type PrCore = Omit<CtxPr, "stories" | "linkedBy">;
const short = (r: string | undefined) => (r ?? "").replace(/^refs\/heads\//, "");

/** One pull request with its changed files and its open review points: 3 requests, 4 when it is open. A completed one is kept 4 hours. */
async function readPr(s: Stories, id: number): Promise<PrCore> {
  const key = `refine-pr|${s.b.org}|${id}`;
  return (
    await cached(
      s.b,
      key,
      TTL.lists,
      async () => {
        const pr = await s.c.get<RawPr>(`git/pullrequests/${id}`);
        const repo = pr.repository?.name ?? "";
        const project = pr.repository?.project?.name ?? s.project;
        const rc = s.b.client.forProject(project).forRepo(repo);
        const base = `${rc.repoPath()}/pullrequests/${id}`;
        const status = pr.status === "active" ? (pr.isDraft ? "draft" : "open") : String(pr.status ?? "unknown");
        let files: string[] = [];
        try {
          const its = (await rc.get<{ value?: { id: number }[] }>(`${base}/iterations`)).value ?? [];
          const last = its.map((x) => x.id).sort((a, b) => b - a)[0];
          if (last) {
            const ch = await rc.get<{ changeEntries?: { item?: { path?: string; isFolder?: boolean } }[] }>(`${base}/iterations/${last}/changes`, { $top: 2000 });
            files = [...new Set((ch.changeEntries ?? []).filter((e) => e.item?.path && !e.item.isFolder).map((e) => e.item!.path!.replace(/^\//, "")))];
          }
        } catch {
          /* the files of this pull request cannot be read: it still counts, without files */
        }
        let openThreads: CtxPr["openThreads"] = [];
        if (pr.status === "active") {
          try {
            const th = (await rc.get<{ value?: { status?: string; isDeleted?: boolean; threadContext?: { filePath?: string } | null; comments?: { content?: string; commentType?: string }[] }[] }>(`${base}/threads`)).value ?? [];
            openThreads = th
              .filter((t) => !t.isDeleted && (t.status === "active" || t.status === "pending") && t.comments?.[0]?.commentType !== "system" && t.comments?.[0]?.content)
              .map((t) => ({ ...(t.threadContext?.filePath ? { file: t.threadContext.filePath.replace(/^\//, "") } : {}), text: cut(one(t.comments![0].content!), 200) }));
          } catch {
            /* no threads read */
          }
        }
        const d = readDescription(pr.description ?? "");
        return { id, repo, project, title: pr.title ?? "", status, source: short(pr.sourceRefName), target: short(pr.targetRefName), url: `${s.c.remote.orgUrl}/${encodeURIComponent(project)}/_git/${encodeURIComponent(repo)}/pullrequest/${id}`, summary: d.summary, tests: d.tests, files, pattern: patternOf(files), openThreads };
      },
      (p) => p.status === "completed" || p.status === "abandoned",
    )
  ).data;
}

/** Pull requests of the project that name one of the work items (`#12`, `AB#12`, a branch with the number) without a link on it: one request. */
async function mentions(s: Stories, ids: number[], known: Set<number>): Promise<Map<number, number[]>> {
  const out = new Map<number, number[]>();
  const r = await s.c.get<{ value?: RawPr[] }>("git/pullrequests", { "searchCriteria.status": "all", $top: 100 });
  for (const pr of r.value ?? []) {
    if (known.has(pr.pullRequestId)) continue;
    const text = `${pr.title ?? ""}\n${pr.description ?? ""}`;
    const branch = short(pr.sourceRefName);
    const hit = ids.filter((id) => new RegExp(`(^|[^\\w/])(AB)?#${id}(?!\\d)`, "i").test(text) || new RegExp(`(^|[/_-])${id}([/_-]|$)`).test(branch));
    if (hit.length) out.set(pr.pullRequestId, hit);
  }
  return out;
}

const fileOf = (env: NodeJS.ProcessEnv, storyId: number) => join(refinementsDir(env), `${storyId}.context.json`);

/** The package read last for this story (a local file, no request), or undefined. */
export function storedContext(env: NodeJS.ProcessEnv, storyId: number): RefineContext | undefined {
  try {
    const c = JSON.parse(readFileSync(fileOf(env, storyId), "utf8")) as RefineContext;
    return c?.schema === 1 && c.storyId === storyId ? c : undefined;
  } catch {
    return undefined;
  }
}

/** The package when it was read less than two minutes ago: used again without a request (the page opens, the agent asks right after). */
export function freshContext(env: NodeJS.ProcessEnv, storyId: number, now: number): RefineContext | undefined {
  const kept = storedContext(env, storyId);
  const at = kept ? Date.parse(kept.readAt) : Number.NaN;
  return kept && now >= at && now - at < CONTEXT_FRESH_MS ? kept : undefined;
}

function store(env: NodeJS.ProcessEnv, c: RefineContext): void {
  try {
    mkdirSync(refinementsDir(env), { recursive: true });
    const file = fileOf(env, c.storyId);
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(c), "utf8");
    renameSync(tmp, file);
  } catch {
    /* keeping it is a convenience: the answer still goes out */
  }
}

/**
 * The context package of a story. Used again when it was read less than two minutes ago (`refresh` reads anew). Work items
 * come in three requests (the story, its parent, the parent's children with the epic); each pull request in three or four.
 */
export async function refineContext(s: Stories, storyId: number, o: { refresh?: boolean } = {}): Promise<RefineContext> {
  const now = s.b.now();
  const kept = o.refresh || s.b.refresh ? undefined : freshContext(s.b.env, storyId, now);
  if (kept) return kept;

  const problems: string[] = [];
  const omitted: Record<string, number> = {};
  const why = (e: unknown) => String((e as Error)?.message ?? e).split("\n")[0].replace(/^aihub:\s*/, "");
  const raw = await s.c.get<RawItem>(`wit/workitems/${storyId}`, { $expand: "relations" });
  const parentId = (raw.relations ?? []).filter((x) => x.rel === "System.LinkTypes.Hierarchy-Reverse").map((x) => idOfUrl(x.url))[0];

  let rawFeature: RawItem | undefined;
  let rawEpic: RawItem | undefined;
  let rawSiblings: RawItem[] = [];
  if (parentId) {
    try {
      rawFeature = (await itemsWithRelations(s, [parentId]))[0];
      const rels = rawFeature?.relations ?? [];
      const epicId = rels.filter((x) => x.rel === "System.LinkTypes.Hierarchy-Reverse").map((x) => idOfUrl(x.url))[0];
      const all = rels.filter((x) => x.rel === "System.LinkTypes.Hierarchy-Forward").map((x) => idOfUrl(x.url)).filter((id) => id && id !== storyId);
      const childIds = all.slice(0, MAX_FAMILY);
      if (all.length > childIds.length) omitted.siblings = all.length - childIds.length;
      const more = childIds.length || epicId ? await itemsWithRelations(s, [...childIds, ...(epicId ? [epicId] : [])]) : [];
      rawEpic = more.find((w) => w.id === epicId);
      // tasks are the steps of a story, not sister stories
      rawSiblings = more.filter((w) => w.id !== epicId && !/^task$/i.test(String(w.fields?.[F.type] ?? "")));
    } catch (e) {
      problems.push(`the feature above the story could not be read (${why(e)})`);
    }
  }

  // state categories of the types in play (kept 4 hours); without them the state's own name decides
  const cats = new Map<string, { name: string; category: string }[]>();
  for (const t of new Set([raw, rawFeature, ...rawSiblings].filter(Boolean).map((w) => String(w!.fields?.[F.type] ?? "")))) {
    if (t) cats.set(t.toLowerCase(), await statesOf(s, t).catch(() => []));
  }
  const progress = (type: string, state: string): Progress => {
    const c = cats.get(type.toLowerCase())?.find((x) => x.name.toLowerCase() === state.toLowerCase())?.category;
    if (c) return c === "Completed" || c === "Resolved" || c === "Removed" ? "done" : c === "Proposed" ? "new" : "running";
    return /^(closed|done|resolved|completed|removed|afgerond|gesloten|klaar)$/i.test(state) ? "done" : /^(new|to ?do|proposed|nieuw|backlog)$/i.test(state) ? "new" : "running";
  };

  const hasLinks = [raw, rawFeature, ...rawSiblings].some((w) => (w?.relations ?? []).some((x) => x.rel === "ArtifactLink"));
  const names = hasLinks ? await repoNames(s).catch(() => ({}) as Record<string, { name: string; project: string }>) : {};
  const repoName = (id: string) => names[id]?.name ?? id;
  const story = itemOf(s, raw, progress, repoName);
  const feature = rawFeature ? itemOf(s, rawFeature, progress, repoName) : undefined;
  const siblings = rawSiblings.map((w) => itemOf(s, w, progress, repoName));
  const family = [story, ...siblings, ...(feature ? [feature] : [])];

  // ---- pull requests: linked, plus the ones that only name a work item
  const owners = new Map<number, { stories: Set<number>; linkedBy: "link" | "mention" }>();
  for (const it of family) for (const id of it.prs) (owners.get(id) ?? owners.set(id, { stories: new Set(), linkedBy: "link" }).get(id)!).stories.add(it.id);
  try {
    for (const [id, ids] of await mentions(s, family.map((x) => x.id), new Set(owners.keys()))) owners.set(id, { stories: new Set(ids), linkedBy: "mention" });
  } catch (e) {
    problems.push(`pull requests that only name a work item were not searched (${why(e)})`);
  }
  // the story's own first, then the newest
  const rank = (id: number) => (owners.get(id)!.stories.has(storyId) ? 0 : 1);
  const order = [...owners.keys()].sort((a, b) => rank(a) - rank(b) || b - a);
  if (order.length > MAX_PRS) omitted.prs = order.length - MAX_PRS;
  const prs = (
    await pool(order.slice(0, MAX_PRS), 4, async (id): Promise<CtxPr | undefined> => {
      try {
        const o2 = owners.get(id)!;
        return { ...(await readPr(s, id)), stories: [...o2.stories].sort((a, b) => a - b), linkedBy: o2.linkedBy };
      } catch {
        omitted.unreadablePrs = (omitted.unreadablePrs ?? 0) + 1;
        return undefined;
      }
    })
  ).filter((p): p is CtxPr => !!p);
  for (const it of family) for (const p of prs) if (p.linkedBy === "mention" && p.stories.includes(it.id) && !it.prs.includes(p.id)) it.prs.push(p.id);

  // ---- how it was done before, and where this story probably lands
  const sisterOf = (p: CtxPr) => p.stories.find((id) => id !== storyId && id !== feature?.id) ?? p.stories.find((id) => id !== storyId);
  const done = prs.filter((p) => p.status === "completed" && !p.stories.every((id) => id === storyId));
  const earlier = [...done].sort((a, b) => a.id - b.id).map((p) => ({ repo: p.repo, folders: folders(p.files).slice(0, 4).map((x) => x.folder), pattern: p.pattern, tests: p.tests.slice(0, 3), pr: p.id, ...(sisterOf(p) ? { story: sisterOf(p)! } : {}) }));

  const byRepo = new Map<string, { paths: Map<string, number>; from: Set<string> }>();
  const at = (repo: string) => byRepo.get(repo) ?? byRepo.set(repo, { paths: new Map(), from: new Set() }).get(repo)!;
  for (const p of prs.filter((x) => x.status !== "abandoned")) {
    if (!p.repo) continue;
    const r = at(p.repo);
    r.from.add(`PR !${p.id}`);
    for (const f of folders(p.files)) r.paths.set(f.folder, (r.paths.get(f.folder) ?? 0) + f.files);
  }
  for (const b of story.branches) at(b.repo).from.add(`branch ${b.branch}`);
  // what the team wrote down about its repositories: a path map says which folders of one repository land in another
  for (const [repo, maps] of Object.entries(crossRepoConfig(s.teamCfg).pathMaps ?? {})) {
    if (![...byRepo.keys()].some((k) => k.toLowerCase() === repo.toLowerCase())) continue;
    const r = at([...byRepo.keys()].find((k) => k.toLowerCase() === repo.toLowerCase())!);
    for (const m of maps ?? []) if (m.to && !r.paths.has(m.to)) (r.paths.set(m.to, 0), r.from.add("team.yaml crossRepo"));
  }
  let pipelines: { name: string; repo: string | null; yamlPath: string | null }[] = [];
  if (byRepo.size) {
    try {
      const projects = new Set([s.project, ...prs.map((p) => p.project).filter(Boolean)]);
      for (const project of projects) pipelines.push(...(await browsePipelines(s.b, project)).pipelines.filter((p) => !p.isDraft));
    } catch (e) {
      problems.push(`the pipelines were not read (${why(e)})`);
    }
  }
  const testRepo = crossRepoConfig(s.teamCfg).testTarget?.repo?.toLowerCase();
  const repos = [...byRepo.entries()]
    .map(([repo, r]) => ({
      repo,
      paths: [...r.paths.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([p]) => p),
      from: [...r.from],
      pipelines: pipelines.filter((p) => p.repo?.toLowerCase() === repo.toLowerCase()).map((p) => ({ name: p.name, integrationTest: INTEGRATION.test(`${p.name} ${p.yamlPath ?? ""}`) || repo.toLowerCase() === testRepo })),
    }))
    .sort((a, b) => b.from.length - a.from.length || a.repo.localeCompare(b.repo));

  const inFlight = prs
    .filter((p) => (p.status === "open" || p.status === "draft") && !p.stories.every((id) => id === storyId))
    .flatMap((p) => p.files.map((path) => ({ repo: p.repo, path, pr: p.id, ...(sisterOf(p) ? { story: sisterOf(p)! } : {}) })));

  // ---- wiki pages that name the feature (or the story when it has no feature): one search
  let wiki: RefineContext["wiki"] = [];
  const words = one((feature ?? story).title.replace(/[^\p{L}\p{N} ]+/gu, " "));
  if (words) {
    try {
      const found = (await cached(s.b, `refine-wiki|${s.b.org}|${s.project}|${words.toLowerCase()}`, 10 * 60_000, () => wikiSearch(s.b, { text: words, project: s.project, top: 8 }))).data;
      wiki = found.results.map((r) => ({
        title: r.title,
        url: `${s.c.remote.orgUrl}/${encodeURIComponent(r.project)}/_wiki/wikis/${encodeURIComponent(r.wiki.name)}?pagePath=${encodeURIComponent(r.path)}`,
        line: cut(one(r.hits[0]?.text ?? ""), 140),
      }));
    } catch (e) {
      problems.push(`the wiki was not searched (${why(e)})`);
    }
  }

  const c: RefineContext = {
    schema: 1,
    storyId,
    readAt: new Date(now).toISOString(),
    story,
    ...(feature ? { feature: { ...feature, noCriteria: !feature.criteria.length } } : {}),
    ...(rawEpic ? { epic: { id: rawEpic.id, title: String(rawEpic.fields?.[F.title] ?? ""), state: String(rawEpic.fields?.[F.state] ?? ""), url: s.c.workItemUrl(rawEpic.id) } } : {}),
    siblings,
    prs,
    earlier,
    repos,
    inFlight,
    wiki,
    omitted,
    problems,
  };
  store(s.b.env, c);
  return c;
}

// ---- the text, within a budget -----------------------------------------------------------------------------------------

export const NO_FEATURE_CRITERIA = "feature has no criteria";

interface Caps {
  description: number;
  featureCriteria: number;
  siblings: number;
  siblingCriteria: number;
  prs: number;
  folders: number;
  tests: number;
  threads: number;
  earlier: number;
  inFlight: number;
  wiki: number;
  line: number;
}
const LEVELS: Caps[] = [
  { description: 400, featureCriteria: 12, siblings: 8, siblingCriteria: 3, prs: 8, folders: 4, tests: 3, threads: 3, earlier: 6, inFlight: 8, wiki: 5, line: 200 },
  { description: 250, featureCriteria: 10, siblings: 6, siblingCriteria: 2, prs: 6, folders: 3, tests: 2, threads: 2, earlier: 4, inFlight: 6, wiki: 3, line: 160 },
  { description: 150, featureCriteria: 8, siblings: 4, siblingCriteria: 1, prs: 4, folders: 2, tests: 1, threads: 1, earlier: 3, inFlight: 4, wiki: 2, line: 120 },
  { description: 100, featureCriteria: 6, siblings: 3, siblingCriteria: 0, prs: 3, folders: 2, tests: 1, threads: 1, earlier: 2, inFlight: 2, wiki: 1, line: 90 },
];

const more = (n: number, what: string) => (n > 0 ? [`  (+${n} more ${what})`] : []);
const stateOf = (it: { state: string; progress?: Progress }) => it.state || it.progress || "";

function render(c: RefineContext, k: Caps): string {
  const L: string[] = [];
  const id = c.storyId;
  L.push(`Context of story ${id} "${cut(c.story.title, 120)}" [${c.story.type}, ${stateOf(c.story)}]; a name in front of a fact is its source (feature AC n, story #n, PR !n).`);
  if (c.feature) {
    const f = c.feature;
    L.push(`Feature #${f.id} "${cut(f.title, 120)}" [${stateOf(f)}]${c.epic ? `, under ${`epic #${c.epic.id} "${cut(c.epic.title, 80)}"`}` : ""}`);
    if (f.description) L.push(`  ${cut(f.description, k.description)}`);
    if (f.noCriteria) L.push(`  ${NO_FEATURE_CRITERIA}`);
    else {
      L.push(...f.criteria.slice(0, k.featureCriteria).map((t, i) => `  feature AC ${i + 1}: ${cut(t, k.line)}`));
      L.push(...more(f.criteria.length - k.featureCriteria, "feature criteria"));
    }
  } else L.push("The story has no feature above it.");

  if (c.siblings.length) {
    const count = (p: Progress) => c.siblings.filter((x) => x.progress === p).length;
    L.push(`Sister stories under the feature (${c.siblings.length}: ${count("done")} done, ${count("running")} running, ${count("new")} new):`);
    // running ones first: they are the dependencies
    const order = [...c.siblings].sort((a, b) => ["running", "done", "new"].indexOf(a.progress) - ["running", "done", "new"].indexOf(b.progress) || a.id - b.id);
    for (const x of order.slice(0, k.siblings)) {
      const crit = k.siblingCriteria && x.criteria.length ? ` Criteria: ${x.criteria.slice(0, k.siblingCriteria).map((t) => cut(t.replace(/[.;]$/, ""), 90)).join("; ")}${x.criteria.length > k.siblingCriteria ? ` (+${x.criteria.length - k.siblingCriteria})` : ""}.` : "";
      const who = x.progress === "running" && x.assignedTo ? `, ${x.assignedTo}` : "";
      L.push(`  story #${x.id} [${stateOf(x)}${who}] ${cut(x.title, 100)}${x.goal ? `: ${cut(x.goal, k.line)}` : ""}${crit}${x.prs.length ? ` PRs: ${x.prs.map((p) => `!${p}`).join(", ")}.` : ""}`);
    }
    L.push(...more(c.siblings.length - k.siblings, "sister stories"));
  } else if (c.feature) L.push("No sister stories under the feature.");

  const branches = [c.story, ...c.siblings].flatMap((it) => it.branches.map((b) => `  branch ${b.branch} in ${b.repo} (story #${it.id})`));
  if (c.prs.length || branches.length) {
    L.push("Linked pull requests and branches:");
    for (const p of c.prs.slice(0, k.prs)) {
      const fs = folders(p.files);
      L.push(`  PR !${p.id} [${p.status} -> ${p.target}] ${p.repo} "${cut(p.title, 100)}" (${p.stories.map((s) => `story #${s}`).join(", ")}${p.linkedBy === "mention" ? ", named only" : ""})`);
      if (p.summary) L.push(`    summary: ${cut(p.summary, k.line)}`);
      if (fs.length) L.push(`    files (${p.files.length}): ${fs.slice(0, k.folders).map((f) => `${f.folder} ${f.files}`).join(", ")}${fs.length > k.folders ? ` (+${fs.length - k.folders} folders)` : ""}`);
      if (p.openThreads.length) L.push(`    open review points (${p.openThreads.length}): ${p.openThreads.slice(0, k.threads).map((t) => `${t.file ? `${t.file}: ` : ""}${cut(t.text, 110)}`).join(" | ")}`);
    }
    L.push(...more(c.prs.length - k.prs, "pull requests"));
    L.push(...branches.slice(0, 6), ...more(branches.length - 6, "branches"));
  }

  if (c.earlier.length) {
    L.push("How it was done before (completed pull requests under the feature):");
    for (const e of c.earlier.slice(0, k.earlier)) {
      L.push(`  PR !${e.pr}${e.story ? ` (story #${e.story})` : ""}: ${e.repo}: ${e.folders.slice(0, k.folders).join(", ") || "no files read"}${e.pattern ? `; pattern: ${e.pattern}` : ""}`);
      if (e.tests.length) L.push(`    tested: ${e.tests.slice(0, k.tests).map((t) => cut(t, k.line)).join(" | ")}`);
      else L.push("    tested: the pull request has no test section");
    }
    L.push(...more(c.earlier.length - k.earlier, "completed pull requests"));
  }

  if (c.repos.length) {
    L.push("Repositories this story probably touches (from those pull requests and branches):");
    for (const r of c.repos) {
      const pipes = r.pipelines.length ? `; pipelines: ${r.pipelines.slice(0, 4).map((p) => `${p.name}${p.integrationTest ? " (integration test)" : ""}`).join(", ")}${r.pipelines.length > 4 ? ` (+${r.pipelines.length - 4})` : ""}` : "";
      L.push(`  ${r.repo}: ${r.paths.slice(0, k.folders + 1).join(", ") || "paths unknown"} (${r.from.slice(0, 4).join(", ")})${pipes}`);
    }
  }

  if (c.inFlight.length) {
    L.push("Changed right now by an open pull request of a sister story (a dependency when this story needs the same file):");
    L.push(...c.inFlight.slice(0, k.inFlight).map((x) => `  ${x.repo}: ${x.path} (PR !${x.pr}${x.story ? `, story #${x.story}` : ""})`), ...more(c.inFlight.length - k.inFlight, "files"));
  }

  if (c.wiki.length) L.push("Wiki pages that name the feature:", ...c.wiki.slice(0, k.wiki).map((w) => `  wiki "${cut(w.title, 80)}"${w.line ? `: ${cut(w.line, k.line)}` : ""}`), ...more(c.wiki.length - k.wiki, "wiki pages"));

  const left = Object.entries(c.omitted).filter(([, n]) => n > 0).map(([what, n]) => `${n} ${what === "prs" ? "pull requests" : what === "siblings" ? "sister stories" : what === "unreadablePrs" ? "pull requests this account cannot read" : what}`);
  if (left.length) L.push(`Not read: ${left.join(", ")}.`);
  for (const p of c.problems) L.push(`Note: ${p}.`);
  L.push(`More: aihub refine context --id ${id} --expand pr:<n> | story:<n> | all`);
  return L.join("\n");
}

/** The package as text of at most `budget` characters: parts shrink (and say how much they left out) until it fits. */
export function contextText(c: RefineContext, budget = CONTEXT_BUDGET): string {
  let text = "";
  for (const k of LEVELS) {
    text = render(c, k);
    if (text.length <= budget) return text;
  }
  const tail = `\n(cut at ${budget} characters) More: aihub refine context --id ${c.storyId} --expand all`;
  return `${text.slice(0, Math.max(0, budget - tail.length))}${tail}`;
}

/** The whole package as text, nothing left out (for the file of `--expand all`). */
export function fullText(c: RefineContext): string {
  const big = Number.MAX_SAFE_INTEGER;
  const L = [render(c, { description: 1200, featureCriteria: big, siblings: big, siblingCriteria: big, prs: big, folders: big, tests: big, threads: big, earlier: big, inFlight: big, wiki: big, line: 400 })];
  for (const p of c.prs) L.push("", expandPr(c, p.id));
  return L.join("\n");
}

export function expandPr(c: RefineContext, id: number): string {
  const p = c.prs.find((x) => x.id === id);
  if (!p) return `PR !${id} is not in the context of story ${c.storyId} (its pull requests: ${c.prs.map((x) => `!${x.id}`).join(", ") || "none"})`;
  return [
    `PR !${p.id} [${p.status} -> ${p.target}] ${p.repo} "${p.title}" (${p.stories.map((s) => `story #${s}`).join(", ")}; from ${p.source})`,
    p.url,
    ...(p.summary ? [`summary: ${p.summary}`] : []),
    ...(p.tests.length ? ["tested:", ...p.tests.map((t) => `  ${t}`)] : ["tested: the pull request has no test section"]),
    `files (${p.files.length})${p.pattern ? `, pattern: ${p.pattern}` : ""}:`,
    ...p.files.map((f) => `  ${f}`),
    ...(p.openThreads.length ? ["open review points:", ...p.openThreads.map((t) => `  ${t.file ? `${t.file}: ` : ""}${t.text}`)] : []),
  ].join("\n");
}

export function expandStory(c: RefineContext, id: number): string {
  const it = [c.story, ...c.siblings, ...(c.feature ? [c.feature] : [])].find((x) => x.id === id);
  if (!it) return `#${id} is not in the context of story ${c.storyId} (its items: ${[c.feature?.id, ...c.siblings.map((x) => x.id)].filter(Boolean).map((x) => `#${x}`).join(", ") || "none"})`;
  return [
    `${it.type} #${it.id} [${stateOf(it)}${it.assignedTo ? `, ${it.assignedTo}` : ""}] ${it.title}`,
    it.url,
    ...(it.description ? [it.description] : []),
    ...(it.criteria.length ? ["criteria:", ...it.criteria.map((t, i) => `  ${i + 1}. ${t}`)] : ["no criteria"]),
    ...(it.prs.length ? [`pull requests: ${it.prs.map((p) => `!${p}`).join(", ")}`] : []),
    ...it.branches.map((b) => `branch ${b.branch} in ${b.repo}`),
  ].join("\n");
}

/**
 * Is this source of a refinement line real? A pull request, a story or a feature criterion it names must be in the context
 * read for the story (a model that has no context invents them otherwise); the story itself is not a source; other words
 * ("the user", a wiki page) stand as written.
 */
export function sourceIsKnown(c: RefineContext | undefined, source: string): boolean {
  const s = source.trim();
  let m: RegExpExecArray | null;
  if ((m = /^PR\s*!?#?(\d+)\b/i.exec(s))) return !!c?.prs.some((p) => p.id === Number(m![1]));
  if ((m = /^(?:story|bug|item|user story)\s*#?(\d+)\b/i.exec(s))) return !!c && [c.feature, ...c.siblings].some((x) => x?.id === Number(m![1]));
  if ((m = /^feature\s+(?:AC|criteri\w*)\s*#?(\d+)\b/i.exec(s))) return !!c?.feature && Number(m[1]) >= 1 && Number(m[1]) <= c.feature.criteria.length;
  if (/^feature\b/i.test(s)) return !!c?.feature;
  if (/^epic\b/i.test(s)) return !!c?.epic;
  return true;
}

/** Takes the sources that are not in the context out of a version the agent wrote; returns the ones it took out. */
export function dropUnknownSources(c: RefineContext | undefined, sections: unknown): string[] {
  const dropped: string[] = [];
  if (!sections || typeof sections !== "object") return dropped;
  for (const items of Object.values(sections as Record<string, unknown>)) {
    if (!Array.isArray(items)) continue;
    for (const it of items) {
      if (!it || typeof it !== "object") continue;
      const o = it as { sources?: unknown; source?: unknown };
      const given = Array.isArray(o.sources) ? o.sources.map(String) : typeof o.sources === "string" ? [o.sources] : typeof o.source === "string" ? [o.source] : [];
      if (!given.length) continue;
      const kept = given.filter((x) => sourceIsKnown(c, x));
      dropped.push(...given.filter((x) => !kept.includes(x)));
      delete o.source;
      if (kept.length) o.sources = kept;
      else delete o.sources;
    }
  }
  return dropped;
}

/** How the refinement uses the context: one instruction, the same for the first version and the later ones. */
export const USE_CONTEXT =
  'Use this context: a criterion that follows from a feature criterion says which; the tasks per repository follow the earlier pull requests; the tests follow how the sister stories were tested; the risks name running sister stories and open pull requests on the same files. Give such a line "sources", e.g. ["feature AC 2"], ["PR !12"], ["story #8"]; a line from the story itself has none. Do not copy the context into the refinement.';
