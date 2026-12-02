import { branchRef, type AdoClient, type PullRequest } from "./ado.js";
import { NOT_SIGNED_IN } from "./auth.js";
import { reviewersOf, type Reviewer } from "./prList.js";
import { getThreads } from "./comments.js";
import { isOpenThread, reviewLine, syncReviewTodos } from "./reviewTodos.js";
import { repoClientAt, type Ctx } from "./context.js";
import { rememberCommonDir } from "./aihubDir.js";
import { workItemFromBranch } from "./git.js";
import { repoState } from "./gitx.js";
import { readNotes } from "./notes.js";
import { ago, lastStep } from "./resume.js";
import { latestPerDefinition, selectBuilds, type Build } from "./pipeline.js";
import { findSet } from "./setInfo.js";
import { loadTeam } from "./team.js";
import { getWorkItem, isProtected } from "./workitems.js";

export type Checks = "none" | "running" | "green" | "red";

export interface Status {
  repo: string;
  branch: string;
  /** false: no credential, so story, PR, pipeline and threads were not read (one warning says how to sign in). */
  signedIn: boolean;
  story: { id: number; title: string; state: string } | null;
  pr: { id: number; title: string; status: string; draft: boolean; url: string; reviewers: Reviewer[] } | null;
  pipeline: { name: string; state: string }[];
  checks: Checks;
  openThreads: number;
  /** the open review threads that just became (or again are) to-do points, in one line (aihub status only) */
  review?: string;
  dirty: boolean;
  unpushed: number;
  notes: number;
  /** The last aihub step on this branch from the local journal (what status --resume shows), and the latest private note. */
  last?: { command: string; status: "ok" | "failed"; result: string; at: string; ago: string };
  note?: string;
  done: string[];
  next: string;
  warnings: string[];
  /** The worktree set this checkout belongs to (aihub worktree create): commit, pr create, pipeline follow and status take --all-repos there. */
  set?: { story: number; branch: string; group?: string; total: number; repos: string[]; /** a repository whose own branch is not the set's branch */ branches?: Record<string, string>; /** each repository's folder: the agent uses these paths as they are */ paths: Record<string, string> };
}

const stateOf = (b: Build) => (b.status === "completed" ? (b.result ?? "completed") : (b.status ?? "unknown"));

export function checksOf(builds: Build[]): Checks {
  if (!builds.length) return "none";
  if (builds.some((b) => b.status !== "completed")) return "running";
  return builds.every((b) => b.result === "succeeded" || b.result === "partiallySucceeded") ? "green" : "red";
}

/** The next step of the story-run flow for a state; the order is the flow's order. */
export interface StepInput {
  branch: string;
  story: Status["story"];
  pr: { id: number; draft: boolean } | null;
  checks: Checks;
  openThreads: number;
  dirty: boolean;
  unpushed: number;
  protectedBranch: boolean;
  prCompleted: boolean;
}

export function nextStep(s: StepInput): { done: string[]; next: string } {
  const done: string[] = [];
  if (s.story) done.push(`story ${s.story.id} started on branch ${s.branch}`);
  if (s.prCompleted) {
    done.push("pull request completed");
    return { done, next: "story-finish: clean up the branch and close the story (aihub story finish --id N)" };
  }
  if (s.protectedBranch || !s.story) {
    return {
      done,
      next: s.protectedBranch
        ? `on '${s.branch}', no feature branch: start a story (aihub story start --id N) or switch to the story branch`
        : "no story id in the branch name: link it (aihub story link --id N) or start the story (aihub story start --id N)",
    };
  }
  if (s.dirty) return { done, next: "commit the open changes with your own git, then continue (implement)" };
  if (s.unpushed > 0 && !s.pr) return { done, next: "push the branch and create the PR (aihub pr create)" };
  if (!s.pr) {
    return { done, next: "implement the story, then create the PR (aihub pr create)" };
  }
  done.push(`PR !${s.pr.id} open${s.pr.draft ? " (draft)" : ""}`);
  if (s.unpushed > 0) return { done, next: "push the new commits (git push), then watch the pipeline (aihub pipeline follow)" };
  if (s.checks === "running") return { done, next: "wait for the pipeline: aihub pipeline follow" };
  if (s.checks === "red") return { done, next: "fix the failing pipeline: aihub pipeline follow shows the failed step (skill pipeline)" };
  if (s.checks === "green") done.push("pipeline green");
  if (s.openThreads > 0) return { done, next: `process ${s.openThreads} open review thread(s) (aihub comments get): fix, commit, reply and resolve (skill review)` };
  if (s.checks === "none") return { done, next: "no pipeline run found yet: check aihub pipeline status, or ask for review" };
  return { done, next: "green and no open threads: report to the user; completing the PR is story-finish and their call" };
}

