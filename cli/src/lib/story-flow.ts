import { branchRef, findActivePr, repoDefaultBranch, type AdoClient, type PullRequest } from "./ado.js";
import { ensureBranch, findStoryBranchName, findStoryBranchNames } from "./branches.js";
import { repoClient, type Ctx } from "./context.js";
import { AihubError } from "./errors.js";
import { currentBranch, originDefaultBranch } from "./git.js";
import { hasTrackedChanges, isAncestor, isDirty, listWorktrees, mustGit, refSha, samePath, tryGit, unpushedCount } from "./gitx.js";
import { clientForDir, resolveRepoDirs, type RepoDir } from "./repos.js";
import { fetchOrigins } from "./parallel.js";
import { branchTargetFor, loadTeam, teamTargetFor, type TeamConfig } from "./team.js";
import { detectGroup, pickState, type Detection } from "./team-detect.js";
import { missingSetting } from "./team-guide.js";
import { linkBranch, storyWorktreesFileFor, updateStoryWorktrees } from "./storyWorktrees.js";
import {
  addArtifactLink,
  branchArtifact,
  getWorkItem,
  isProtected,
  prArtifact,
  repoInfo,
  setWorkItemState,
  storyBranchName,
  storyStates,
  workItemTypeStates,
  type StoryStates,
  type WorkItem,
} from "./workitems.js";

/** The base of a branch: the given one, else team.yaml (the `branches.targets` rule for `branch`, then the repository's defaultTarget), else the default branch. */
export async function baseFor(dir: string, client: AdoClient, team: TeamConfig, override?: string, branch?: string): Promise<string> {
  return override ?? teamTargetFor(team, client.remote.repo, branch) ?? (originDefaultBranch(dir) || undefined) ?? (await repoDefaultBranch(client)) ?? "main";
}

function targets(ctx: Ctx, repos: string[] | undefined, root: string, team: TeamConfig, extraRoot?: string): RepoDir[] {
  const list = repos?.length ? repos : [];
  if (!list.length) return [{ name: clientForDir(ctx, root).remote.repo, dir: root }];
  return resolveRepoDirs(list, root, team, extraRoot ? [extraRoot] : [], ctx.env);
}

const stateIs = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

type StateKey = "active" | "finished";

/** What team.yaml names, else what the process of this work item type says (cached by detectGroup), without asking. */
async function stateHint(ctx: Ctx, root: string, team: TeamConfig, wi: WorkItem, key: StateKey, client?: AdoClient): Promise<{ named?: string; found?: Detection }> {
  const named = ((team.workItems as { states?: Partial<StoryStates> } | undefined)?.states ?? {})[key];
  if (named) return { named };
  // a work item from another project of the organisation has that project's process: its states are read there
  if (wi.type && client && otherProject(client, wi)) return { found: await statesOfItemProject(client, wi, key) };
  const found = wi.type ? (await detectGroup(ctx, root, "workItems", { storyType: wi.type })).find((d) => d.key === `workItems.states.${key}`) : undefined;
  return { found };
}

const otherProject = (client: AdoClient, wi: WorkItem) => !!wi.project && wi.project.toLowerCase() !== client.remote.project.toLowerCase();

/** The client for the work item's own project (states, types); the repository's client otherwise. */
export const itemClient = (client: AdoClient, wi: WorkItem) => (otherProject(client, wi) ? client.forProject(wi.project!) : client);

async function statesOfItemProject(client: AdoClient, wi: WorkItem, key: StateKey): Promise<Detection | undefined> {
  const list = await workItemTypeStates(itemClient(client, wi), wi.type);
  if (!list) return undefined;
  const cat = key === "active" ? "InProgress" : "Completed";
  const names = list.filter((x) => x.category === cat).map((x) => x.name);
  if (!names.length) return undefined;
  const pick = pickState(`workItems.states.${key}`, names);
  return { key: `workItems.states.${key}`, value: pick ?? names[0], confidence: names.length === 1 || pick ? "sure" : "guess", source: `states of ${wi.type} in ${wi.project}`, choices: names };
}

/**
 * The state to set, checked before anything is created.
 * Named in team.yaml (workItems.states): must exist for the work item type. Not named: the only state of the category
 * InProgress (active) or Completed (finished) of the type; more than one is a question for the user (exit 3,
 * "aihub team set ..."). When Azure DevOps does not answer, the default name is used as before.
 */
