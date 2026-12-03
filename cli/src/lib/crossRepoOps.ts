import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { getPr, shortBranch, type AdoClient } from "./ado.js";
import { repoClient, type Ctx } from "./context.js";
import { clientForRepo, crossRepoConfig, resolveRepo, storyPrs, type StoryPr } from "./crossRepo.js";
import { AihubError } from "./errors.js";
import { fetchBranch, git, gitRaw, withTempWorktree } from "./git.js";
import { anyGlob } from "./glob.js";
import { latestPerDefinition, type Build } from "./pipeline.js";
import { followBuild, queueRobot, robotDefinitionId, summarize } from "./robot.js";
import { codeKindOf, editSection, parseSections } from "./templates.js";
import { isProtected, loadTeam, readUtf8 } from "./team.js";
import { ADO_PARALLEL, pool } from "./pool.js";

// ---- status ------------------------------------------------------------------

export interface RepoStatus {
  repo: string;
  pr: number;
  title: string;
  branch: string;
  target: string;
  prStatus: string;
  ahead?: number;
  behind?: number;
  pipelines: { name: string; state: string }[];
  /** the runs could not be read (no access to that project's pipelines, ...): this row says so, the others still come */
  pipelinesError?: string;
  url: string;
}

const prStatusOf = (p: StoryPr) => (p.isDraft ? "draft" : p.status);

export async function crossStatus(ctx: Ctx, o: { story: number; json?: boolean; relations?: { rel: string; url: string }[] }): Promise<RepoStatus[]> {
  const { client } = repoClient(ctx);
  const prs = await storyPrs(client, o.story, { relations: o.relations });
  if (!prs.length) throw new AihubError(`story ${o.story} has no linked pull requests`);
  // two pull requests at a time, each with its branch stats and its builds side by side: at most ADO_PARALLEL requests in flight
  return pool(prs, Math.max(1, Math.floor(ADO_PARALLEL / 2)), async (p): Promise<RepoStatus> => {
    const repo = p.repository?.name ?? client.remote.repo;
    const c = clientForRepo(ctx, client.remote, repo);
    const branch = shortBranch(p.sourceRefName);
    const statsP = c.get<{ aheadCount?: number; behindCount?: number }>(`${c.repoPath()}/stats/branches`, { name: branch }).catch(() => undefined); // branch gone (merged and deleted)
    const q = async (branchName: string) => (await c.get<{ value?: Build[] }>("build/builds", { branchName, queryOrder: "queueTimeDescending", $top: 10 })).value ?? [];
    let pipelinesError: string | undefined;
    // one repository whose runs cannot be read must not hide the status of the others
    const buildsP = q(`refs/pull/${p.pullRequestId}/merge`)
      .then(async (b) => (b.length ? b : q(p.sourceRefName)))
      .catch((e: Error) => ((pipelinesError = e.message), [] as Build[]));
    const [s, builds] = await Promise.all([statsP, buildsP]);
    const ahead = s?.aheadCount;
    const behind = s?.behindCount;
    return {
      repo,
      pr: p.pullRequestId,
      title: p.title,
      branch,
      target: shortBranch(p.targetRefName),
      prStatus: prStatusOf(p),
      ahead,
      behind,
      pipelines: latestPerDefinition(builds).map((b) => ({ name: b.definition?.name ?? "pipeline", state: b.status === "completed" ? (b.result ?? "completed") : (b.status ?? "unknown") })),
      ...(pipelinesError ? { pipelinesError } : {}),
      url: c.prUrl(p.pullRequestId),
    };
  });
}

export function formatStatus(story: number, rows: RepoStatus[]): string {
  const lines = [`story ${story}: ${rows.length} pull request(s) in ${new Set(rows.map((r) => r.repo)).size} repo(s)`];
  for (const r of rows) {
    const ab = r.ahead === undefined ? "branch gone" : `ahead ${r.ahead} behind ${r.behind ?? 0}`;
    const pipes = r.pipelinesError ? `pipelines not readable: ${r.pipelinesError.split("\n")[0]}` : r.pipelines.length ? r.pipelines.map((p) => `${p.name} ${p.state}`).join(", ") : "no pipeline run";
    lines.push(`${r.repo}: ${r.branch} -> ${r.target}  ${ab}  PR !${r.pr} ${r.prStatus}  ${pipes}`);
    lines.push(`  ${r.url}`);
  }
  return lines.join("\n");
}

// ---- link-prs ----------------------------------------------------------------

export interface LinkResult {
  repo: string;
  pr: number;
  updated: boolean;
  /** this pull request could not be updated; the others still were */
  error?: string;
}

