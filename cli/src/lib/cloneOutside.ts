import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parse } from "yaml";
import { AdoClient } from "./ado.js";
import { makeAuth } from "./auth.js";
import { browseOf, resolveOrg } from "./browse/core.js";
import type { Ctx } from "./context.js";
import { cloneMany, type CloneJob } from "./cloneMany.js";
import { commonRoots, configuredClones, machineFolders } from "./machineFolders.js";
import { adoKey, readLocal, readPreferredClones, scanLocal, type CloneResult, type LocalRepo } from "./repoPicker.js";
import { readCopy, readSources, type TeamRepo } from "./teamSource.js";
import { isCloneDir } from "./bareClone.js";

/**
 * `aihub repos clone` outside a git repository (an agent started in the home folder): the repository is found by name in
 * every Azure DevOps organisation and project aihub knows (the team repository set with `aihub team init --team-repo` and
 * its team.yaml `projects`, AIHUB_ADO_ORG, the last organisation used, the origins of the clones on this PC) and cloned
 * where the other clones of that organisation are. A clone that is already on this PC is used again, never a second one.
 */

interface Place {
  org: string;
  /** empty: every project of the organisation you can see (one call) */
  projects: string[];
}

interface Found {
  org: string;
  project: string;
  name: string;
  remoteUrl: string;
}

const lc = (s: string) => s.toLowerCase();

/** The clones on this PC that aihub can see without a process: the usual places, the recent items, the configured clones. */
export function clonesOnThisPc(ctx: Ctx): LocalRepo[] {
  return scanLocal(machineFolders(ctx.env, ctx.cwd), configuredClones(ctx.env));
}

/** The team repositories set for this PC (the default one and those of sets) with the `projects` of their team.yaml copy. */
function teamPlaces(ctx: Ctx): { places: Place[]; reposRoot?: string } {
  const s = readSources(ctx.env);
  const repos: TeamRepo[] = [...(s.default ? [s.default] : []), ...Object.values(s.sets ?? {})];
  const places: Place[] = [];
  let reposRoot: string | undefined;
  for (const r of repos) {
    if (!r.org) continue;
    let team: { projects?: string[]; reposRoot?: string } = {};
    try {
      const copy = readCopy(ctx.env, r);
      team = (copy ? (parse(copy.content) as typeof team) : undefined) ?? {};
    } catch {
      /* an unreadable copy: the team repository's own project still counts */
    }
    places.push({ org: r.org, projects: [...(team.projects ?? []), ...(r.project ? [r.project] : [])] });
    if (!reposRoot && team.reposRoot && isAbsolute(team.reposRoot)) reposRoot = team.reposRoot;
  }
  return { places, reposRoot };
}

/** Every organisation (with its projects, when known) aihub knows on this PC, without a call. */
export function knownPlaces(ctx: Ctx, local: LocalRepo[], org?: string): { places: Place[]; reposRoot?: string } {
  const t = teamPlaces(ctx);
  // --org names the one organisation to look in
  if (org) return { places: [{ org, projects: t.places.filter((p) => lc(p.org) === lc(org)).flatMap((p) => p.projects) }], reposRoot: t.reposRoot };
  const all: Place[] = [...t.places];
  try {
    all.push({ org: resolveOrg(ctx), projects: [] }); // --org/AIHUB_ADO_ORG/the last organisation used
  } catch {
    /* none known that way */
  }
  for (const r of local) if (r.key) all.push({ org: r.key.split("/")[0], projects: [] });
  // one entry per organisation; a project list only when every source of it named projects (else: all projects)
  const byOrg = new Map<string, Place>();
  for (const p of all) {
    const k = lc(p.org);
    const had = byOrg.get(k);
    if (!had) byOrg.set(k, { org: p.org, projects: [...p.projects] });
    else if (!had.projects.length || !p.projects.length) had.projects = [];
    else had.projects.push(...p.projects.filter((x) => !had.projects.some((y) => lc(y) === lc(x))));
  }
  return { places: [...byOrg.values()], reposRoot: t.reposRoot };
}

type Raw = { name: string; remoteUrl?: string; isDisabled?: boolean; project?: { name?: string } };