/** The active pull request of the branch, else its last completed one: one read of the branch's pull requests (was two). */
async function branchPrs(client: AdoClient, branch: string): Promise<{ active?: PullRequest; completed?: PullRequest }> {
  const prs = await client.list<PullRequest>(`${client.repoPath()}/pullrequests`, {
    "searchCriteria.sourceRefName": branchRef(branch),
    "searchCriteria.status": "all",
  });
  return { active: prs.find((p) => p.status === "active"), completed: prs.find((p) => p.status === "completed") };
}

/** `reviewTodos`: the open review threads go on the chat's to-do list when the user asked for one, and Sonar findings are named (aihub status; the threads are read anyway). */
export async function getStatus(ctx: Ctx, o: { reviewTodos?: boolean } = {}): Promise<Status> {
  // root, branch, changes and unpushed commits in two git calls (status --porcelain=v2 --branch)
  const git = repoState(ctx.cwd);
  const { root, branch } = git;
  rememberCommonDir(root, git.commonDir);
  const { client } = repoClientAt(ctx, root);
  const team = loadTeam(root);
  const warnings: string[] = [];

  // without a credential every remote read would fail the same way: say so once and only read the local state
  let signedIn = await client.signIn().then(
    () => true,
    (e: Error) => (warnings.push(`sign-in: ${e.message}`), false),
  );
  // a credential that Azure DevOps refuses (expired PAT) also stops the remaining reads after the first answer
  const remote = async <T>(what: string, fn: () => Promise<T>): Promise<T | undefined> => {
    if (!signedIn) return undefined;
    try {
      return await fn();
    } catch (e) {
      const message = (e as Error).message;
      // reads that ran side by side and were refused the same way: only the first says so
      if (!message.includes(NOT_SIGNED_IN)) warnings.push(`${what}: ${message}`);
      else if (signedIn) {
        signedIn = false;
        warnings.push(`${what}: ${message}`);
      }
      return undefined;
    }
  };

  const storyId = workItemFromBranch(branch);
  // the work item and the active pull request side by side; then the builds and the threads side by side
  const [wi, prs] = await Promise.all([storyId ? remote("story", () => getWorkItem(client, storyId)) : undefined, remote("pull request", () => branchPrs(client, branch))]);
  const active = prs?.active;
  // the work item could not be read (not signed in, no access): the title the set file keeps, else "(unknown)"
  const setTitle = storyId && !wi?.title ? findSet(ctx.cwd)?.storyTitle : undefined;
  const story = storyId ? { id: storyId, title: wi?.title ?? (setTitle || "(unknown)"), state: wi?.state ?? "?" } : null;

  const [done, sel, threads] = await Promise.all([
    !active ? prs?.completed : undefined,
    active ? remote("pipeline", () => selectBuilds(client, root, { pr: String(active.pullRequestId) })) : story ? remote("pipeline", () => selectBuilds(client, root, { branch })) : undefined,
    active ? remote("threads", () => getThreads(client, active.pullRequestId, undefined, true)) : undefined,
  ]);
  const pr = active ?? done;
  const latest = latestPerDefinition(sel?.builds ?? []);
  const checks = checksOf(latest);

  const openThreads = threads?.filter(isOpenThread).length ?? 0;
  let review: string | undefined;
  if (o.reviewTodos && active && threads) {
    try {
      const sync = syncReviewTodos(ctx, active.pullRequestId, threads);
      // without a to-do list the status's own next step names the reviewers' threads: only the Sonar lines are extra
      review = (sync.off ? reviewLine(sync).split("\n").filter((l) => l.startsWith("sonar:")).join("\n") : reviewLine(sync)) || undefined;
    } catch {
      /* the to-do list is a convenience; the status is the answer */
    }
  }
  const { dirty, unpushed } = git;
  const branchNotes = readNotes(root, branch);
  const notes = branchNotes.length;
  const note = branchNotes[branchNotes.length - 1]?.text.replace(/\s+/g, " ").slice(0, 200);
  const step0 = lastStep(root, branch, storyId);
  const last = step0 ? { command: step0.command, status: step0.status, result: step0.result, at: step0.at, ago: ago(step0.at, (ctx.now ?? Date.now)(), false) } : undefined;
  const prCompleted = !!done;

  const step = nextStep({
    branch,
    story,
    pr: active ? { id: active.pullRequestId, draft: !!active.isDraft } : null,
    checks,
    openThreads,
    dirty,
    unpushed,
    protectedBranch: isProtected(team, branch),
    prCompleted,
  });

  return {
    repo: client.remote.repo,
    branch,
    signedIn,
    story,
    pr: pr ? { id: pr.pullRequestId, title: pr.title, status: pr.status, draft: !!pr.isDraft, url: client.prUrl(pr.pullRequestId), reviewers: reviewersOf(pr as { reviewers?: { displayName?: string; vote?: number; isRequired?: boolean }[] }) } : null,
    pipeline: latest.map((b) => ({ name: b.definition?.name ?? "pipeline", state: stateOf(b) })),
    checks,
    openThreads,
    ...(review ? { review } : {}),
    dirty,
    unpushed,
    notes,
    ...(last ? { last } : {}),
    ...(note ? { note } : {}),
    done: step.done,
    next: signedIn ? step.next : "sign in to Azure DevOps (az login, or set AIHUB_ADO_PAT), then run aihub status again",
    warnings,
    set: ((x) => (x ? { story: x.story, branch: x.branch, group: x.group, total: x.total, repos: x.repos.map((r) => r.name), paths: Object.fromEntries(x.repos.map((r) => [r.name, r.path])), ...(((b) => (Object.keys(b).length ? { branches: b } : {}))(Object.fromEntries(x.repos.filter((r) => r.branch !== x.branch).map((r) => [r.name, r.branch])))) } : undefined))(findSet(root)),
  };
}

