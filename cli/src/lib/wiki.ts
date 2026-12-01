import { AdoClient } from "./ado.js";
import { repoClient, type Ctx } from "./context.js";
import { diffLines } from "./diff.js";
import { AihubError } from "./errors.js";
import { readUtf8 } from "./team.js";

interface Wiki {
  id: string;
  name: string;
  type?: string;
  versions?: { version?: string }[];
}

export async function pickWiki(c: AdoClient, name?: string): Promise<Wiki> {
  const wikis = await c.list<Wiki>("wiki/wikis");
  if (!wikis.length) throw new AihubError("this project has no wiki");
  if (name) {
    const w = wikis.find((x) => x.name.toLowerCase() === name.toLowerCase() || x.id === name);
    if (!w) throw new AihubError(`wiki '${name}' not found; available: ${wikis.map((x) => x.name).join(", ")}`);
    return w;
  }
  return wikis.find((w) => w.type === "projectWiki") ?? wikis[0];
}

const normPath = (p: string) => "/" + p.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\.md$/i, "");

/** What a wiki link in the browser names: `.../<project>/_wiki/wikis/<wiki>/<page id>/<title>` or `...?pagePath=/A/B`. */
export interface WikiLink {
  project: string;
  wiki?: string;
  pageId?: number;
  path?: string;
}

export function parseWikiLink(text: string): WikiLink | undefined {
  if (!/^https?:\/\//i.test(text.trim())) return undefined;
  let u: URL;
  try {
    u = new URL(text.trim());
  } catch {
    return undefined;
  }
  const parts = u.pathname.split("/").filter(Boolean).map((p) => decodeURIComponent(p));
  const i = parts.findIndex((p) => p.toLowerCase() === "_wiki");
  if (i < 1) return undefined;
  const out: WikiLink = { project: parts[i - 1] };
  if (parts[i + 1]?.toLowerCase() === "wikis" && parts[i + 2]) {
    out.wiki = parts[i + 2];
    if (/^\d+$/.test(parts[i + 3] ?? "")) out.pageId = Number(parts[i + 3]);
  }
  const pagePath = u.searchParams.get("pagePath");
  if (pagePath) out.path = normPath(pagePath);
  return out;
}

/** The path of a page by its id (the number in a wiki link): one call. */
export async function pagePathOfId(c: AdoClient, wiki: string, id: number): Promise<string> {
  try {
    const r = await c.request<{ path?: string }>("GET", `wiki/wikis/${encodeURIComponent(wiki)}/pages/${id}`);
    if (r.data.path) return r.data.path;
  } catch (e) {
    if (!(e instanceof AihubError) || !/\(404\)/.test(e.message)) throw e;
  }
  throw new AihubError(`page ${id} is not in wiki '${wiki}': list its pages with aihub wiki pages --wiki ${wiki}`);
}

/** A code wiki is read and written at its published branch. */
const versionOf = (w: Wiki): Record<string, string> => (w.type === "codeWiki" && w.versions?.[0]?.version ? { "versionDescriptor.version": w.versions[0].version } : {});

interface Found {
  wiki: Wiki;
  old?: string;
  etag?: string;
}

async function readPage(c: AdoClient, wiki: Wiki, path: string): Promise<Found> {
  try {
    const r = await c.request<{ content?: string }>("GET", `wiki/wikis/${encodeURIComponent(wiki.id)}/pages`, { query: { path, includeContent: true, ...versionOf(wiki) } });
    return { wiki, old: (r.data.content ?? "").replace(/\r\n/g, "\n"), etag: r.headers.get("etag") ?? undefined };
  } catch (e) {
    if (!(e instanceof AihubError) || !/\(404\)/.test(e.message)) throw e;
    return { wiki };
  }
}

/**
 * The wiki of a page: the one named (--wiki or the link), else the only wiki, else the one wiki that has the page. A page in
 * several wikis, or a new page while the project has several, is not guessed: the answer lists them (project or code wiki).
 */
async function wikiOfPage(c: AdoClient, path: string, name?: string): Promise<Found> {
  if (name) return readPage(c, await pickWiki(c, name), path);
  const wikis = await c.list<Wiki>("wiki/wikis");
  if (!wikis.length) throw new AihubError("this project has no wiki");
  if (wikis.length === 1) return readPage(c, wikis[0], path);
  const found = await Promise.all(wikis.map((w) => readPage(c, w, path)));
  const has = found.filter((f) => f.old !== undefined);
  if (has.length === 1) return has[0];
  const list = wikis.map((w) => `${w.name} (${w.type === "codeWiki" ? "code wiki" : "project wiki"})`).join(", ");
  throw new AihubError(`${has.length ? `page ${path} is in ${has.length} wikis` : `page ${path} is in none of the wikis`} of this project: ${list}; pass --wiki <name> (or the page's link from the browser)`);
}

export interface WikiUpdateOpts {
  /** a page path, or the page's link from the browser (with its page id) */
  page: string;
  bodyFile: string;
  wiki?: string;
  publish?: boolean;
  json?: boolean;
}

export async function wikiUpdate(ctx: Ctx, o: WikiUpdateOpts): Promise<string> {
  const content = readUtf8(o.bodyFile);
  if (!content.trim()) throw new AihubError("the body file is empty");
  let { client } = repoClient(ctx);
  const link = parseWikiLink(o.page);
  if (link && link.project.toLowerCase() !== client.remote.project.toLowerCase()) client = client.forProject(link.project);
  const wikiName = o.wiki ?? link?.wiki;
  let path: string;
  if (link?.pageId !== undefined && wikiName) path = await pagePathOfId(client, wikiName, link.pageId);
  else if (link) {
    if (!link.path) throw new AihubError("the link names no page: pass the page's own link, or --page /Parent/Page");
    path = link.path;
  } else path = normPath(o.page);
  const { wiki, old, etag } = await wikiOfPage(client, path, wikiName);
  const d = diffLines(old ?? "", content, 200);
  const head = `${wiki.name}${path}: ${old === undefined ? "new page" : `+${d.added} -${d.removed}`}`;
  if (old !== undefined && d.added === 0 && d.removed === 0) return `${head} (no change)`;
  if (!o.publish) {
    return o.json ? JSON.stringify({ wiki: wiki.name, path, published: false, added: d.added, removed: d.removed, diff: d.text }) : `${head} (not published, pass --publish)\n${d.text}`;
  }
  await client.request("PUT", `wiki/wikis/${encodeURIComponent(wiki.id)}/pages`, { query: { path, ...versionOf(wiki) }, body: { content }, headers: etag ? { "If-Match": etag } : {} });
  return o.json ? JSON.stringify({ wiki: wiki.name, path, published: true, added: d.added, removed: d.removed }) : `${head} published`;
}
