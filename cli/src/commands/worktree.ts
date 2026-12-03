import type { Ctx } from "../lib/context.js";
import { AihubError } from "../lib/errors.js";
import { branchFor, list, optInt, parseFlags, posInt, repoList } from "../lib/cliargs.js";
import { findGroup, groupDirs, listGroups, removeGroup, resolveRepos, saveGroup, saveTeamGroup } from "../lib/repoGroups.js";
import { addToSet, currentBranches, dropFromSet, formatOpenSet, listBranches, openSet, repairSet, type OpenMode, type OpenSetResult, type OpenWindow } from "../lib/repoSet.js";
import { createSet, listSets, removeSet } from "../lib/worktree.js";
import { listEverything } from "../lib/allSets.js";
import { findSet } from "../lib/setInfo.js";
import { machineFolders } from "../lib/machineFolders.js";
import { readLookIn, resetLookIn, writeLookIn } from "../lib/machineScan.js";
import { pathKey } from "../lib/recentUse.js";
import { existingFlag, orChoice, orChoiceAsync, readWhenExists, WHEN_EXISTS, writeWhenExists } from "../lib/existingWorktree.js";
import { againOf } from "../lib/repoSet.js";
import { formatCleanup, formatRemoved, listCleanup, removeCleanup, rowsForPaths, staleAfterDays, staleSets } from "../lib/worktreeCleanup.js";

const USAGE =
  "usage: aihub worktree create|list|remove --story <id> [--repos a,b] [--branch-for b=<branch>] [--root <folder>] | worktree open --group <name> | --repos a,b,c --branch <b> [--from <target>] [--mode worktree|switch] [--window new|this] [--story <id>] [--branch-for b=<branch>,c=<branch>] [--from-for b=<target>,c=<target>] [--new-set] [--existing move|reuse|recreate [--discard-local-work]] | worktree list --all [--refresh] [--json] | worktree look-in [add <folder>|remove <folder>|reset] | worktree when-exists [ask|move|reuse|recreate] | worktree add --repos d [--branch <b>] [--from <target>] | worktree drop --repos d | worktree repair | worktree branches --group <name> | --repos a,b | worktree groups list|save <name> --repos a,b|remove <name> | worktree remove --branch <b> | --folder <set folder> | worktree cleanup [--json] [--repos a,b] [--remove p1,p2 [--delete-branch]]";