export async function resolveStoryState(ctx: Ctx, root: string, client: AdoClient, team: TeamConfig, wi: WorkItem, key: StateKey): Promise<string> {
  const { named, found } = await stateHint(ctx, root, team, wi, key, client);
  if (named) {
    const list = wi.type ? await workItemTypeStates(itemClient(client, wi), wi.type) : undefined;
    if (!list) return named;
    const hit = list.find((x) => stateIs(x.name, named));
    if (!hit) {
      throw new AihubError(
        `workItems.states.${key} '${named}' in team.yaml does not exist for ${wi.type} (this project uses: ${list.map((x) => x.name).join(", ")}); nothing was created`,
      );
    }
    return hit.name;
  }
  if (!found) return storyStates(team)[key];
  if (found.confidence === "guess") throw missingSetting(`workItems.states.${key}`, found.choices ?? [String(found.value)]);
  return String(found.value);
}

/** True when the work item already is in one of the states of this kind (named, detected or a candidate): nothing to set. */
async function alreadyIn(ctx: Ctx, root: string, team: TeamConfig, wi: WorkItem, key: StateKey, client?: AdoClient): Promise<boolean> {
  if (stateIs(wi.state, storyStates(team)[key])) return true;
  const { named, found } = await stateHint(ctx, root, team, wi, key, client);
  const names = named ? [named] : [...(found?.choices ?? []), ...(found ? [String(found.value)] : [])];
  return names.some((n) => stateIs(wi.state, n));
}

/** A state the user chose for this start: the name as the process writes it, or a clear error with the states there are. */
async function checkedState(client: AdoClient, wi: WorkItem, state: string): Promise<string> {
  const list = wi.type ? await workItemTypeStates(itemClient(client, wi), wi.type) : undefined;
  if (!list) return state;
  const hit = list.find((x) => stateIs(x.name, state));
  if (!hit) throw new AihubError(`state '${state}' does not exist for ${wi.type} (this project uses: ${list.map((x) => x.name).join(", ")}); nothing was created`);
  return hit.name;
}

export interface StartOpts {
  id: number;
  repos?: string[];
  base?: string;
  root?: string;
  checkout?: boolean;
  noCheckout?: boolean;
  json?: boolean;
  /** the state the user picked for this start (the choice list after a needsSetting answer); must exist for the type */
  activeState?: string;
}

export async function startStory(ctx: Ctx, o: StartOpts): Promise<string> {
  const { root, client: mainClient } = repoClient(ctx);
  const team = loadTeam(root);
  // while the work item and its state are read: every repository fetches (async git, at the same time) and each repository's
  // id is read. A fetch makes no branch, so a wrong or unclear state still stops before anything is created
  let repos: RepoDir[] = [];
  let noTargets: unknown;
  try {
    repos = targets(ctx, o.repos, root, team, o.root);
  } catch (e) {
    noTargets = e; // said after the work item, as before
  }
  const fetched = fetchOrigins(repos.map((r) => r.dir), ctx.env);
  fetched.catch(() => undefined);
  const infos = repos.map((r) => {
    const p = repoInfo(clientForDir(ctx, r.dir));
    p.catch(() => undefined); // awaited in the loop below, where a failure stops the command as before
    return p;
  });
  const wi = await getWorkItem(mainClient, o.id);
  if (!wi.title) throw new AihubError(`work item ${o.id} not found or has no title`);
  // the state first: a wrong or unclear state must stop before a branch is created, pushed or linked
  const needsState = !(await alreadyIn(ctx, root, team, wi, "active", mainClient)) && !(await alreadyIn(ctx, root, team, wi, "finished", mainClient));
  const active = needsState ? (o.activeState ? await checkedState(mainClient, wi, o.activeState) : await resolveStoryState(ctx, root, mainClient, team, wi, "active")) : undefined;
  const single = !o.repos?.length;
  const lines: string[] = [];
  const results: Record<string, unknown>[] = [];

  if (noTargets) throw noTargets;
  await fetched;
  // the branches and the links on the one work item stay one after the other
  for (const [i, r] of repos.entries()) {
    const client = clientForDir(ctx, r.dir);
    const branch = findStoryBranchName(r.dir, o.id, storyBranchName(team, o.id, wi.title)) ?? storyBranchName(team, o.id, wi.title);
    const base = await baseFor(r.dir, client, team, o.base, branch);
    const e = ensureBranch(r.dir, branch, base);
    const info = await infos[i];
    const linked = await addArtifactLink(mainClient, wi, branchArtifact(info, branch), "Branch");
    // the branch you start a story on is its star in this repository (story-worktrees.json, shared with the extensions)
    markStarted(r.dir, o.id, branch);
    let checkedOut = false;
    if ((o.checkout ?? (single && !o.noCheckout)) && currentBranch(r.dir) !== branch) {
      if (hasTrackedChanges(r.dir)) lines.push(`${r.name}: kept branch '${currentBranch(r.dir)}' checked out (uncommitted changes)`);
      else {
        mustGit(r.dir, ["switch", branch]);
        checkedOut = true;
      }
    }
    results.push({ repo: r.name, branch, base, created: e.created, pushed: e.pushed, linked, checkedOut });
    lines.push(`${r.name}: ${e.created ? "created" : "reused"} '${branch}' from ${base}${e.pushed ? ", pushed" : ""}${linked ? ", linked to the story" : ", already linked"}${checkedOut ? ", checked out" : ""}`);
  }

  let stateText = `state stays ${wi.state}`;
  if (active && !stateIs(wi.state, active)) {
    await setWorkItemState(mainClient, o.id, active);
    stateText = `state ${wi.state} -> ${active}`;
    // not named in team.yaml: say where it came from and how to choose another
    if (!o.activeState && !(team.workItems as { states?: { active?: string } } | undefined)?.states?.active) stateText += ` (the active state of the process; to choose another: aihub team set workItems.states.active "<state>")`;
  }
  lines.push(`story ${o.id} '${wi.title}': ${stateText}`);
  // "start" is only the start: implementing is a separate request of the user
  if (!o.json) lines.push(`Done: story ${o.id} is started. Implementing is a separate request (the user says "bouw story ${o.id}"); end the answer here, without a question.`);
  return o.json ? JSON.stringify({ story: o.id, title: wi.title, state: stateText, repos: results }) : lines.join("\n");
}

