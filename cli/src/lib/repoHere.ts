import { AdoClient } from "./ado.js";
import { makeAuth } from "./auth.js";
import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isBareDir, mainGitDir, workTreeFor } from "./bareClone.js";
import { resolveOrg } from "./browse/core.js";
import { cloneOutsideRepo, clonesOnThisPc, knownPlaces } from "./cloneOutside.js";
import type { Ctx } from "./context.js";
import { AihubError } from "./errors.js";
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

const clientFor = (ctx: Ctx, org: string) =>
  new AdoClient({ org, project: "", repo: "", orgUrl: `https://dev.azure.com/${encodeURIComponent(org)}` }, makeAuth({ env: ctx.env, exec: ctx.exec, cacheFile: ctx.tokenCache }), ctx.fetch);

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
  const given = (flag(args, "--repos") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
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