export async function run(argv: string[], ctx: Ctx): Promise<void> {
  const [sub, ...rest] = argv;
  if (sub === "groups") return groups(rest, ctx);
  if (sub === "look-in") return lookIn(rest, ctx);
  if (sub === "when-exists") {
    // a personal preference (not team.yaml): what to do when the branch already has a worktree elsewhere
    const value = rest.find((a) => !a.startsWith("-"));
    const now = value ? writeWhenExists(ctx.env, value) : readWhenExists(ctx.env);
    return void ctx.out(`when a worktree already exists: ${now}${value ? " (saved for you, not for the team)" : ""} (choices: ${WHEN_EXISTS.join(", ")})`);
  }
  const v = parseFlags(rest, {
    story: { type: "string" },
    repos: { type: "string" },
    group: { type: "string" },
    root: { type: "string" },
    folder: { type: "string" },
    branch: { type: "string" },
    "branch-for": { type: "string" },
    "from-for": { type: "string" },
    base: { type: "string" },
    from: { type: "string" },
    mode: { type: "string" },
    window: { type: "string" },
    "new-set": { type: "boolean" },
    title: { type: "string" },
    "instructions-file": { type: "string" },
    name: { type: "string" },
    id: { type: "string" },
    existing: { type: "string" },
    "discard-local-work": { type: "boolean" },
    json: { type: "boolean" },
    remove: { type: "string" },
    "delete-branch": { type: "boolean" },
    "no-size": { type: "boolean" },
    offline: { type: "boolean" },
    all: { type: "boolean" },
    refresh: { type: "boolean" },
  });
  const root = v.root as string | undefined;
  const json = !!v.json;
  // the answer to "worktree already exists", and the command the question repeats
  const ex = { existing: existingFlag(v.existing), discardLocalWork: !!v["discard-local-work"], again: againOf(["worktree", ...argv]) };
  if (sub === "create") {
    const r = await orChoiceAsync(json, ctx.out, () => createSet(ctx, { story: posInt(v.story, "--story"), repos: repoList(v.repos), root, branch: v.branch as string | undefined, branches: branchFor(v["branch-for"]), base: v.base as string | undefined, json, ...ex }));
    if (r !== undefined) ctx.out(r);
  } else if (sub === "list") {
    // --all: every set and repository on this PC, whichever folder this runs in
    // outside any repository or set (a chat in the home folder): the sets and clones on this PC, not "not a git repository"
    const nowhere = !v.all && !root && (await import("../lib/repoHere.js")).placeOf(ctx.cwd).kind === "none" && !findSet(ctx.cwd);
    if (nowhere && !json) ctx.out("not in a repository: the sets and clones on this PC (aihub worktree list --all)");
    ctx.out(v.all || nowhere ? listEverything(ctx, { json, refresh: !!v.refresh }) : await listSets(ctx, { root, json }));
  } else if (sub === "remove") {
    ctx.out(removeSet(ctx, { story: optInt(v.story, "--story"), branch: v.branch as string | undefined, root, folder: v.folder as string | undefined, json, discardLocalWork: ex.discardLocalWork }));
  } else if (sub === "rename" || sub === "link-story") {
    const { renameSet, linkSetToStory } = await import("../lib/setName.js");
    const folder = (v.folder as string | undefined) ?? ctx.cwd;
    ctx.out(sub === "rename" ? renameSet(ctx, { folder, name: v.name as string | undefined, json }) : linkSetToStory(ctx, { folder, story: posInt(v.id ?? v.story, "--id"), json }));
  } else if (sub === "open") {
    // no --mode: worktree for a new set; inside a set, naming some of its repositories switches them in place
    const mode = v.mode as string | undefined;
    const window = (v.window as string | undefined) ?? "new";
    if (mode !== undefined && mode !== "worktree" && mode !== "switch") throw new AihubError("--mode must be worktree or switch");
    if (window !== "new" && window !== "this" && window !== "none") throw new AihubError("--window must be new, this or none");
    const r = orChoice(json, ctx.out, () => openSet(ctx, { group: v.group as string | undefined, repos: repoList(v.repos), branch: String(v.branch ?? ""), from: (v.from ?? v.base) as string | undefined, mode: mode as OpenMode | undefined, window: window as OpenWindow, root, storyId: optInt(v.story, "--story"), newSet: !!v["new-set"], branches: branchFor(v["branch-for"]), froms: branchFor(v["from-for"]), title: v.title as string | undefined, instructionsFile: v["instructions-file"] as string | undefined, ...ex }));
    if (!r) return;
    ctx.out(json ? JSON.stringify(r) : formatOpenSet(r));
    const bad = r.repos.filter((x) => !x.ok).length;
    // --json is for programs (the VS Code extension): the table says which repositories failed, so the exit code stays 0
    if (bad && !json) throw new AihubError(`${bad} of ${r.repos.length} repositories need attention (the others are open)`);
  } else if (sub === "add" || sub === "drop" || sub === "repair") {
    // inside a set: a repository in or out, or the worktrees the set file lacks; the window stays
    const r: OpenSetResult | undefined = orChoice(json, ctx.out, () =>
      sub === "add" ? addToSet(ctx, { repos: repoList(v.repos), branch: v.branch as string | undefined, from: (v.from ?? v.base) as string | undefined, ...ex }) : sub === "drop" ? dropFromSet(ctx, { repos: repoList(v.repos), discardLocalWork: ex.discardLocalWork }) : repairSet(ctx, ex),
    );
    if (!r) return;
    ctx.out(json ? JSON.stringify(r) : formatOpenSet(r));
    const bad = r.repos.filter((x) => !x.ok).length;
    if (bad && !json) throw new AihubError(`${bad} of ${r.repos.length} repositories need attention`);
  } else if (sub === "cleanup") {
    // aihub worktree cleanup [--json] [--repos a,b] [--no-size] [--offline] [--remove p1,p2 [--delete-branch]]
    if (v.remove) {
      // only the named worktrees: no listing (status, size, PRs, stories) of every other worktree first
      const paths = String(v.remove).split(",").map((p) => p.trim()).filter(Boolean);
      const done = removeCleanup(rowsForPaths(paths), paths, { deleteBranch: !!v["delete-branch"], discardLocalWork: ex.discardLocalWork });
      ctx.out(json ? JSON.stringify({ removed: done, freedBytes: done.reduce((n, r) => n + r.freedBytes, 0) }) : formatRemoved(done));
    } else {
      const rows = await listCleanup(ctx, { repos: repoList(v.repos), sizes: !v["no-size"], offline: !!v.offline });
      ctx.out(json ? JSON.stringify({ worktrees: rows, preselected: rows.filter((r) => r.preselected).length, preselectedBytes: rows.filter((r) => r.preselected).reduce((n, r) => n + (r.sizeBytes ?? 0), 0), staleAfterDays: staleAfterDays(ctx.env), stale: rows.filter((r) => r.stale).length, sets: staleSets(rows) }) : formatCleanup(rows));
    }
  } else if (sub === "branches") {
    const dirs = v.group ? groupDirs(ctx, findGroup(ctx, String(v.group))).dirs : resolveRepos(ctx, repoList(v.repos));
    if (!dirs.length) throw new AihubError("--group <name> or --repos a,b needed");
    const rows = listBranches(dirs);
    ctx.out(json ? JSON.stringify({ repos: dirs.map((d) => d.name), current: currentBranches(dirs), branches: rows }) : rows.map((b) => `${b.name}  (${b.in.length}/${dirs.length}${b.missing.length ? `, missing in ${b.missing.join(", ")}` : ""})`).join("\n"));
  } else throw new AihubError(USAGE);
}

