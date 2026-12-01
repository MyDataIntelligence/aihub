import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { parseRemote } from "./ado.js";
import { allowedBranch } from "./branchPrefix.js";
import { browseOf, kindOf, repoClientOf, webRepoUrl, type Browse } from "./browse/core.js";
import { headOf } from "./browse/push.js";
import type { Ctx } from "./context.js";
import { AihubError } from "./errors.js";
import { remoteUrl, repoRoot } from "./git.js";
import { findSet } from "./setInfo.js";
import { TEAM_FILE, type TeamConfig } from "./team.js";
import { parseTeamRepo, readCopy, teamRepoFor, type TeamRepo } from "./teamSource.js";
import { parseTeamIndex, readIndex, readTeamIndex, settingsOf, teamFiles, updateIndex, writeTeamIndex, type ErrorEntry, type KnownErrorsSettings } from "./workErrors.js";

/**
 * The team side of the work error log: what the user approves goes to the team repository as one pull request (the item,
 * the index of its area, the machine index and the FAQ); the FAQ of the team repository goes onto an existing wiki page
 * when the user asks; the team's approved errors come back to this PC as a small copy. Nothing here runs on its own,
 * except the copy (at most once a day, on a failure path that already talks to Azure DevOps).
 */

export interface TeamPlace {
  org?: string;
  project: string;
  repo: string;
  /** default: the repository's default branch */
  branch?: string;
  /** the team repository is a folder on this PC: its files are read from disk */
  localPath?: string;
  /** the team.yaml aihub already has for it (no call), when there is one */
  team?: TeamConfig;
}

const ZERO = "0".repeat(40);
const SYNC_EVERY_MS = 24 * 3_600_000;
const AUTO_SYNC_TIMEOUT_MS = 5_000;

function fromTeamRepo(r: TeamRepo, team?: TeamConfig, noGit = false): TeamPlace {
  // a copy from a folder needs no remote (and no git process)
  if (r.localPath && noGit) return { project: "", repo: r.localPath, branch: r.branch, localPath: r.localPath, team };
  if (r.localPath) {
    const remote = parseRemote(remoteUrl(r.localPath));
    return { org: remote.org, project: remote.project, repo: remote.repo, branch: r.branch, localPath: r.localPath, team };
  }
  if (!r.project || !r.repo) throw new AihubError("the team repository has no project and repository name; set it again: aihub team init --team-repo <project>/<repository>");
  return { org: r.org, project: r.project, repo: r.repo, branch: r.branch, team };
}

const copyTeam = (env: NodeJS.ProcessEnv, r: TeamRepo): TeamConfig | undefined => {
  try {
    const c = readCopy(env, r);
    return c ? ((parse(c.content) as TeamConfig) ?? undefined) : undefined;
  } catch {
    return undefined;
  }
};

/** The team repository set on this PC (for this worktree set, else for every repository): files only, no process. */
function configuredPlace(ctx: Ctx, noGit = false): TeamPlace | undefined {
  const r = teamRepoFor(ctx.env, findSet(ctx.cwd)?.folder);
  return r ? fromTeamRepo(r, copyTeam(ctx.env, r), noGit) : undefined;
}

/**
 * Where approved errors go: `--team-repo`, else the team repository of this PC (`aihub team init --team-repo`), else this
 * repository when it keeps its own team.yaml.
 */
export function teamPlace(ctx: Ctx, flag?: string): TeamPlace {
  if (flag) {
    try {
      return fromTeamRepo(parseTeamRepo(flag));
    } catch (e) {
      throw e instanceof AihubError ? e : new AihubError((e as Error).message);
    }
  }
  const set = configuredPlace(ctx);
  if (set) return set;
  try {
    const root = repoRoot(ctx.cwd);
    if (existsSync(join(root, TEAM_FILE))) {
      const remote = parseRemote(remoteUrl(root));
      return { org: remote.org, project: remote.project, repo: remote.repo, team: (parse(readFileSync(join(root, TEAM_FILE), "utf8").replace(/^﻿/, "")) as TeamConfig) ?? {} };
    }
  } catch {
    /* not in a repository with a team.yaml */
  }
  throw new AihubError(
    "which team repository keeps the known errors? Nothing was changed. Choose one:\n  set it once for this PC: aihub team init --team-repo <project>/<repository>\n  or name it now: add --team-repo <project>/<repository>",
  );
}