export interface LinkOpts {
  id: number;
  branch?: string;
  json?: boolean;
}

export async function linkStory(ctx: Ctx, o: LinkOpts): Promise<string> {
  const { root, client } = repoClient(ctx);
  const branch = o.branch ?? currentBranch(root);
  const wi = await getWorkItem(client, o.id);
  const info = await repoInfo(client);
  const out: string[] = [];
  out.push((await addArtifactLink(client, wi, branchArtifact(info, branch), "Branch")) ? `branch '${branch}' linked to story ${o.id}` : `branch '${branch}' was already linked to story ${o.id}`);
  const pr = await findActivePr(client, branch);
  if (pr) {
    out.push((await addArtifactLink(client, wi, prArtifact(info, pr.pullRequestId), "Pull Request")) ? `PR !${pr.pullRequestId} linked` : `PR !${pr.pullRequestId} was already linked`);
  }
  return o.json ? JSON.stringify({ story: o.id, branch, pr: pr?.pullRequestId, messages: out }) : out.join("\n");
}

export interface FinishOpts {
  id: number;
  repos?: string[];
  root?: string;
  dryRun?: boolean;
  noState?: boolean;
  json?: boolean;
}

async function completedPr(client: AdoClient, branch: string): Promise<PullRequest | undefined> {
  const prs = await client.list<PullRequest & { closedDate?: string }>(`${client.repoPath()}/pullrequests`, {
    "searchCriteria.sourceRefName": branchRef(branch),
    "searchCriteria.status": "completed",
  });
  return prs.sort((a, b) => String(b.closedDate ?? "").localeCompare(String(a.closedDate ?? "")))[0];
}

/** Merged = the local/remote tip is contained in the PR's final source commit or in the target branch. */
function containedIn(dir: string, tip: string, mergedSha: string | undefined, base: string): boolean {
  if (!tip) return true;
  if (mergedSha && refSha(dir, mergedSha) && isAncestor(dir, tip, mergedSha)) return true;
  const b = refSha(dir, `refs/remotes/origin/${base}`) ? `origin/${base}` : base;
  return refSha(dir, b) !== "" && isAncestor(dir, tip, b);
}

