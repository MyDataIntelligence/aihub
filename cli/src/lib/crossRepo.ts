import { appendFileSync, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { AdoClient, parseRemote, type AdoRemote, type PullRequest } from "./ado.js";
import { makeAuth } from "./auth.js";
import type { Ctx } from "./context.js";
import { AihubError } from "./errors.js";
import { git, gitRaw, remoteUrl, repoRoot } from "./git.js";
import { newCloneOptions, type TeamConfig } from "./team.js";
import { ADO_PARALLEL, pool } from "./pool.js";

export interface PathMapping {
  from: string;
  to: string;
}
export interface CrossRepoConfig {
  pathMaps?: Record<string, PathMapping[]>;
  testTarget?: { repo?: string; branch?: string };
  testResources?: { fromRepo?: string; paths?: string[]; toPath?: string };
}
export interface RepoEntry {
  name?: string;
  aliases?: string[];
  defaultTarget?: string;
  /** Optional local clone path (absolute, or relative to the current repository root). */
  path?: string;
}

export const crossRepoConfig = (team: TeamConfig): CrossRepoConfig => (team.crossRepo as CrossRepoConfig | undefined) ?? {};
const repoEntries = (team: TeamConfig): RepoEntry[] => (team.repositories ?? []) as RepoEntry[];

/** Repository entry by name or alias (case-insensitive). */
export function findRepoEntry(team: TeamConfig, nameOrAlias: string): RepoEntry | undefined {
  const n = nameOrAlias.toLowerCase();
  return repoEntries(team).find((r) => r.name?.toLowerCase() === n || (r.aliases ?? []).some((a) => a.toLowerCase() === n));
}

export const slug = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, "-");

const normDir = (d: string) => d.replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/^\/+|\/+$/g, "").replace(/^\.$/, "");

/** Parse `src=>dst` (also `src->dst`). `.` or empty stands for the repository root. */
export function parsePathMap(spec: string): PathMapping {
  const m = /^(.*?)\s*(?:=>|->)\s*(.*)$/.exec(spec);
  if (!m) throw new AihubError(`--path-map '${spec}' must look like 'srcDir=>dstDir'`);
  return { from: normDir(m[1]), to: normDir(m[2]) };
}

export interface Mapped {
  mapped: { from: string; to: string }[];
  unmapped: string[];
}