/** A text file on a branch (default: the default branch) in one read; null when it is not there. */
async function fileAt(b: Browse, p: TeamPlace, path: string, branch?: string): Promise<string | null> {
  const rc = repoClientOf(b, p.project, p.repo);
  try {
    const x = await rc.get<{ content?: string }>(`${rc.repoPath()}/items`, { path: `/${path.replace(/^\/+/, "")}`, includeContent: true, ...(branch ? { "versionDescriptor.version": branch, "versionDescriptor.versionType": "branch" } : {}) });
    return (x.content ?? "").replace(/\r\n/g, "\n");
  } catch (e) {
    if (kindOf(e) === "notFound") return null;
    throw e;
  }
}

async function remoteTeam(b: Browse, p: TeamPlace, branch: string): Promise<TeamConfig> {
  const text = await fileAt(b, p, TEAM_FILE, branch);
  try {
    return text ? ((parse(text) as TeamConfig) ?? {}) : {};
  } catch {
    return {};
  }
}

// ---- the team's approved errors on this PC ---------------------------------------------------------------------------

export interface SyncResult {
  entries: number;
  from: string;
}

/** Fetches the team repository's index of approved errors into errors/team-index.json. */
export async function syncTeam(ctx: Ctx, o: { teamRepo?: string; place?: TeamPlace } = {}): Promise<SyncResult> {
  // the team repository set on this PC is read as it is (a folder needs no remote); else as for approve
  const p = o.place ?? (o.teamRepo ? undefined : configuredPlace(ctx, true)) ?? teamPlace(ctx, o.teamRepo);
  const now = new Date((ctx.now ?? Date.now)()).toISOString();
  let s: KnownErrorsSettings = settingsOf(p.team);
  let text: string | null;
  if (p.localPath) {
    const f = join(p.localPath, s.folder, "index.json");
    text = existsSync(f) ? readFileSync(f, "utf8") : null;
  } else {
    const b = browseOf(ctx, { org: p.org });
    if (!p.team) s = settingsOf(await remoteTeam(b, p, p.branch ?? ""));
    text = await fileAt(b, p, `${s.folder}/index.json`, p.branch);
  }
  const entries = parseTeamIndex(text);
  writeTeamIndex(ctx.env, { version: 1, entries, syncedAt: now, triedAt: now });
  return { entries: entries.length, from: p.project ? `${p.project} / ${p.repo}` : p.repo };
}

/** True when a team repository is set on this PC and its copy of the approved errors is older than a day. */
export function teamSyncDue(ctx: Ctx): boolean {
  const i = readTeamIndex(ctx.env);
  const last = Date.parse(i.triedAt ?? i.syncedAt ?? "") || 0;
  return (ctx.now ?? Date.now)() - last > SYNC_EVERY_MS;
}

/**
 * On a failure path that already talks to Azure DevOps: refresh the copy when it is older than a day. A failure (offline,
 * no access) is remembered for a day too and never reaches the user; it waits at most five seconds.
 */
