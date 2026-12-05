import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { ensureBranch, findStoryBranchName } from "./branches.js";
import { repoClient, type Ctx } from "./context.js";
import { repoRoot } from "./git.js";
import { AihubError } from "./errors.js";
import { excludeAihubFiles, listWorktrees, mustGit, pruneIfSafe, refSha, samePath, tryGit, unpushedCount } from "./gitx.js";
import { clientForDir, resolveRepoDirs } from "./repos.js";
import { fetchOrigins, gitRawAsync, parallelRepos, perRepository } from "./parallel.js";
import { findSet } from "./setInfo.js";
import { baseFor } from "./story-flow.js";
import { loadTeam } from "./team.js";
import { getWorkItem, storyBranchName } from "./workitems.js";
import { storyFolderFor, storyIdFromBranch, worktreePathFor } from "./storyWorktrees.js";
import { findDirLinks, removeDirLink, restoreDirLinks } from "./safeWorktree.js";
import { MAKER_SET, readJsonText, readSetFile, repoBranch, withSetLock, writeAtomic, writeSetFile, type SetMeta } from "./setFile.js";
import { checkExisting, moveExisting, readWhenExists, recreateExisting, type WhenExists } from "./existingWorktree.js";
import { guardLocalFiles } from "./localFiles.js";

const META = ".aihub-set.json";

export { writeSetMeta, type SetMeta } from "./setFile.js";

export function defaultSetsRoot(repoRoot: string): string {
  return join(dirname(repoRoot), "worktrees");
}