async function reposOf(ctx: Ctx, p: Place): Promise<Found[]> {
  const auth = makeAuth({ env: ctx.env, exec: ctx.exec, cacheFile: ctx.tokenCache });
  const client = new AdoClient({ org: p.org, project: "", repo: "", orgUrl: `https://dev.azure.com/${encodeURIComponent(p.org)}` }, auth, ctx.fetch);
  const out: Found[] = [];
  const add = (project: string, r: Raw) => !r.isDisabled && r.remoteUrl && out.push({ org: p.org, project, name: r.name, remoteUrl: r.remoteUrl.replace(/^(https?:\/\/)[^@/]+@/, "$1") });
  if (!p.projects.length) {
    for (const r of (await client.getOrg<{ value?: Raw[] }>("git/repositories")).value ?? []) add(r.project?.name ?? "", r);
    return out;
  }
  for (const project of p.projects) {
    try {
      for (const r of (await client.forProject(project).get<{ value?: Raw[] }>("git/repositories")).value ?? []) add(project, r);
    } catch {
      /* a project you cannot read is left out */
    }
  }
  return out;
}

/** The folder new clones go into: --root, team.yaml `reposRoot` (absolute), next to the clones of that organisation, else the usual place. */
export function cloneRoot(ctx: Ctx, org: string, local: LocalRepo[], o: { root?: string; teamRoot?: string }): string {
  if (o.root) return resolve(o.root);
  if (o.teamRoot) return o.teamRoot;
  const parents = new Map<string, number>();
  for (const r of local) if (r.key && lc(r.key.split("/")[0]) === lc(org)) parents.set(dirname(r.path), (parents.get(dirname(r.path)) ?? 0) + 1);
  const best = [...parents.entries()].sort((a, b) => b[1] - a[1] || a[0].length - b[0].length)[0];
  if (best) return best[0];
  const home = ctx.env.USERPROFILE || ctx.env.HOME || homedir();
  return commonRoots(ctx.env, home)[0] ?? join(home, "source", "repos");
}

/** Clones `name` or `project/name` (comma list) from wherever aihub can find it; used when the current folder is no clone. */
export async function cloneOutsideRepo(ctx: Ctx, specs: string[], o: { root?: string; org?: string } = {}): Promise<CloneResult[]> {
  const local = clonesOnThisPc(ctx);
  const prefer = readPreferredClones(ctx.env);
  const { places, reposRoot } = knownPlaces(ctx, local, o.org);
  const lists = new Map<string, Found[]>();
  const errors: string[] = [];
  const listOf = async (p: Place) => {
    if (!lists.has(lc(p.org))) {
      try {
        lists.set(lc(p.org), await reposOf(ctx, p));
      } catch (e) {
        errors.push(`${p.org}: ${(e as Error).message.split("\n")[0]}`);
        lists.set(lc(p.org), []);
      }
    }
    return lists.get(lc(p.org))!;
  };
  const out: CloneResult[] = [];
  const jobs: { at: number; org: string; job: CloneJob }[] = [];
  for (const s of specs) {
    const [p, n] = s.includes("/") ? [s.slice(0, s.lastIndexOf("/")), s.slice(s.lastIndexOf("/") + 1)] : ["", s];
    // already on this PC: the preferred clone, else one whose origin (or folder) is that repository; never a second clone
    const mine = local.filter((r) => (r.key ? lc(r.key.split("/")[2]) === lc(n) && (!p || lc(r.key.split("/")[1]) === lc(p)) : lc(r.name) === lc(n)));
    const pref = prefer[n] ?? Object.entries(prefer).find(([k]) => lc(k) === lc(n))?.[1];
    const have = (pref && isCloneDir(pref) ? resolve(pref) : undefined) ?? mine[0]?.path;
    if (have) {
      out.push({ repo: n, project: p || mine[0]?.project || "", path: have, status: "already there" });
      continue;
    }
    if (!places.length) {
      out.push({ repo: n, project: p, path: "", status: "failed", error: `no Azure DevOps organisation known on this PC: run 'aihub repos clone ${s} --org <organisation>'` });
      continue;
    }
    const hits: Found[] = [];
    for (const place of places) hits.push(...(await listOf(place)).filter((r) => lc(r.name) === lc(n) && (!p || lc(r.project) === lc(p))));
    if (!hits.length) {
      const where = places.map((x) => x.org).join(", ");
      out.push({ repo: n, project: p, path: "", status: "failed", error: `not found in Azure DevOps (${where})${errors.length ? `; ${errors.join("; ")}` : ""}; the names: aihub repos list --org <organisation>` });
      continue;
    }
    if (hits.length > 1) {
      out.push({ repo: n, project: p, path: "", status: "failed", error: `more than one repository '${n}': run 'aihub repos clone ${hits.map((h) => `${h.project}/${h.name}`).join("' or 'aihub repos clone ")}'` });
      continue;
    }
    const r = hits[0];
    const root = cloneRoot(ctx, r.org, local, { root: o.root, teamRoot: reposRoot });
    const dir = join(root, r.name);
    if (existsSync(dir)) {
      // a folder of that name that is no clone of it is never touched
      const sameRepo = readLocal(dir)?.key === adoKey(r.remoteUrl);
      out.push(sameRepo ? { repo: r.name, project: r.project, path: dir, status: "already there" } : { repo: r.name, project: r.project, path: dir, status: "failed", error: `${dir} exists and is not its clone: run 'aihub repos clone ${s} --root <another folder>'` });
      continue;
    }
    mkdirSync(root, { recursive: true });
    // the sign-in aihub just used for Azure DevOps (PAT, az or git credential), for this one command: never written to the clone
    let header: string | undefined;
    try {
      header = await makeAuth({ env: ctx.env, exec: ctx.exec, cacheFile: ctx.tokenCache })();
    } catch {
      /* the user's own git credential helper then */
    }
    jobs.push({ at: out.length, org: r.org, job: { cwd: root, url: r.remoteUrl, dir, header } });
    out.push({ repo: r.name, project: r.project, path: dir, status: "cloned" });
    // the same repository named twice is cloned once
    local.push({ name: r.name, path: resolve(dir), branch: "", remoteUrl: r.remoteUrl, key: adoKey(r.remoteUrl), project: r.project });
  }
  // the clones at the same time; the sign-in in git's environment (never on its command line), for the host of the clone only
  const done = await cloneMany(jobs.map((j) => j.job), { env: ctx.env, cwd: ctx.cwd });
  jobs.forEach((j, i) => {
    if (done[i].ok) browseOf(ctx, { org: j.org }); // remembered as the last organisation: the next lookup outside a clone knows it
    else out[j.at] = { ...out[j.at], status: "failed", error: done[i].err || "git clone failed" };
  });
  return out;
}

