import { AdoClient } from "./ado.js";
import { makeAuth } from "./auth.js";
import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isBareDir, mainGitDir, workTreeFor } from "./bareClone.js";
import { resolveOrg } from "./browse/core.js";
import { cloneOutsideRepo, clonesOnThisPc, knownPlaces } from "./cloneOutside.js";
import type { Ctx } from "./context.js";
import { AihubError } from "./errors.js";
import { repoList } from "./cliargs.js";
import { findSet } from "./setInfo.js";

/**
 * Where a command runs when the folder it was started in is no work tree. Never "open the clone" or "give me the path of a
 * checked-out repository" as an end point:
 * - a main clone without a work tree (bare, `.bare` layout): one of its worktrees, or a new one in the user's layout;
 * - outside any repository, `story start|open <id or link>`: the repository of the story (its linked branches and pull
 *   requests, or `--repos`), found on this PC or cloned, then its work tree.
 * Every move is said in one `note:` line on stderr.
 */

/** Commands that work without a repository, or look after it themselves: never moved. */
const OWN_PLACE = new Set(["repos", "doctor", "skills", "update", "token", "session", "jobs", "todo", "budget", "init", "team", "errors"]);

/** `https://dev.azure.com/<org>/<project>/_workitems/edit/<id>` (also `<org>.visualstudio.com`), `AB#12`, `!12`, `12`. */
export function parseStoryRef(s: string | undefined): { id: number; org?: string; project?: string } | undefined {
  if (!s) return undefined;
  const t = s.trim();
  let m = /^https?:\/\/(?:[^@/]+@)?dev\.azure\.com\/([^/]+)\/([^/]+)\/_workitems\/edit\/(\d+)/i.exec(t);
  if (m) return { org: decodeURIComponent(m[1]), project: decodeURIComponent(m[2]), id: Number(m[3]) };
  m = /^https?:\/\/([^./]+)\.visualstudio\.com\/(?:DefaultCollection\/)?([^/]+)\/_workitems\/edit\/(\d+)/i.exec(t);
  if (m) return { org: decodeURIComponent(m[1]), project: decodeURIComponent(m[2]), id: Number(m[3]) };
  m = /^(?:AB#|!)?(\d+)$/i.exec(t);
  return m ? { id: Number(m[1]) } : undefined;
}

/** `story start|open <link>`: the link becomes `--id <n>` (the commands take a number). */
export function normaliseStoryArgs(name: string, args: string[]): { args: string[]; ref?: ReturnType<typeof parseStoryRef> } {
  if (name !== "story" || !["start", "open", "link", "finish"].includes(args[0] ?? "")) return { args };
  const out = [...args];
  const i = out.indexOf("--id");
  const at = i >= 0 ? i + 1 : out.length > 1 && !out[1].startsWith("-") ? 1 : -1;
  const ref = at > 0 ? parseStoryRef(out[at]) : undefined;
  if (!ref) return { args };
  if (i >= 0) out[at] = String(ref.id);
  else out.splice(1, 1, "--id", String(ref.id));
  return { args: out, ref };
}

const clientFor = (ctx: Ctx, org: string, project = "") =>
  new AdoClient({ org, project, repo: "", orgUrl: `https://dev.azure.com/${encodeURIComponent(org)}` }, makeAuth({ env: ctx.env, exec: ctx.exec, cacheFile: ctx.tokenCache }), ctx.fetch);

/** The repositories a work item is linked to (branches and pull requests), by name, and the organisation it is in. */
export async function storyRepoNames(ctx: Ctx, ref: { id: number; org?: string }): Promise<{ org: string; names: string[] }> {
  const orgs: string[] = [];
  if (ref.org) orgs.push(ref.org);
  else {
    try {
      orgs.push(resolveOrg(ctx));
    } catch {
      /* none set */
    }
    for (const p of knownPlaces(ctx, clonesOnThisPc(ctx)).places) if (!orgs.some((o) => o.toLowerCase() === p.org.toLowerCase())) orgs.push(p.org);
  }
  if (!orgs.length) throw new AihubError(`which Azure DevOps organisation is story ${ref.id} in? run it with the story link: aihub story start https://dev.azure.com/<organisation>/<project>/_workitems/edit/${ref.id}`);
  for (const org of orgs) {
    const c = clientFor(ctx, org);
    let rels: { rel: string; url: string }[];
    try {
      rels = (await c.getOrg<{ relations?: { rel: string; url: string }[] }>(`wit/workitems/${ref.id}`, { $expand: "relations", "api-version": "7.1" })).relations ?? [];
    } catch {
      continue; // not in this organisation (or not readable): the next one
    }
    const ids = new Set<string>();
    for (const r of rels) {
      if (r.rel !== "ArtifactLink") continue;
      const m = /^vstfs:\/\/\/Git\/(?:Ref|PullRequestId)\/([^/]+)\/([^/]+)\//i.exec(decodeURIComponent(r.url));
      if (m) ids.add(m[2].toLowerCase());
    }
    if (!ids.size) return { org, names: [] };
    const all = (await c.getOrg<{ value?: { id: string; name: string }[] }>("git/repositories", { "api-version": "7.1" })).value ?? [];
    return { org, names: all.filter((r) => ids.has(r.id.toLowerCase())).map((r) => r.name) };
  }
  throw new AihubError(`story ${ref.id} was not found in ${orgs.join(", ")}: run it with the story link (aihub story start https://dev.azure.com/<organisation>/<project>/_workitems/edit/${ref.id})`);
}

const flag = (args: string[], name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

/** What `cwd` is in: a work tree (a clone or a linked worktree), a main clone without a work tree, or no repository. Files only. */
export function placeOf(cwd: string): { kind: "worktree" } | { kind: "bare"; clone: string } | { kind: "none" } {
  let d = resolve(cwd);
  for (let i = 0; i < 40; i++) {
    if (existsSync(join(d, ".git"))) return mainGitDir(d)?.bare ? { kind: "bare", clone: d } : { kind: "worktree" };
    if (isBareDir(d)) return { kind: "bare", clone: basename(d) === ".bare" ? dirname(d) : d };
    const up = dirname(d);
    if (up === d) break;
    d = up;
  }
  return { kind: "none" };
}

/** The organisation and project a link in the arguments names (a PR, run, work item or repository link), lower case. */
export function placeInArgs(args: string[]): { org: string; project: string } | undefined {
  for (const a of args) {
    const m = /^https?:\/\/(?:[^@/]+@)?(?:dev\.azure\.com\/([^/]+)|([^./]+)\.visualstudio\.com(?:\/DefaultCollection)?)\/([^/?#]+)\//i.exec(a.trim());
    if (m) return { org: decodeURIComponent(m[1] ?? m[2]).toLowerCase(), project: decodeURIComponent(m[3]).toLowerCase() };
  }
  return undefined;
}

/** Reads that need a repository only for its organisation and project; outside one they run in a clone (readOutsideRepo). */
const NEEDS_A_CLONE: Record<string, string[]> = {
  pr: ["explain", "checks", "show"],
  review: ["show"],
  comments: ["get"],
  robot: ["logs"],
  pipeline: ["logs", "log", "status", "runs", "show", "follow", "poll", "def", "since-green", "timeline", "tests", "coverage", "vars", "compare", "artifacts"],
  story: ["recall", "context"],
};

const projectOf = (c: { key?: string }) => (c.key ?? "").split("/").slice(0, 2).join("/");

/** `robot logs --file <output.xml>` reads a file on this PC: it needs no repository and runs where it was started. */
export const readsAFile = (name: string, args: string[]): boolean => name === "robot" && args[0] === "logs" && args.some((a) => a === "--file" || a.startsWith("--file="));

/**
 * A read that needs a repository only for its organisation and project (`pr explain --pr 12`, `pipeline logs --run 812`,
 * `robot logs --run <link>`, `story recall`), started outside any repository (most chats start in the home folder): it runs
 * in a clone on this PC of the project the link names, or of the only project the clones on this PC are in, and says so in
 * one line. Otherwise it runs as it is (a run link or --project needs no clone); when it then fails on "not a git
 * repository", noRepoLine says what to pass. Files only, no process.
 */
export function readOutsideRepo(name: string, args: string[], ctx: Ctx): Ctx {
  if (!NEEDS_A_CLONE[name]?.includes(args[0] ?? "") || args.includes("--project") || readsAFile(name, args)) return ctx;
  if (placeOf(ctx.cwd).kind !== "none" || findSet(ctx.cwd)) return ctx;
  const link = placeInArgs(args);
  const clones = clonesOnThisPc(ctx).filter((c) => c.key && existsSync(join(c.path, ".git")));
  const match = link ? clones.filter((c) => projectOf(c) === `${link.org}/${link.project}`) : clones;
  if (new Set(match.map(projectOf)).size !== 1) return ctx;
  const c = match[0];
  ctx.err(`note: not in a repository: ran in ${c.path} (project ${c.key!.split("/")[1]})`);
  return { ...ctx, cwd: c.path };
}

const numberAfter = (args: string[], name: string): number | undefined => {
  const i = args.indexOf(name);
  const v = i >= 0 ? args[i + 1] : args.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);
  return v && /^!?\d+$/.test(v) ? Number(v.replace("!", "")) : undefined;
};

/**
 * The same read with a bare number (`pr explain --pr 12`, `pipeline logs --run 812`) when the clones on this PC are in
 * several projects: a number does not name its project, so aihub asks Azure DevOps where it is (a pull request: one request
 * per organisation; a run: one per project, side by side) and runs in a clone of that project, of the pull request's own
 * repository when it is here. Nothing found, or no sign-in: the context stays as it is and noRepoLine says what to pass.
 */
export async function findOutsideRepo(name: string, args: string[], ctx: Ctx): Promise<Ctx> {
  if (!NEEDS_A_CLONE[name]?.includes(args[0] ?? "") || args.includes("--project") || placeInArgs(args)) return ctx;
  if (placeOf(ctx.cwd).kind !== "none" || findSet(ctx.cwd)) return ctx;
  const pr = numberAfter(args, "--pr");
  const run = pr === undefined ? numberAfter(args, "--run") : undefined;
  if (pr === undefined && run === undefined) return ctx;
  const clones = clonesOnThisPc(ctx).filter((c) => c.key && existsSync(join(c.path, ".git")));
  const projects = [...new Set(clones.map(projectOf))];
  if (projects.length < 2) return ctx;
  let project: string | undefined;
  let repo: string | undefined;
  if (pr !== undefined) {
    for (const org of [...new Set(projects.map((p) => p.split("/")[0]))]) {
      try {
        const found = await clientFor(ctx, org).getOrg<{ repository?: { name?: string; project?: { name?: string } } }>(`git/pullrequests/${pr}`, { "api-version": "7.1" });
        if (!found.repository?.project?.name) continue;
        project = `${org}/${found.repository.project.name}`.toLowerCase();
        repo = found.repository.name?.toLowerCase();
        break;
      } catch {
        /* not in this organisation, or not readable: the next one */
      }
    }
  } else {
    const hits = await Promise.all(
      projects.map(async (p) => {
        const [org, proj] = p.split("/");
        try {
          await clientFor(ctx, org, proj).get(`build/builds/${run}`);
          return p;
        } catch {
          return undefined;
        }
      }),
    );
    project = hits.find(Boolean);
  }
  const inProject = clones.filter((c) => projectOf(c) === project);
  const c = inProject.find((x) => repo && x.key!.split("/")[2] === repo) ?? inProject[0];
  if (!c) return ctx;
  ctx.err(`note: not in a repository: ${pr !== undefined ? `pull request ${pr}` : `run ${run}`} is in project ${c.key!.split("/")[1]}; ran in ${c.path}`);
  return { ...ctx, cwd: c.path };
}

/** "not a git repository" outside every repository: one line with what to pass instead (the clones' projects when several). */
export function noRepoLine(name: string, args: string[], ctx: Ctx): string {
  const what = `aihub ${name}${args[0] && !args[0].startsWith("-") ? ` ${args[0]}` : ""}`;
  const projects = [...new Set(clonesOnThisPc(ctx).filter((c) => c.key).map((c) => projectOf(c).split("/")[1]))];
  const where = projects.length > 1 ? `; the clones on this PC are in ${projects.length} projects (${projects.slice(0, 4).join(", ")})` : "";
  return `${what} needs a repository of the project and this folder is none${where}: pass the link (it names the project), or cd into a clone of the project first`;
}

/** The context (and arguments) a command runs with; unchanged when the folder is a work tree or the command needs none. */
export async function repoHere(name: string, args0: string[], ctx: Ctx): Promise<{ ctx: Ctx; args: string[]; moved?: "bare" | "story" }> {
  const { args, ref } = normaliseStoryArgs(name, args0);
  const place = OWN_PLACE.has(name) ? { kind: "worktree" as const } : placeOf(ctx.cwd);
  if (place.kind === "worktree") return { ctx, args };
  const storyStart = name === "story" && args[0] === "start";
  if (place.kind === "bare") {
    const w = workTreeFor(place.clone);
    ctx.err(`note: ${place.clone} is a clone without a work tree: ran in its worktree ${w.path}${w.made ? ` (made on ${w.branch})` : ""}`);
    return { ctx: { ...ctx, cwd: w.path, storyWorktree: storyStart }, args: storyStart ? noCheckout(args) : args, moved: "bare" };
  }
  // a worktree set folder has its own rules (the set file names its repositories)
  if (name !== "story" || !ref || !["start", "open"].includes(args[0]) || findSet(ctx.cwd)) return { ctx, args };
  // the story's set is on this PC already: open reopens it as it is; start runs in its worktree (no Azure DevOps lookup)
  const have = (await import("./storyBranches.js")).storySetOnThisPc(ctx, ref.id);
  if (have) {
    if (!storyStart) return { ctx, args };
    const p = have.repos.find((r) => r.exists)!.path;
    ctx.err(`note: not in a repository: story ${ref.id} has its worktree ${p}; ran there`);
    return { ctx: { ...ctx, cwd: p, storyWorktree: true }, args: noCheckout(args), moved: "story" };
  }
  // outside a repository: the story's repositories, found on this PC (also bare clones) or cloned
  const given = repoList(flag(args, "--repos"));
  const { org, names } = given.length ? { org: ref.org ?? resolveOrgOr(ctx), names: given } : await storyRepoNames(ctx, ref);
  if (!names.length) throw new AihubError(`story ${ref.id} has no linked branch or pull request yet, so its repository is unknown: run aihub story ${args[0]} --id ${ref.id} --repos <repository> (the names: aihub repos list${org ? ` --org ${org}` : ""})`);
  const found = await cloneOutsideRepo(ctx, names, { org });
  const bad = found.filter((f) => f.status === "failed");
  if (bad.length) throw new AihubError(bad.map((b) => `${b.repo}: ${b.error}`).join("; "));
  const first = workTreeFor(found[0].path);
  ctx.err(`note: not in a repository: story ${ref.id} is in ${found.map((f) => f.repo).join(", ")}; ran in ${first.path}`);
  let out = args;
  if (found.length > 1 && !given.length) out = [...out, "--repos", found.map((f) => f.path).join(",")];
  // the user's own worktree is never switched to the story branch: the story gets its own worktree (set)
  if (storyStart) out = noCheckout(out);
  return { ctx: { ...ctx, cwd: first.path, storyWorktree: storyStart }, args: out, moved: "story" };
}

/** story start in a worktree aihub chose: that worktree keeps its branch; the story gets its own worktree after the start. */
const noCheckout = (args: string[]): string[] => (args.includes("--checkout") || args.includes("--no-checkout") ? args : [...args, "--no-checkout"]);

function resolveOrgOr(ctx: Ctx): string | undefined {
  try {
    return resolveOrg(ctx);
  } catch {
    return undefined;
  }
}