/** The repositories of a set with their folders: a path the agent typed itself went outside the set and stopped a run (kern6). */
export function setFoldersLine(paths: Record<string, string>): string {
  return `Repository folders (use these paths as they are, never type or change one): ${Object.entries(paths).map(([n, p]) => `${n} = ${p}`).join("; ")}`;
}

export function formatStatus(s: Status): string {
  const L: string[] = [];
  L.push(`${s.repo} @ ${s.branch}`);
  if (s.set) L.push(`Set: ${s.set.story ? `story-${s.set.story}` : (s.set.group ?? s.set.branch)} with ${s.set.repos.map((n) => (s.set!.branches?.[n] ? `${n} (${s.set!.branches[n]})` : n)).join(", ")}: use --all-repos with commit, pr create, pr update, pipeline follow and status to do every repository at once${s.set.total > s.set.repos.length ? `; ${s.set.total - s.set.repos.length} repository(ies) in the set file have no worktree: aihub worktree repair` : ""}`);
  if (s.set) L.push(setFoldersLine(s.set.paths));
  L.push(s.story ? `Story: ${s.story.id} ${s.story.title} [${s.story.state}]` : "Story: none linked");
  L.push(s.pr ? `PR: !${s.pr.id} ${s.pr.title} [${s.pr.status}${s.pr.draft ? ", draft" : ""}] ${s.pr.url}` : "PR: none");
  if (s.pipeline.length) L.push(`Pipeline: ${s.pipeline.map((p) => `${p.name} ${p.state}`).join("; ")}`);
  if (s.pr) L.push(`Open threads: ${s.openThreads}`);
  if (s.review) L.push(s.review);
  L.push(`Working tree: ${s.dirty ? "uncommitted changes" : "clean"}${s.unpushed ? `, ${s.unpushed} unpushed commit(s)` : ""}${s.notes ? `, ${s.notes} private note(s)` : ""}`);
  if (s.last) L.push(`Last time: ${s.last.command} -> ${s.last.status === "ok" ? "" : "FAILED: "}${s.last.result} (${s.last.ago})`);
  if (s.note) L.push(`Note: ${s.note}`);
  if (s.done.length) L.push(`Done: ${s.done.join("; ")}`);
  L.push(`Next step: ${s.next}`);
  for (const w of s.warnings) L.push(`(could not read ${w})`);
  return L.join("\n");
}