/** `repo!42` or `repo:42` */
export function parseRepoPr(s: string): { repo: string; id: number } {
  const m = /^(.+?)[!:#](\d+)$/.exec(s.trim());
  if (!m) throw new AihubError(`--pr '${s}' must look like repo!42`);
  return { repo: m[1], id: Number(m[2]) };
}

async function linkToStory(base: AdoClient, story: number, p: StoryPr): Promise<boolean> {
  const wi = await base.get<{ relations?: { rel: string; url: string }[] }>(`wit/workitems/${story}`, { $expand: "relations" });
  const has = (wi.relations ?? []).some((r) => r.rel === "ArtifactLink" && new RegExp(`PullRequestId/.*?(?:%2F|/)${p.pullRequestId}$`, "i").test(r.url));
  if (has) return false;
  const proj = p.repository?.project?.id;
  const repoId = p.repository?.id;
  if (!proj || !repoId) throw new AihubError(`cannot link PR !${p.pullRequestId} to story ${story}: the pull request has no repository id`);
  await base.jsonPatch("PATCH", `wit/workitems/${story}`, [
    { op: "add", path: "/relations/-", value: { rel: "ArtifactLink", url: `vstfs:///Git/PullRequestId/${proj}%2F${repoId}%2F${p.pullRequestId}`, attributes: { name: "Pull Request" } } },
  ]);
  return true;
}

export async function linkPrs(ctx: Ctx, o: { story: number; extra?: string[] }): Promise<{ results: LinkResult[]; linkedToStory: number[] }> {
  const { root, client } = repoClient(ctx);
  const team = loadTeam(root);
  const prs = await storyPrs(client, o.story);
  const linkedToStory: number[] = [];
  for (const e of o.extra ?? []) {
    const { repo, id } = parseRepoPr(e);
    const name = (team.repositories ?? []).find((r) => r.name?.toLowerCase() === repo.toLowerCase() || ((r as { aliases?: string[] }).aliases ?? []).some((a) => a.toLowerCase() === repo.toLowerCase()))?.name ?? repo;
    if (prs.some((p) => p.pullRequestId === id)) continue;
    const c = clientForRepo(ctx, client.remote, name);
    const pr = (await getPr(c, id)) as StoryPr;
    pr.repository = { ...(pr.repository ?? {}), name };
    if (await linkToStory(client, o.story, pr)) linkedToStory.push(id);
    prs.push(pr);
  }
  if (prs.length < 2) throw new AihubError(`story ${o.story} has ${prs.length} pull request(s); nothing to cross-link`);
  const defaultHeading = team.language === "nl" ? "Gerelateerde PR's" : "Related PRs";
  // the descriptions of the pull requests ADO_PARALLEL at a time; the results keep the order of the pull requests
  const results: LinkResult[] = await pool(prs, ADO_PARALLEL, async (p): Promise<LinkResult> => {
    const repo = p.repository?.name ?? client.remote.repo;
    const c = clientForRepo(ctx, client.remote, repo);
    const others = prs.filter((x) => x !== p);
    const list = others
      .map((x) => {
        const r = x.repository?.name ?? client.remote.repo;
        return `- [${r} !${x.pullRequestId}](${clientForRepo(ctx, client.remote, r).prUrl(x.pullRequestId)}) ${x.title} (${prStatusOf(x)})`;
      })
      .join("\n");
    const desc = p.description ?? "";
    const heading = parseSections(desc).sections.find((s) => codeKindOf(s.heading) === "linked")?.heading ?? defaultHeading;
    const next = editSection(desc, heading, { replace: list });
    if (next.trim() === desc.trim()) return { repo, pr: p.pullRequestId, updated: false };
    try {
      await c.patch(`${c.repoPath()}/pullrequests/${p.pullRequestId}`, { description: next });
    } catch (e) {
      // one pull request that cannot be written (no access, abandoned) must not hide which others were updated
      return { repo, pr: p.pullRequestId, updated: false, error: (e as Error).message };
    }
    return { repo, pr: p.pullRequestId, updated: true };
  });
  return { results, linkedToStory };
}

/**
 * aihub commit --pr --all-repos: the pull requests of one fix over several repositories, each listing the others in its linked
 * section (no story needed). Returns per PR "repo !id link".
 */
export async function linkPrsInDirs(ctx: Ctx, prs: { dir: string; id: number }[]): Promise<string[]> {
  const all = await pool(prs, ADO_PARALLEL, async (p) => {
    const { client, root } = repoClient({ ...ctx, cwd: p.dir });
    return { client, root, pr: (await getPr(client, p.id)) as StoryPr };
  });
  const team = loadTeam(all[0].root);
  const defaultHeading = team.language === "nl" ? "Gerelateerde PR's" : "Related PRs";
  await pool(all, ADO_PARALLEL, async (a) => {
    const list = all
      .filter((x) => x !== a)
      .map((x) => `- [${x.client.remote.repo} !${x.pr.pullRequestId}](${x.client.prUrl(x.pr.pullRequestId)}) ${x.pr.title}`)
      .join("\n");
    const desc = a.pr.description ?? "";
    const heading = parseSections(desc).sections.find((s) => codeKindOf(s.heading) === "linked")?.heading ?? defaultHeading;
    const next = editSection(desc, heading, { replace: list });
    if (next.trim() !== desc.trim()) await a.client.patch(`${a.client.repoPath()}/pullrequests/${a.pr.pullRequestId}`, { description: next });
  });
  return all.map((a) => `${a.client.remote.repo} !${a.pr.pullRequestId} ${a.client.prUrl(a.pr.pullRequestId)}`);
}

// ---- test resources ------------------------------------------------------------

export interface TestResourcesOpts {
  fromRepo?: string;
  toRepo?: string;
  target?: string;
  paths?: string;
  toPath?: string;
  messageFile?: string;
  runPipeline?: string;
  noFollow?: boolean;
  json?: boolean;
}

export interface TestResourcesResult {
  result: "ok" | "unchanged" | "failed" | "refused";
  detail: string;
  repo: string;
  branch: string;
  files: string[];
  build?: { id: number; result?: string; summary?: string };
}

export async function testResources(ctx: Ctx, o: TestResourcesOpts): Promise<TestResourcesResult> {
  const { root } = repoClient(ctx);
  const team = loadTeam(root);
  const cfg = crossRepoConfig(team);
  const fromName = o.fromRepo ?? cfg.testResources?.fromRepo;
  const toName = o.toRepo ?? cfg.testTarget?.repo;
  const target = o.target ?? cfg.testTarget?.branch;
  const paths = o.paths ? o.paths.split(",").map((s) => s.trim()).filter(Boolean) : (cfg.testResources?.paths ?? []);
  const toPath = (o.toPath ?? cfg.testResources?.toPath ?? "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!fromName) throw new AihubError("pass --from-repo (or set crossRepo.testResources.fromRepo in team.yaml)");
  if (!toName) throw new AihubError("pass --to-repo (or set crossRepo.testTarget.repo in team.yaml)");
  if (!target) throw new AihubError("pass --target <branch> (or set crossRepo.testTarget.branch in team.yaml)");
  if (!paths.length) throw new AihubError("pass --paths <glob,...> (or set crossRepo.testResources.paths in team.yaml)");
  if (isProtected(team, target)) {
    return { result: "refused", detail: `'${target}' is protected; test resources go to the active test branch, not a protected one`, repo: toName, branch: target, files: [] };
  }
  const a = resolveRepo(ctx, team, fromName);
  const b = resolveRepo(ctx, team, toName);
  try {
    if (a.root === b.root) throw new AihubError("--from-repo and --to-repo are the same repository");
    const listed = git(a.root, ["-c", "core.quotepath=false", "ls-files", "--cached", "--others", "--exclude-standard"]).split("\n").filter(Boolean);
    const files = [...new Set(listed)].filter((f) => anyGlob(paths, f));
    if (!files.length) throw new AihubError(`no file in ${a.name} matches ${paths.join(", ")}`);
    if (!fetchBranch(b.root, target)) {
      return { result: "failed", detail: `branch '${target}' not found on origin of ${b.name}`, repo: b.name, branch: target, files: [] };
    }
    const message = o.messageFile ? readUtf8(o.messageFile).trim() : `test: add test resources from ${a.name}`;
    const res = await withTempWorktree(b.root, `origin/${target}`, (wt): TestResourcesResult => {
      const dests: string[] = [];
      for (const f of files) {
        const dest = toPath ? `${toPath}/${f}` : f;
        mkdirSync(dirname(join(wt, dest)), { recursive: true });
        copyFileSync(join(a.root, f), join(wt, dest));
        dests.push(dest);
      }
      git(wt, ["add", "-A", "--", ...dests]);
      if (gitRaw(wt, ["diff", "--cached", "--quiet"]).status === 0) {
        return { result: "unchanged", detail: `${b.name}/${target} already has these resources`, repo: b.name, branch: target, files: dests };
      }
      const cr = gitRaw(wt, ["commit", "-q", "-m", message]);
      if (cr.status !== 0) return { result: "failed", detail: `commit failed: ${cr.stderr.split("\n")[0]}`, repo: b.name, branch: target, files: dests };
      const push = gitRaw(wt, ["push", "--quiet", "origin", `HEAD:refs/heads/${target}`]);
      if (push.status !== 0) return { result: "failed", detail: `push to '${target}' rejected: ${push.stderr.split("\n").pop()}`, repo: b.name, branch: target, files: dests };
      return { result: "ok", detail: `pushed ${dests.length} file(s) to ${b.name}/${target}`, repo: b.name, branch: target, files: dests };
    });
    if (o.runPipeline && (res.result === "ok" || res.result === "unchanged")) {
      const def = await robotDefinitionId(b.client, o.runPipeline);
      const queued = await queueRobot(b.client, { definitionId: def, branch: target });
      res.build = { id: queued.id };
      if (!o.noFollow) {
        const done = await followBuild(b.client, queued.id, 15_000);
        res.build = { id: done.id, result: done.result, summary: await summarize(b.client, done) };
        if (done.result !== "succeeded") {
          res.result = "failed";
          res.detail += `; pipeline ${o.runPipeline} ${done.result ?? done.status}`;
        }
      }
    }
    return res;
  } finally {
    a.release();
    b.release();
  }
}