/** Rewrite file paths: longest matching source prefix wins. With no mappings paths stay as they are. */
export function mapPaths(files: string[], maps: PathMapping[]): Mapped {
  if (!maps.length) return { mapped: files.map((f) => ({ from: f, to: f })), unmapped: [] };
  const sorted = maps.map((m) => ({ from: normDir(m.from), to: normDir(m.to) })).sort((a, b) => b.from.length - a.from.length);
  const out: Mapped = { mapped: [], unmapped: [] };
  for (const f of files) {
    const hit = sorted.find((m) => m.from === "" || f === m.from || f.startsWith(`${m.from}/`));
    if (!hit) {
      out.unmapped.push(f);
      continue;
    }
    const rest = hit.from === "" ? f : f.slice(hit.from.length).replace(/^\//, "");
    out.mapped.push({ from: f, to: [hit.to, rest].filter(Boolean).join("/") });
  }
  return out;
}

export interface RepoHandle {
  /** Azure DevOps repository name. */
  name: string;
  root: string;
  client: AdoClient;
  /** Remove a temporary clone (no-op for a real checkout). */
  release: () => void;
}

export function clientForRepo(ctx: Ctx, base: AdoRemote, repo: string): AdoClient {
  const auth = makeAuth({ env: ctx.env, exec: ctx.exec, cacheFile: ctx.tokenCache });
  return new AdoClient({ ...base, repo }, auth, ctx.fetch);
}

export function repoNameAt(dir: string): string | undefined {
  try {
    return parseRemote(remoteUrl(dir)).repo.toLowerCase();
  } catch {
    return undefined;
  }
}

export const isGitDir = (d: string) => existsSync(join(d, ".git"));

/** Local clone of `name`: current repo, entry path, a sibling directory, else a temporary clone of the same organisation. */
export function resolveRepo(ctx: Ctx, team: TeamConfig, nameOrAlias: string): RepoHandle {
  const here = repoRoot(ctx.cwd);
  const hereRemote = parseRemote(remoteUrl(here));
  const entry = findRepoEntry(team, nameOrAlias);
  const name = entry?.name ?? nameOrAlias;
  const mk = (root: string, release: () => void = () => {}): RepoHandle => ({ name, root, client: clientForRepo(ctx, hereRemote, name), release });
  if (hereRemote.repo.toLowerCase() === name.toLowerCase()) return mk(here);
  if (entry?.path) {
    const p = isAbsolute(entry.path) ? entry.path : resolve(here, entry.path);
    if (isGitDir(p)) return mk(repoRoot(p));
    throw new AihubError(`repositories[] path '${entry.path}' for '${name}' is not a git clone`);
  }
  const parent = dirname(here);
  try {
    for (const d of readdirSync(parent, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const p = join(parent, d.name);
      if (isGitDir(p) && repoNameAt(p) === name.toLowerCase()) return mk(p);
    }
  } catch {
    /* fall through to a temporary clone */
  }
  return tempClone(here, name, mk);
}

/** Same remote URL with the repository segment replaced. */
export function swapRepoInUrl(url: string, oldRepo: string, newRepo: string): string {
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(/)(?:${esc(oldRepo)}|${esc(encodeURIComponent(oldRepo))})((?:\\.git)?/?(?:[?#].*)?)$`);
  if (!re.test(url)) throw new AihubError(`cannot derive the remote of '${newRepo}' from '${url}'`);
  return url.replace(re, (_m, s: string, tail: string) => `${s}${encodeURIComponent(newRepo)}${tail}`);
}

function tempClone(here: string, name: string, mk: (root: string, release: () => void) => RepoHandle): RepoHandle {
  const url = swapRepoInUrl(remoteUrl(here), parseRemote(remoteUrl(here)).repo, name);
  // carry url.<base>.insteadOf rewrites so the clone resolves the way the user's own git does
  const rewrites = git(here, ["config", "--get-regexp", "^url\\..*\\.insteadof$"], { allowFail: true })
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const i = l.indexOf(" ");
      return [l.slice(0, i), l.slice(i + 1)] as const;
    });
  const base = mkdtempSync(join(tmpdir(), "aihub-clone-"));
  const dir = join(base, name);
  // an insteadOf URL may hold a token: in the environment of the clone (GIT_CONFIG_*), never on its command line (-c), which
  // every process list shows
  const n = Number(process.env.GIT_CONFIG_COUNT) || 0;
  const env = rewrites.length ? Object.fromEntries([["GIT_CONFIG_COUNT", String(n + rewrites.length)], ...rewrites.flatMap(([k, v], i) => [[`GIT_CONFIG_KEY_${n + i}`, k], [`GIT_CONFIG_VALUE_${n + i}`, v]])]) : undefined;
  const r = gitRaw(base, ["clone", "--quiet", ...newCloneOptions(here), url, dir], env);
  if (r.status !== 0) {
    rmSync(base, { recursive: true, force: true });
    throw new AihubError(`repository '${name}' is not cloned next to this one and cloning failed: ${r.stderr.split("\n")[0]}`);
  }
  // the rewrites, and the person the clone commits as (the same as the checkout it was derived from), written into the clone's
  // config file: one append instead of a `git config` process per value, and no value on a command line
  const who = ["user.name", "user.email", "commit.gpgsign"].map((k) => [k, git(here, ["config", "--get", k], { allowFail: true }).trim()] as const).filter(([, v]) => v);
  appendFileSync(join(dir, ".git", "config"), configText([...rewrites, ...who]), "utf8");
  return mk(dir, () => rmSync(base, { recursive: true, force: true }));
}

/** `section[.subsection].key value` pairs as git config file text, every subsection and value quoted and escaped. */
export function configText(pairs: readonly (readonly [string, string])[]): string {
  const q = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  return pairs
    .map(([k, v]) => {
      const first = k.indexOf(".");
      const last = k.lastIndexOf(".");
      const head = first === last ? `[${k.slice(0, first)}]` : `[${k.slice(0, first)} ${q(k.slice(first + 1, last))}]`;
      return `${head}\n\t${k.slice(last + 1)} = ${q(v)}\n`;
    })
    .join("");
}

export interface StoryPr extends PullRequest {
  repository?: { id?: string; name?: string; project?: { id?: string } };
}

/** Azure DevOps answered 403 or 404: this account cannot read it (another project, no access). */
export const cannotRead = (e: unknown): boolean => /\((403|404)\)/.test((e as Error)?.message ?? "");

/**
 * PRs linked to a story through artifact links; project-wide so every repository counts. With `unreachable`: a linked PR
 * this account cannot read (another project, no access: 403/404) is listed there and skipped instead of failing the call.
 * Read side by side (in id order). `relations`: the story's links when the caller read
 * the work item already (with $expand=relations), which saves that read.
 */
export async function storyPrs(base: AdoClient, story: number, o: { unreachable?: number[]; relations?: { rel: string; url: string }[] } = {}): Promise<StoryPr[]> {
  const relations = o.relations ?? (await base.get<{ relations?: { rel: string; url: string }[] }>(`wit/workitems/${story}`, { $expand: "relations" })).relations;
  const ids = new Set<number>();
  for (const rel of relations ?? []) {
    if (rel.rel !== "ArtifactLink") continue;
    const m = /PullRequestId\/.*?(\d+)$/i.exec(decodeURIComponent(rel.url));
    if (m) ids.add(Number(m[1]));
  }
  // ADO_PARALLEL at a time; the list keeps the order of the ids
  const sorted = [...ids].sort((a, b) => a - b);
  const got = await pool(sorted, ADO_PARALLEL, async (id) => {
    try {
      return await base.get<StoryPr>(`git/pullrequests/${id}`);
    } catch (e) {
      if (!o.unreachable || !cannotRead(e)) throw e;
      return undefined;
    }
  });
  sorted.forEach((id, i) => {
    if (!got[i]) o.unreachable!.push(id);
  });
  return got.filter((p): p is StoryPr => !!p);
}