/** `aihub repos list` outside a clone: the repositories of every organisation and project aihub knows, with their clone. */
export async function listOutsideRepo(ctx: Ctx, o: { filter?: string; org?: string; json?: boolean }): Promise<string> {
  const local = clonesOnThisPc(ctx);
  const { places } = knownPlaces(ctx, local, o.org);
  if (!places.length) return "no Azure DevOps organisation known on this PC: run 'aihub repos list --org <organisation>'";
  const rows: (Found & { clone?: string })[] = [];
  for (const p of places) for (const r of await reposOf(ctx, p)) rows.push({ ...r, clone: local.find((l) => !!l.key && l.key === adoKey(r.remoteUrl))?.path });
  const f = o.filter?.toLowerCase();
  const shown = (f ? rows.filter((r) => r.name.toLowerCase().includes(f)) : rows).sort((a, b) => a.project.localeCompare(b.project) || a.name.localeCompare(b.name));
  if (o.json) return JSON.stringify(shown.map((r) => ({ org: r.org, project: r.project, name: r.name, remoteUrl: r.remoteUrl, clone: r.clone })));
  if (!shown.length) return f ? `no repository matches '${o.filter}' in ${places.map((p) => p.org).join(", ")}` : "no repositories found";
  return [`${shown.length} repositor${shown.length === 1 ? "y" : "ies"} (outside a clone: every organisation aihub knows; clone one with aihub repos clone <name>)`, ...shown.map((r) => `${`${r.project}/${r.name}`.padEnd(44)} ${r.clone ? `cloned: ${r.clone}` : "not cloned"}`)].join("\n");
}

/** Whether `cwd` is inside a git clone or worktree (files only, no process). */
export function insideClone(cwd: string): boolean {
  let d = resolve(cwd);
  for (let i = 0; i < 40; i++) {
    if (existsSync(join(d, ".git"))) return true;
    const up = dirname(d);
    if (up === d) return false;
    d = up;
  }
  return false;
}