export async function autoSync(ctx: Ctx): Promise<void> {
  if (!teamSyncDue(ctx)) return;
  let place: TeamPlace | undefined;
  try {
    place = configuredPlace(ctx, true);
  } catch {
    place = undefined;
  }
  if (!place) return;
  const now = new Date((ctx.now ?? Date.now)()).toISOString();
  writeTeamIndex(ctx.env, { ...readTeamIndex(ctx.env), triedAt: now });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([syncTeam(ctx, { place }), new Promise<void>((_r, reject) => (timer = setTimeout(() => reject(new Error("timeout")), AUTO_SYNC_TIMEOUT_MS)))]);
  } catch {
    /* tomorrow again */
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ---- approve: one pull request to the team repository ----------------------------------------------------------------

export interface ApproveResult {
  status: "proposed" | "unchanged";
  repo: string;
  branch?: string;
  pr?: { id: number; webUrl: string };
  items: { id: string; file: string; title: string }[];
  files: string[];
  faq: string;
}

export async function approveErrors(ctx: Ctx, ids: string[], o: { teamRepo?: string } = {}): Promise<ApproveResult> {
  if (!ids.length) throw new AihubError("which error? aihub errors approve <id> (aihub errors list --status draft shows the drafts)");
  const local = readIndex(ctx.env).entries;
  const drafts: ErrorEntry[] = [];
  for (const id of ids) {
    const e = local[id] ?? Object.values(local).find((x) => x.id.startsWith(id));
    if (!e) throw new AihubError(`no logged error with id '${id}' (aihub errors list shows them)`);
    if (!e.cause || !e.fix) throw new AihubError(`error ${e.id} has no cause and fix yet; write them down first: aihub errors learn ${e.id} --cause "<why>" --fix "<what to do>"`);
    if (!drafts.includes(e)) drafts.push(e);
  }
  const p = teamPlace(ctx, o.teamRepo);
  const b = browseOf(ctx, { org: p.org });
  const rc = repoClientOf(b, p.project, p.repo);
  const info = await rc.get<{ defaultBranch?: string }>(rc.repoPath());
  const target = p.branch || (info.defaultBranch ?? "").replace(/^refs\/heads\//, "") || "main";
  const team = await remoteTeam(b, p, target);
  const s = settingsOf(team);
  const nl = team.language === "nl";
  const head = await headOf(b, p.project, p.repo, target);
  if (!head) throw new AihubError(`branch '${target}' not found in ${p.repo}`);
  const today = new Date((ctx.now ?? Date.now)()).toISOString().slice(0, 10);
  const current = parseTeamIndex(await fileAt(b, p, `${s.folder}/index.json`, target));
  const made = teamFiles(current, drafts, s, nl, today);
  const changes: { changeType: "add" | "edit"; item: { path: string }; newContent: { content: string; contentType: "rawtext" } }[] = [];
  for (const [path, content] of Object.entries(made.files)) {
    const now = await fileAt(b, p, path, target);
    if (now === content) continue;
    changes.push({ changeType: now === null ? "add" : "edit", item: { path: `/${path}` }, newContent: { content, contentType: "rawtext" } });
  }
  const items = made.added.map((t) => ({ id: t.id, file: `${s.folder}/${t.area}/${t.slug}.md`, title: t.title }));
  const label = `${p.project} / ${p.repo}`;
  if (!changes.length) return { status: "unchanged", repo: label, items, files: [], faq: s.faqFile };
  const branch = allowedBranch(team, `feature/known-error-${made.added[0].slug}`);
  if (await headOf(b, p.project, p.repo, branch)) throw new AihubError(`branch '${branch}' already exists in ${p.repo} (an earlier proposal of this error is still open); merge or delete it first`);
  const first = made.added[0].title;
  const more = made.added.length > 1 ? (nl ? ` en ${made.added.length - 1} meer` : ` and ${made.added.length - 1} more`) : "";
  const title = `${nl ? "Bekende fout" : "Known error"}: ${first.slice(0, 70)}${more}`;
  await rc.post(`${rc.repoPath()}/pushes`, {
    refUpdates: [{ name: `refs/heads/${branch}`, oldObjectId: ZERO }],
    commits: [{ comment: `docs: known error "${first.slice(0, 60)}"${more}`, parents: [head], changes }],
  });
  const lines = made.added.map((t) => `- ${t.title}: ${t.cause}`);
  const description = nl
    ? `Goedgekeurd met \`aihub errors approve\`: werkfouten met oorzaak en oplossing voor het team.\n\n${lines.join("\n")}\n\nDe index per gebied en \`${s.faqFile}\` zijn opnieuw gegenereerd.`
    : `Approved with \`aihub errors approve\`: work errors with cause and fix for the team.\n\n${lines.join("\n")}\n\nThe index per area and \`${s.faqFile}\` were generated again.`;
  const pr = await rc.post<{ pullRequestId?: number }>(`${rc.repoPath()}/pullrequests`, { sourceRefName: `refs/heads/${branch}`, targetRefName: `refs/heads/${target}`, title, description });
  const webUrl = pr.pullRequestId ? `${webRepoUrl(b, p.project, p.repo)}/pullrequest/${pr.pullRequestId}` : "";
  if (pr.pullRequestId) {
    updateIndex(ctx.env, (index) => {
      for (const t of made.added) {
        const e = index.entries[t.id];
        if (e) Object.assign(e, { status: "approved", pr: webUrl, area: t.area, title: t.title });
      }
    });
  }
  return { status: "proposed", repo: label, branch, pr: pr.pullRequestId ? { id: pr.pullRequestId, webUrl } : undefined, items, files: changes.map((c) => c.item.path.slice(1)), faq: s.faqFile };
}

// ---- publish: the FAQ onto an existing wiki page ---------------------------------------------------------------------

export interface PublishFaqResult {
  status: "published";
  page: string;
  wiki: string;
  project: string;
  webUrl: string;
  entries: number;
}

export async function publishFaq(ctx: Ctx, o: { page?: string; wikiProject?: string; wikiName?: string; teamRepo?: string }): Promise<PublishFaqResult> {
  const p = teamPlace(ctx, o.teamRepo);
  const b = browseOf(ctx, { org: p.org });
  const rc = repoClientOf(b, p.project, p.repo);
  const info = await rc.get<{ defaultBranch?: string }>(rc.repoPath());
  const target = p.branch || (info.defaultBranch ?? "").replace(/^refs\/heads\//, "") || "main";
  const s = settingsOf(await remoteTeam(b, p, target));
  const page = o.page?.trim() || s.wikiPage;
  if (!page) throw new AihubError('which wiki page gets the FAQ? Nothing was published. Name it: aihub errors publish --wiki "/Fabric FAQ", or set it once: aihub team set knownErrors.wikiPage "/Fabric FAQ"');
  const project = o.wikiProject || s.wikiProject || p.project;
  const { wikiList } = await import("./wiki/core.js");
  let wiki = o.wikiName || s.wikiName;
  if (!wiki) {
    const here = (await wikiList(b)).wikis.filter((w) => w.project.toLowerCase() === project.toLowerCase() && w.kind === "project");
    if (here.length !== 1) throw new AihubError(`which wiki of project '${project}'? ${here.length ? `There: ${here.map((w) => w.name).join(", ")}. ` : "It has no project wiki. "}Name it: --wiki-name <wiki>, or set it once: aihub team set knownErrors.wikiName <wiki>`);
    wiki = here[0].name;
  }
  const faq = await fileAt(b, p, s.faqFile, target);
  if (faq === null) throw new AihubError(`${s.faqFile} is not on ${target} of ${p.repo} yet: approve an error first (aihub errors approve <id>) and merge its pull request`);
  // links to the items point into the repository: on the wiki they need the whole address
  const content = faq.split(`](${s.folder}/`).join(`](${webRepoUrl(b, p.project, p.repo)}?path=/${s.folder}/`);
  const { wikiPublish } = await import("./wiki/write.js");
  let r: Awaited<ReturnType<typeof wikiPublish>>;
  try {
    r = await wikiPublish(b, { project, wiki, path: page, content, force: true, comment: `FAQ from ${p.repo}/${s.faqFile} (aihub errors publish)` });
  } catch (e) {
    if (kindOf(e) === "notFound" && !/^wiki '/.test((e as Error).message)) throw new AihubError(`wiki page '${page}' does not exist in wiki '${wiki}' of ${project}. aihub never creates this page: create it in Azure DevOps, then run the same command again. Nothing was published.`);
    throw e;
  }
  if (r.status !== "published") throw new AihubError(`the wiki page '${page}' changed while publishing; run the same command again`);
  return { status: "published", page: r.path, wiki, project, webUrl: r.webUrl, entries: parseTeamIndex(await fileAt(b, p, `${s.folder}/index.json`, target)).length };
}