function groups(argv: string[], ctx: Ctx): void {
  const [sub, ...rest] = argv;
  const name = rest[0] && !rest[0].startsWith("-") ? rest[0] : undefined;
  const v = parseFlags(name ? rest.slice(1) : rest, { repos: { type: "string" }, team: { type: "boolean" }, json: { type: "boolean" } });
  if (sub === "save") {
    if (!name) throw new AihubError("usage: aihub worktree groups save <name> --repos a,b,c [--team]");
    // --team: in team.yaml of this repository (for everyone, commit it); else personal
    const g = v.team ? saveTeamGroup(ctx, name, repoList(v.repos)) : saveGroup(ctx, name, repoList(v.repos));
    return void ctx.out(v.json ? JSON.stringify(g) : `group ${g.name}: ${g.repos.map((r) => r.name).join(", ")}`);
  }
  if (sub === "remove") {
    if (!name) throw new AihubError("usage: aihub worktree groups remove <name>");
    return void ctx.out(removeGroup(ctx, name) ? `group ${name} removed` : `no saved group '${name}'`);
  }
  if (sub === "list" || sub === undefined) {
    const all = listGroups(ctx).map((g) => ({ ...g, ...(({ dirs, missing }) => ({ present: dirs.map((d) => d.name), missing }))(groupDirs(ctx, g)) }));
    return void ctx.out(v.json ? JSON.stringify(all) : all.length ? all.map((g) => `${g.name} (${g.source}): ${g.repos.map((r) => r.name).join(", ")}${g.missing.length ? `  [not on this PC: ${g.missing.join(", ")}]` : ""}`).join("\n") : "no repo groups; save one: aihub worktree groups save <name> --repos a,b,c");
  }
  throw new AihubError("usage: aihub worktree groups list|save <name> --repos a,b|remove <name>");
}

/** The folders looked in for repositories and sets (personal, in the config home); without a list the parents of what is known are used. */
function lookIn(argv: string[], ctx: Ctx): void {
  const [action, folder] = argv;
  if (action === "add" || action === "remove") {
    if (!folder) throw new AihubError(`usage: aihub worktree look-in ${action} <folder>`);
    const now = machineFolders(ctx.env, ctx.cwd);
    const same = (a: string, b: string) => pathKey(a) === pathKey(b);
    writeLookIn(ctx.env, action === "add" ? [...now, folder] : now.filter((f) => !same(f, folder)));
  } else if (action === "reset") resetLookIn(ctx.env);
  else if (action) throw new AihubError("usage: aihub worktree look-in [add <folder>|remove <folder>|reset]");
  const list = machineFolders(ctx.env, ctx.cwd);
  const head = readLookIn(ctx.env) ? "folders to look in (your list)" : "folders to look in (the parents of what is known; add one to make your own list)";
  ctx.out([`${head}:`, ...(list.length ? list.map((f) => `  ${f}`) : ["  (none)"])].join("\n"));
}