export async function finishStory(ctx: Ctx, o: FinishOpts): Promise<string> {
  const { root, client: mainClient } = repoClient(ctx);
  const team = loadTeam(root);
  const wi = await getWorkItem(mainClient, o.id);
  const done = await alreadyIn(ctx, root, team, wi, "finished", mainClient);
  // resolved before any branch is deleted, so an unclear state stops the run while nothing has changed yet
  const finished = done || o.noState ? wi.state : await resolveStoryState(ctx, root, mainClient, team, wi, "finished");
  const lines: string[] = [];
  let allMerged = true;
  let anyBranch = false;
  const dry = !!o.dryRun;
  const act = (text: string) => lines.push(dry ? `would: ${text}` : text);

  const repos = targets(ctx, o.repos, root, team, o.root);
  // all repositories fetch at the same time; the rest (branches, links on the one work item) stays one after the other
  await fetchOrigins(repos.map((r) => r.dir), ctx.env);
  for (const r of repos) {
    const client = clientForDir(ctx, r.dir);
    const repoBase = await baseFor(r.dir, client, team);
    const names = findStoryBranchNames(r.dir, o.id).filter((n) => !isProtected(team, n));
    if (!names.length) {
      lines.push(`${r.name}: no branch for story ${o.id}`);
      continue;
    }
    for (const branch of names) {
      // where this branch went: its branches.targets rule, else the repository's target
      const base = branchTargetFor(team, branch)?.target ?? repoBase;
      anyBranch = true;
      const tag = `${r.name}/${branch}`;
      const active = await findActivePr(client, branch);
      if (active) {
        allMerged = false;
        lines.push(`${tag}: kept, PR !${active.pullRequestId} is still active`);
        continue;
      }
      const pr = await completedPr(client, branch);
      if (!pr) {
        allMerged = false;
        lines.push(`${tag}: kept, no completed pull request (not merged)`);
        continue;
      }
      const mergedSha = pr.lastMergeSourceCommit?.commitId;
      const localTip = refSha(r.dir, `refs/heads/${branch}`);
      const remoteTip = refSha(r.dir, `refs/remotes/origin/${branch}`);
      if (localTip && !containedIn(r.dir, localTip, mergedSha, base)) {
        allMerged = false;
        lines.push(`${tag}: kept, local commits are not in the merged PR !${pr.pullRequestId}`);
        continue;
      }
      if (remoteTip && !containedIn(r.dir, remoteTip, mergedSha, base)) {
        allMerged = false;
        lines.push(`${tag}: kept, the remote branch has commits that are not in the merged PR !${pr.pullRequestId}`);
        continue;
      }

      // worktrees on this branch: remove only when clean and pushed
      let blocked = false;
      for (const w of listWorktrees(r.dir)) {
        if (w.main || w.branch !== branch) continue;
        if (isDirty(w.path)) {
          blocked = true;
          lines.push(`${tag}: worktree ${w.path} kept, it has uncommitted changes`);
        } else if (unpushedCount(w.path) > 0) {
          blocked = true;
          lines.push(`${tag}: worktree ${w.path} kept, it has unpushed commits`);
        } else {
          act(`removed worktree ${w.path}`);
          if (!dry) mustGit(r.dir, ["worktree", "remove", w.path]);
        }
      }
      if (blocked) {
        allMerged = false;
        continue;
      }

      if (localTip) {
        const cur = tryGit(r.dir, ["rev-parse", "--abbrev-ref", "HEAD"]).out.trim();
        if (cur === branch) {
          if (isDirty(r.dir)) {
            allMerged = false;
            lines.push(`${tag}: kept checked out, uncommitted changes`);
            continue;
          }
          act(`switched ${r.name} to ${base}`);
          if (!dry) {
            if (refSha(r.dir, `refs/heads/${base}`)) {
              mustGit(r.dir, ["switch", base]);
              tryGit(r.dir, ["merge", "--ff-only", `origin/${base}`]);
            } else mustGit(r.dir, ["switch", "-c", base, `origin/${base}`]);
          }
        }
        act(`deleted local branch ${branch}`);
        if (!dry) mustGit(r.dir, ["branch", "-D", branch]);
      }
      if (remoteTip) {
        act(`deleted remote branch ${branch}`);
        if (!dry) mustGit(r.dir, ["push", "origin", "--delete", branch]);
      }
      if (!localTip && !remoteTip) lines.push(`${tag}: nothing to delete`);
      lines.push(`${tag}: merged by PR !${pr.pullRequestId}`);
    }
  }

  if (anyBranch && allMerged && !o.noState) {
    if (done) lines.push(`story ${o.id}: already ${wi.state}`);
    else {
      act(`story ${o.id} state ${wi.state} -> ${finished}`);
      if (!dry) await setWorkItemState(mainClient, o.id, finished);
    }
  } else if (anyBranch) lines.push(`story ${o.id}: state not changed (not everything is merged)`);
  return o.json ? JSON.stringify({ story: o.id, dryRun: dry, lines }) : lines.join("\n");
}

export type { WorkItem };
export { samePath };

function markStarted(dir: string, storyId: number, branch: string): void {
  try {
    const file = storyWorktreesFileFor(dir);
    if (file) updateStoryWorktrees(file, (d) => linkBranch(d, { storyId, branch, current: true }, Date.now()));
  } catch {
    /* a newer or broken file is reported by `aihub story branches`; starting the story goes on */
  }
}