export const slugOfBranch = (branch: string) => branch.replace(/[\\/:*?"<>|\s]+/g, "-").replace(/^-+|-+$/g, "") || "branch";

/** The folder of a story under the sets root: an older `story-<id>` folder, else `<id>-<slug>` (story-worktrees layout). */
export function setFolder(root: string, story: number, branch = ""): string {
  const legacy = join(root, `story-${story}`);
  if (existsSync(legacy)) return legacy;
  const folders = existsSync(root) ? readdirSync(root) : [];
  return storyFolderFor({ root, storyId: story, branch, storyFolders: folders });
}

/** The identity of a set in `.aihub-set.json`: story, branch and group. */
const sameSet = (a: Pick<SetMeta, "story" | "branch" | "group">, b: Pick<SetMeta, "story" | "branch" | "group">) => a.story === b.story && a.branch === b.branch && (a.group ?? "") === (b.group ?? "");

/**
 * Writes the set `id` of `.aihub-set.json` as `change` makes it from the file as it is NOW (read again under the set lock), so a set,
 * a repository or a name another command wrote while this one fetched or ran git is kept. `change` gets the set as it is now
 * (undefined: not in the file) and returns the new one, or undefined to drop it. The other sets keep their place.
 */
function updateSetLocked(folder: string, id: Pick<SetMeta, "story" | "branch" | "group">, change: (now: SetMeta | undefined) => SetMeta | undefined): void {
  withSetLock(folder, () => {
    const p = join(folder, META);
    const top = existsSync(p) ? (JSON.parse(readJsonText(p)) as SetMeta) : undefined;
    const sets = top ? [{ ...top, others: undefined }, ...(top.others ?? [])] : [];
    const at = sets.findIndex((x) => sameSet(x, id));
    const next = change(at >= 0 ? sets[at] : undefined);
    const strip = (m: SetMeta): SetMeta => {
      const { others: _o, ...rest } = m;
      return rest as SetMeta;
    };
    const out = sets.map(strip);
    if (at >= 0) next ? (out[at] = strip(next)) : out.splice(at, 1);
    else if (next) out.unshift(strip(next));
    if (!out.length) return void rmSync(p, { force: true });
    writeAtomic(p, JSON.stringify({ ...out[0], ...(out.length > 1 ? { others: out.slice(1) } : {}) }, null, 2));
  });
}

export interface CreateSetOpts {
  story: number;
  repos: string[];
  root?: string;
  branch?: string;
  /** a repository's own branch (`--branch-for b=feature/2-y`), else `branch` */
  branches?: Record<string, string>;
  base?: string;
  json?: boolean;
  /** a branch whose worktree is elsewhere: move, reuse or recreate it (else the personal preference, else ask) */
  existing?: Exclude<WhenExists, "ask">;
  discardLocalWork?: boolean;
  /** the command to repeat with --existing in the question */
  again?: string;
}

export async function createSet(ctx: Ctx, o: CreateSetOpts): Promise<string> {
  if (!o.repos.length) throw new AihubError("--repos needs at least one repository name");
  const { root, client } = repoClient(ctx);
  const team = loadTeam(root);
  const setsRoot = resolve(o.root ?? defaultSetsRoot(root));
  const dirs = resolveRepoDirs(o.repos, root, team, [], ctx.env);
  let folder = setFolder(setsRoot, o.story, o.branch ?? "");
  let metaPath = join(folder, META);
  const meta: SetMeta = existsSync(metaPath)
    ? (JSON.parse(readJsonText(metaPath)) as SetMeta)
    : { story: o.story, branch: o.branch ?? "", repos: [] };

  let branch = o.branch ?? meta.branch;
  if (!branch) {
    for (const d of dirs) {
      branch = findStoryBranchName(d.dir, o.story) ?? "";
      if (branch) break;
    }
  }
  if (!branch) {
    const wi = await getWorkItem(client, o.story);
    if (!wi.title) throw new AihubError(`work item ${o.story} not found; pass --branch <name>`);
    branch = storyBranchName(team, o.story, wi.title);
  }
  // an existing set keeps its branch: another --branch only puts the new repositories on that branch (repos[].branch)
  if (!meta.branch) meta.branch = branch;
  if (!existsSync(metaPath)) {
    // the folder name takes the slug of the branch now that it is known
    folder = setFolder(setsRoot, o.story, branch);
    metaPath = join(folder, META);
  }
  if (!existsSync(metaPath) && readSetFile(folder)?.kind === "maker") {
    throw new AihubError(`${folder} holds a set in the extension's format (.worktree-set.json); add repositories to it from inside that set: aihub worktree add --repos ${o.repos.join(",")}`);
  }

  // what each repository becomes; a branch with a worktree elsewhere is asked about before anything is created
  const todo = dirs.filter((d) => !meta.repos.some((r) => r.name === d.name)).map((d) => {
    const own = o.branches?.[d.name] ?? branch;
    return { d, own, path: worktreePathFor({ root: setsRoot, storyId: o.story, repo: d.name, branch: own, storyFolders: [basename(folder)], exists: existsSync }) };
  });
  const again = o.again ?? `aihub worktree create --story ${o.story} --repos ${o.repos.join(",")} --branch ${branch}`;
  const policy = o.existing ?? readWhenExists(ctx.env);
  const lists = checkExisting(todo.map((t) => ({ repo: t.d.name, source: t.d.dir, branch: t.own, target: t.path })), { folder, policy, again });
  mkdirSync(folder, { recursive: true });
  const lines: string[] = [];
  // the set as it is in the file now, with the repositories this command added: never the snapshot read before the fetch
  const added: SetMeta["repos"] = [];
  const id = { story: meta.story, branch: meta.branch, group: meta.group };
  const save = () =>
    updateSetLocked(folder, id, (now) => {
      const { others: _o, ...mine } = meta;
      const base = now ?? (mine as SetMeta);
      const repos = [...base.repos.filter((r) => !added.some((a) => a.name === r.name)), ...added];
      return { ...(mine as SetMeta), ...base, branch: meta.branch, repos };
    });
  for (const d of dirs) if (meta.repos.some((r) => r.name === d.name)) lines.push(`${d.name}: already in the set`);
  // all repositories fetch at the same time, before the first worktree is made
  await fetchOrigins(todo.map((t) => t.d.dir), ctx.env);
  for (const { d, own, path } of todo) {
    const busy = (lists.get(d.dir) ?? listWorktrees(d.dir)).find((w) => w.branch === own);
    if (busy?.main) {
      throw new AihubError(`branch '${own}' is already checked out in ${busy.path}; switch that checkout to another branch first (nothing was changed)`);
    }
    if (busy) {
      // the question was asked (checkExisting); here the answer: reuse it there, move it here, or recreate it here
      const how = policy === "ask" ? "reuse" : policy;
      const inside = samePath(dirname(busy.path), folder);
      if (inside || how === "reuse") {
        added.push({ name: d.name, source: d.dir, path: busy.path, ...(own !== meta.branch ? { branch: own } : {}) });
        lines.push(`${d.name}: worktree ${busy.path} on '${own}' reused`);
        save();
        continue;
      }
      const p = how === "move" ? moveExisting(d.dir, own, busy.path, path, again) : recreateExisting(d.dir, own, busy.path, path, { discard: o.discardLocalWork, again });
      if (!p.ok) throw new AihubError(`${d.name}: ${p.note}`);
      added.push({ name: d.name, source: d.dir, path, ...(own !== meta.branch ? { branch: own } : {}) });
      lines.push(`${d.name}: ${p.note}`);
      save();
      continue;
    }
    const base = await baseFor(d.dir, clientForDir(ctx, d.dir), team, o.base, own);
    const e = ensureBranch(d.dir, own, base);
    mustGit(d.dir, ["worktree", "add", path, own]);
    excludeAihubFiles(d.dir);
    added.push({ name: d.name, source: d.dir, path, ...(own !== meta.branch ? { branch: own } : {}) });
    lines.push(`${d.name}: worktree ${path} on '${own}'${e.created ? ` (new, from ${base})` : ""}`);
    save();
  }
  save();
  lines.unshift(`set for story ${o.story}: ${folder}`);
  const saved = readSetFile(folder);
  const out = saved && sameSet(saved.top, meta) ? { ...saved.top, others: undefined } : { ...meta, repos: [...meta.repos, ...added] };
  return o.json ? JSON.stringify({ folder, ...out }) : lines.join("\n");
}

/** The sets under a root: `.aihub-set.json` and the extension's `.worktree-set.json`. */
export function readSets(setsRoot: string): { folder: string; meta: SetMeta }[] {
  if (!existsSync(setsRoot)) return [];
  const out: { folder: string; meta: SetMeta }[] = [];
  for (const e of readdirSync(setsRoot, { withFileTypes: true })) {
    const f = e.isDirectory() ? readSetFile(join(setsRoot, e.name)) : undefined;
    if (f) out.push({ folder: join(setsRoot, e.name), meta: f.top });
  }
  return out;
}

/** clean, dirty, N unpushed, missing, or "not a git work tree" (a folder left over from a half-failed removal): never throws. */
async function statusAsync(path: string): Promise<string> {
  if (!existsSync(path)) return "missing";
  const st = await gitRawAsync(path, ["status", "--porcelain"]);
  if (st.status !== 0) return "not a git work tree";
  const parts: string[] = [];
  if (st.stdout.trim()) parts.push("dirty");
  const rl = await gitRawAsync(path, ["rev-list", "--count", "HEAD", "--not", "--remotes"]);
  const n = rl.status === 0 ? Number(rl.stdout.trim()) || 0 : 0;
  if (n) parts.push(`${n} unpushed`);
  return parts.join(", ") || "clean";
}

export async function listSets(ctx: Ctx, o: { root?: string; json?: boolean }): Promise<string> {
  const root = repoRoot(ctx.cwd);
  const here = o.root ? undefined : findSet(ctx.cwd);
  const sets = readSets(resolve(o.root ?? (here ? dirname(here.folder) : defaultSetsRoot(root))));
  // every repository of every set at the same time (one git process per clone at a time)
  const paths = sets.flatMap((s) => s.meta.repos.map((r) => r.path));
  const found = await perRepository(paths, (p) => (existsSync(p) ? p : dirname(p)), parallelRepos(ctx.env), statusAsync);
  const byPath = new Map(paths.map((p, i) => [p, found[i]]));
  const status = (p: string) => byPath.get(p) ?? "missing";
  if (o.json) return JSON.stringify(sets.map((s) => ({ folder: s.folder, ...s.meta, status: s.meta.repos.map((r) => ({ name: r.name, branch: repoBranch(s.meta, r), status: status(r.path) })) })));
  if (!sets.length) return "no worktree sets";
  return sets
    .map((s) => `story ${s.meta.story} '${s.meta.branch}' ${s.folder}\n` + s.meta.repos.map((r) => `  ${r.name}${repoBranch(s.meta, r) !== s.meta.branch ? ` on '${repoBranch(s.meta, r)}'` : ""}: ${status(r.path)}`).join("\n"))
    .join("\n");
}

/**
 * One worktree of a set removed, never with work in it: uncommitted changes, unpushed commits or a folder that is not
 * a worktree of its source keep it (removed false, the reason in the line). Folder links (a node_modules junction) go
 * first: git would empty the folder they point to. The branch stays.
 */
export function removeWorktreeSafely(r: { name: string; source: string; path: string }, branch: string, o: { discardLocalWork?: boolean; env?: NodeJS.ProcessEnv } = {}): { removed: boolean; line: string } {
  if (!existsSync(r.path)) {
    // a folder on a drive or share that is not there right now is not "gone": it stays in the set
    if (!existsSync(dirname(r.path))) return { removed: false, line: `${r.name}: kept, ${r.path} cannot be reached (drive or share not available); try again when it is back` };
    pruneIfSafe(r.source);
    return { removed: true, line: `${r.name}: worktree already gone` };
  }
  const listed = listWorktrees(r.source);
  // a set entry that IS the main clone (a story branch that was checked out there and reused): never removable, it only leaves the set
  if (listed.some((w) => w.main && samePath(w.path, r.path))) return { removed: true, line: `${r.name}: the main clone ${r.path} stays where it is; it is no longer part of the set` };
  const known = listed.some((w) => samePath(w.path, r.path));
  const links = known ? findDirLinks(r.path) : [];
  const linkSet = new Set(links.map((l) => l.rel.replace(/\\/g, "/")));
  const dirty = known && tryGit(r.path, ["status", "--porcelain"]).out.split("\n").filter(Boolean).some((l) => !linkSet.has(l.slice(3).replace(/\/$/, "")));
  const unpushed = unpushedCount(r.path);
  if (!known || dirty || unpushed) return { removed: false, line: `${r.name}: kept, ${!known ? "not a worktree of its source repository" : dirty ? "uncommitted changes" : `${unpushed} unpushed commit(s)`}` };
  // ignored local files (.env, notes) are saved first, or refuse the removal when they are too big (see localFiles.ts)
  const saved = guardLocalFiles(r.path, r.source, { discard: o.discardLocalWork, env: o.env });
  if (!saved.ok) return { removed: false, line: `${r.name}: kept, ${saved.note}` };
  for (const l of links) removeDirLink(join(r.path, l.rel));
  const gone = tryGit(r.source, ["worktree", "remove", r.path]);
  if (!gone.ok) {
    // git refused (a locked worktree, a file open in an editor): the worktree stays, so its folder links come back
    restoreDirLinks(r.path, links);
    return { removed: false, line: `${r.name}: kept, ${gone.err.split("\n")[0] || "git worktree remove failed"}` };
  }
  return { removed: true, line: `${r.name}: worktree removed (branch '${branch}' kept)${saved.note ? `; ${saved.note}` : ""}` };
}

export function removeSet(ctx: Ctx, o: { story?: number; branch?: string; root?: string; folder?: string; json?: boolean; discardLocalWork?: boolean }): string {
  // --folder names the set itself: no repository (and no sets root) is needed, so it also works from a folder that is no clone
  const setsRoot = o.folder ? resolve(o.folder, "..") : resolve(o.root ?? defaultSetsRoot(repoRoot(ctx.cwd)));
  // a story branch opened with `worktree open` lives in its story folder, next to the other sets of that story
  const storyId = o.story ?? (o.branch ? storyIdFromBranch(o.branch) : undefined);
  const byBranch = join(setsRoot, slugOfBranch(o.branch ?? ""));
  // --folder names the set folder itself (the menus know it from the scan); else it is found from the story or the branch
  const folder = o.folder ? resolve(o.folder) : o.story ? setFolder(setsRoot, o.story) : storyId && !existsSync(join(byBranch, META)) ? setFolder(setsRoot, storyId, o.branch) : byBranch;
  // the extension's own format (.worktree-set.json) is a set too: same checks, same result
  const maker = !existsSync(join(folder, META)) && readSetFile(folder)?.kind === "maker";
  const metaPath = join(folder, maker ? MAKER_SET : META);
  if (!existsSync(metaPath)) throw new AihubError(o.folder ? `no worktree set in ${folder}` : `no worktree set for ${o.story ? `story ${o.story}` : `branch '${o.branch}'`} under ${setsRoot}`);
  const top = maker ? readSetFile(folder)!.top : (JSON.parse(readJsonText(metaPath)) as SetMeta);
  const all = [{ ...top, others: undefined }, ...(top.others ?? [])];
  // naming a branch or a story that is not in this folder (anymore) removes nothing: never "the top set instead"
  const named = o.branch ? (s: SetMeta) => s.branch === o.branch : o.story ? (s: SetMeta) => s.story === o.story : undefined;
  const meta = named ? all.find(named) : all[0];
  if (!meta) throw new AihubError(`no worktree set for ${o.branch ? `branch '${o.branch}'` : `story ${o.story}`} in ${folder}${all.length ? ` (it holds: ${all.map((s) => `'${s.branch}'`).join(", ")})` : ""}; nothing was removed`);
  const rest = all.filter((s) => s !== meta);
  const lines: string[] = [];
  const left: SetMeta["repos"] = [];
  for (const r of meta.repos) {
    // one failing repository (a locked worktree, a submodule) keeps only itself in the set; the others are still handled
    let x: { removed: boolean; line: string };
    try {
      x = removeWorktreeSafely(r, repoBranch(meta, r), { discardLocalWork: o.discardLocalWork, env: ctx.env });
    } catch (e) {
      x = { removed: false, line: `${r.name}: kept, ${(e as Error).message.split("\n")[0]}` };
    }
    if (!x.removed) left.push(r);
    lines.push(x.line);
  }
  const key = (r: { path: string }) => resolve(folder, r.path).toLowerCase();
  const gone = new Set(meta.repos.filter((r) => !left.includes(r)).map(key));
  let removedAll = !left.length;
  if (maker) {
    if (left.length) writeSetFile(folder, "maker", { ...meta, repos: left });
  } else {
    // the file as it is now (read again under the set lock): a set or repository another command added meanwhile stays
    updateSetLocked(folder, meta, (now) => {
      const repos = (now ?? meta).repos.filter((r) => !gone.has(key(r)));
      removedAll = !repos.length;
      return repos.length ? { ...(now ?? meta), repos } : undefined;
    });
  }
  if (!removedAll) {
    lines.push(left.length ? `set kept: ${left.length} worktree(s) need attention` : "set kept: another command added worktree(s) to it meanwhile");
  } else {
    // the workspace file is the set's own (a hand-edited set file may name another one)
    if (meta.workspace && dirname(resolve(meta.workspace)).toLowerCase() === resolve(folder).toLowerCase()) rmSync(meta.workspace, { force: true });
    if (maker) rmSync(metaPath, { force: true });
    if (!existsSync(metaPath)) {
      try {
        rmdirSync(folder);
      } catch {
        lines.push(`folder ${folder} not removed: it holds other files`);
      }
    }
    lines.push(`set ${o.story ? `for story ${o.story}` : `'${meta.branch}'`} removed`);
  }
  return o.json ? JSON.stringify({ story: o.story ?? 0, branch: meta.branch, lines, kept: left.map((r) => r.name) }) : lines.join("\n");
}

export { refSha };
