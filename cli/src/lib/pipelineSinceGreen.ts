// `aihub pipeline since-green --run <id|link>`: what changed since the last green run of the same pipeline. A failed
// integration test is nearly always explained by that diff, so it is the first step of a fix: the last green run on the
// same branch, else on the target branch (staging), and per repository the run checked out the commits and pull requests
// in between, the ones named in the error first.
import { basename } from "node:path";
import { shortBranch, type AdoClient } from "./ado.js";
import type { Ctx } from "./context.js";
import { errorLines, parseRunRef, pipelineLogs, runClientFor, type Build } from "./pipeline.js";
import { commitsBetween, groupChanges, pullRequestsOf, short, storyText, type Change } from "./sinceGreen.js";
import { loadTeamNear, teamTargetFor } from "./team.js";

/** How many succeeded runs per branch are read to find the last one before the failed run. */
const LOOK_BACK = 20;

type RunBuild = Build & { repository?: { id?: string; name?: string } };

export interface RunRepo {
  alias: string;
  /** repository id (from the run) */
  id?: string;
  name: string;
  version: string;
  /** the branch the run checked out, e.g. refs/heads/staging */
  ref?: string;
}

export interface RepoDiff {
  name: string;
  before: string;
  after: string;
  changed: boolean;
  changes: (Change & { named?: string[] })[];
  capped?: boolean;
  /** why the commits could not be read */
  unread?: string;
}

/** The tests of a run (its published test results). */
export interface RunTests {
  total: number;
  failed: string[];
  passed: string[];
}

export interface GreenRef {
  id: number;
  branch: string;
  commit: string;
  finished?: string;
  why: string;
  /** what else differs from the red run (parameters, repository branches); empty: like for like */
  differs: string[];
}

export interface SinceGreen {
  run: { id: number; pipeline: string; branch: string; commit: string };
  green?: GreenRef;
  errors: string[];
  repos: RepoDiff[];
  /** the tests of the red run and of the green run: a smaller test set is no proof for the failing tests */
  tests?: { red: RunTests; green?: RunTests; missing: string[] };
  /** a green run in which the failing tests did pass (another branch or workspace is fine): what differs with that one */
  proof?: GreenRef & { passed: string[]; repos: RepoDiff[] };
  notes: string[];
}

/**
 * The repositories a run checked out with their versions: `self` and every repository resource of the run.
 * @example await runRepos(client, build) // [{ alias: "self", name: "cdp_central_repo", version: "4e1a9b0..." }, { alias: "developers", name: "cdp_developers", ... }]
 */
export async function runRepos(c: AdoClient, b: RunBuild): Promise<RunRepo[]> {
  const out: RunRepo[] = [];
  if (b.sourceVersion) out.push({ alias: "self", id: b.repository?.id, name: b.repository?.name ?? "self", version: b.sourceVersion, ref: b.sourceBranch });
  if (!b.definition?.id) return out;
  try {
    type Res = { repository?: { id?: string; fullName?: string; name?: string }; version?: string; refName?: string };
    const r = await c.get<{ resources?: { repositories?: Record<string, Res> } }>(`pipelines/${b.definition.id}/runs/${b.id}`, { "api-version": "7.1" });
    for (const [alias, x] of Object.entries(r.resources?.repositories ?? {})) {
      if (!x?.version) continue;
      if (alias === "self") {
        if (!out.length) out.push({ alias, id: x.repository?.id, name: b.repository?.name ?? "self", version: x.version, ref: x.refName ?? b.sourceBranch });
        continue;
      }
      out.push({ alias, id: x.repository?.id, name: (x.repository?.fullName ?? x.repository?.name ?? alias).split("/").pop()!, version: x.version, ref: x.refName });
    }
  } catch {
    /* the pipelines API does not answer: only the run's own repository */
  }
  // a resource listed without its name: the repository's name, once
  for (const r of out) {
    if (r.id && (r.name === r.alias || r.name === "self")) {
      try {
        r.name = (await c.get<{ name?: string }>(`git/repositories/${r.id}`)).name ?? r.name;
      } catch {
        /* keep the alias */
      }
    }
  }
  return out;
}

/** Succeeded runs of the definition on `branch`, newest first (only those queued before run `before`). */
async function greenRuns(c: AdoClient, definition: number, branch: string, before: number): Promise<RunBuild[]> {
  const r = await c.get<{ value?: RunBuild[] }>("build/builds", { definitions: definition, branchName: branch, resultFilter: "succeeded", queryOrder: "queueTimeDescending", $top: LOOK_BACK });
  return (r.value ?? []).filter((b) => b.id < before && b.result === "succeeded").sort((x, y) => y.id - x.id);
}

/** The published tests of a run, the latest attempt per test run; undefined when the run published none or the read fails. */
export async function runTests(c: AdoClient, build: number): Promise<RunTests | undefined> {
  try {
    type TR = { id: number; name?: string; totalTests?: number };
    const all = (await c.get<{ value?: TR[] }>("test/runs", { buildUri: `vstfs:///Build/Build/${build}`, "api-version": "7.1" })).value ?? [];
    const latest = new Map<string, TR>();
    for (const r of all) if (!latest.has(r.name ?? `#${r.id}`) || r.id > latest.get(r.name ?? `#${r.id}`)!.id) latest.set(r.name ?? `#${r.id}`, r);
    if (!latest.size) return undefined;
    const out: RunTests = { total: 0, failed: [], passed: [] };
    for (const r of latest.values()) {
      const res = (await c.get<{ value?: { testCaseTitle?: string; automatedTestName?: string; outcome?: string }[] }>(`test/runs/${r.id}/results`, { $top: 2000, detailsToInclude: "None", "api-version": "7.1" })).value ?? [];
      out.total += res.length || (r.totalTests ?? 0);
      for (const x of res) {
        const name = x.automatedTestName ?? x.testCaseTitle;
        if (!name) continue;
        if (/^passed$/i.test(x.outcome ?? "")) out.passed.push(name);
        else if (/^failed|aborted|error/i.test(x.outcome ?? "")) out.failed.push(name);
      }
    }
    return out;
  } catch {
    return undefined;
  }
}

/** How many green runs per branch are compared in detail (each costs one read). */
const LIKE_FOR_LIKE = 8;

/**
 * What differs between two runs besides the code: their parameters (a workspace, an environment) and the branch each
 * other repository was checked out from (the first repository is the run's own). Empty: like for like.
 * @example runDifferences({ workspace: "integration_test" }, { workspace: "feature_x" }, [{ name: "cdp_central_repo" }, { name: "cdp_developers", ref: "refs/heads/staging" }], [{ name: "cdp_central_repo" }, { name: "cdp_developers", ref: "refs/heads/feature/1" }])
 * // ["parameter workspace: integration_test in the red run, feature_x in the green run", "cdp_developers branch: staging in the red run, feature/1 in the green run"]
 */
export function runDifferences(red: Record<string, unknown> | undefined, green: Record<string, unknown> | undefined, redRepos: Pick<RunRepo, "name" | "ref">[], greenRepos: Pick<RunRepo, "name" | "ref">[]): string[] {
  const out: string[] = [];
  const show = (v: unknown) => (v === undefined || v === "" ? "(none)" : typeof v === "string" ? v : JSON.stringify(v));
  for (const k of [...new Set([...Object.keys(red ?? {}), ...Object.keys(green ?? {})])].sort()) {
    if (show(red?.[k]) !== show(green?.[k])) out.push(`parameter ${k}: ${show(red?.[k])} in the red run, ${show(green?.[k])} in the green run`);
  }
  // the run's own branch is what is compared (the same branch, else the target); the other repositories' branches must match
  for (const r of redRepos.slice(1)) {
    const g = greenRepos.find((x) => x.name === r.name);
    if (!g) out.push(`${r.name}: not checked out in the green run`);
    else if (r.ref && g.ref && r.ref !== g.ref) out.push(`${r.name} branch: ${shortBranch(r.ref)} in the red run, ${shortBranch(g.ref)} in the green run`);
  }
  return out;
}

type Picked = { green: RunBuild; repos: RunRepo[]; why: string; differs: string[] };

/**
 * The green run to compare with: like for like first (same parameters, same branch per repository) on the same branch, then
 * on the target branch; else the newest green run on the same branch, else on the target, with what differs.
 */
async function pickGreen(c: AdoClient, run: RunBuild, runRepoList: RunRepo[], target: string): Promise<Picked | undefined> {
  const branch = shortBranch(run.sourceBranch ?? "");
  const places = [
    ...(run.sourceBranch ? [{ ref: run.sourceBranch, before: run.id, why: `green run on ${branch}` }] : []),
    ...(branch !== target ? [{ ref: `refs/heads/${target}`, before: Number.MAX_SAFE_INTEGER, why: `green run on ${target}` }] : []),
  ];
  let fallback: Picked | undefined;
  for (const p of places) {
    for (const g of (await greenRuns(c, run.definition!.id, p.ref, p.before)).slice(0, LIKE_FOR_LIKE)) {
      const repos = await runRepos(c, g);
      const differs = runDifferences(run.templateParameters, g.templateParameters, runRepoList, repos);
      if (!differs.length) return { green: g, repos, why: `last like-for-like ${p.why} (same parameters and repository branches)`, differs };
      fallback ??= { green: g, repos, why: `no like-for-like green run found: the last ${p.why}`, differs };
    }
  }
  return fallback;
}

/**
 * The words of the error that can name a file: identifiers of 4+ characters, lower case.
 * @example errorWords(["KeyError: 'subscription_date' in nb_standardize.py"]) // ["keyerror", "subscription_date", "nb_standardize.py", "nb_standardize"]
 */
export function errorWords(errors: string[]): string[] {
  const out = new Set<string>();
  for (const e of errors)
    for (const w of e.toLowerCase().match(/[a-z_][a-z0-9_.\-/]{3,}/g) ?? []) {
      const t = w.replace(/[.\-/]+$/, "");
      out.add(t);
      const stem = basename(t).replace(/\.[a-z0-9]+$/, "");
      if (stem.length >= 4) out.add(stem);
    }
  return [...out];
}

/**
 * The files of a change the error names (its file name, or the file name without extension, appears in an error word).
 * @example namedIn(["notebooks/nb_standardize.py", "README.md"], ["nb_standardize"]) // ["notebooks/nb_standardize.py"]
 */
export function namedIn(paths: string[], words: string[]): string[] {
  return paths.filter((p) => {
    const file = basename(p).toLowerCase();
    const stem = file.replace(/\.[a-z0-9]+$/, "");
    return stem.length >= 4 && words.some((w) => w === file || w === stem || w.endsWith(`/${file}`) || w.includes(stem));
  });
}

/** The changes named in the error first (most named files first), the rest in their order. */
export function rankByError(changes: Change[], words: string[]): (Change & { named?: string[] })[] {
  const marked = changes.map((ch, i) => ({ ch: { ...ch, ...(words.length && namedIn(ch.paths, words).length ? { named: namedIn(ch.paths, words) } : {}) }, i }));
  return marked.sort((a, b) => (b.ch.named?.length ?? 0) - (a.ch.named?.length ?? 0) || a.i - b.i).map((x) => x.ch);
}

export async function pipelineSinceGreen(ctx: Ctx, o: { run: string; project?: string; org?: string; target?: string }): Promise<SinceGreen> {
  const { client } = await runClientFor(ctx, o);
  const run = await client.get<RunBuild>(`build/builds/${parseRunRef(o.run)}`);
  const pipeline = run.definition?.name ?? "?";
  const branch = shortBranch(run.sourceBranch ?? "");
  const notes: string[] = [];
  const errors = errorLines(await pipelineLogs(ctx, { run: run.id, project: o.project, org: o.org }).catch(() => ""), 5);
  const data: SinceGreen = { run: { id: run.id, pipeline, branch, commit: run.sourceVersion ?? "" }, errors, repos: [], notes };
  if (!run.definition?.id) return { ...data, notes: [`run ${run.id} has no pipeline definition: nothing to compare`] };

  // like for like first: the same parameters and repository branches (a run in another workspace is apples and pears)
  const target = o.target ?? teamTargetFor(loadTeamNear(ctx.cwd), run.repository?.name ?? client.remote.repo, branch) ?? "staging";
  const after = await runRepos(client, run);
  const picked = await pickGreen(client, run, after, target);
  if (!picked) return { ...data, notes: [`no green run of ${pipeline} on ${branch}${branch !== target ? ` or ${target}` : ""} in the last ${LOOK_BACK}: nothing to compare`] };
  const { green, repos: before } = picked;
  data.green = { id: green.id, branch: shortBranch(green.sourceBranch ?? ""), commit: green.sourceVersion ?? "", finished: green.finishTime, why: picked.why, differs: picked.differs };
  const words = errorWords(errors);
  data.repos = await diffRepos(client, before, after, words);

  // the test set: the green run proves nothing for a failing test it did not have (9 scenarios against 13)
  const red = await runTests(client, run.id);
  if (red?.failed.length) {
    const g = await runTests(client, green.id);
    const missing = red.failed.filter((t) => !g?.passed.includes(t));
    data.tests = { red, ...(g ? { green: g } : {}), missing };
    // then the last green run in which those tests did pass, on any branch or workspace: what differs with that one
    if (missing.length) {
      const candidates = (await client.get<{ value?: RunBuild[] }>("build/builds", { definitions: run.definition.id, resultFilter: "succeeded", queryOrder: "queueTimeDescending", $top: LOOK_BACK })).value ?? [];
      let best: { b: RunBuild; passed: string[] } | undefined;
      for (const b of candidates.filter((x) => x.id < run.id && x.id !== green.id).slice(0, LIKE_FOR_LIKE)) {
        const t = await runTests(client, b.id);
        const passed = missing.filter((m) => t?.passed.includes(m));
        if (passed.length > (best?.passed.length ?? 0)) best = { b, passed };
        if (best && best.passed.length === missing.length) break;
      }
      if (best) {
        const repos = await runRepos(client, best.b);
        data.proof = {
          id: best.b.id,
          branch: shortBranch(best.b.sourceBranch ?? ""),
          commit: best.b.sourceVersion ?? "",
          finished: best.b.finishTime,
          why: `the failing tests passed here (${best.passed.length}/${missing.length})`,
          differs: runDifferences(run.templateParameters, best.b.templateParameters, after, repos),
          passed: best.passed,
          repos: await diffRepos(client, repos, after, words),
        };
      }
    }
  }
  return data;
}


/** Per repository of the red run: the commits and pull requests since the green run, the ones named in the error first. */
async function diffRepos(client: AdoClient, before: RunRepo[], after: RunRepo[], words: string[]): Promise<RepoDiff[]> {
  const out: RepoDiff[] = [];
  for (const a of after) {
    const b = before.find((x) => (a.id && x.id === a.id) || x.alias === a.alias || x.name === a.name);
    const diff: RepoDiff = { name: a.name, before: b?.version ?? "", after: a.version, changed: !!b && b.version !== a.version, changes: [] };
    out.push(diff);
    if (!b) {
      diff.unread = "not in the green run";
      continue;
    }
    if (!diff.changed) continue;
    try {
      const repoId = a.id ?? (a.alias === "self" ? undefined : a.name);
      const between = await commitsBetween(client, b.version, a.version, repoId);
      const prs = await pullRequestsOf(client, between.commits, repoId);
      diff.changes = rankByError(groupChanges(between.commits, prs.prs, prs.byCommit), words);
      if (between.capped) diff.capped = true;
    } catch (e) {
      diff.unread = String((e as Error).message).split("\n")[0];
    }
  }
  return out;
}

const when = (g: GreenRef) => `${short(g.commit)}${g.finished ? `, ${g.finished.slice(0, 16).replace("T", " ")} UTC` : ""}`;
const list = (xs: string[], n = 4) => `${xs.slice(0, n).join(", ")}${xs.length > n ? ` +${xs.length - n}` : ""}`;

/** The lines of the repositories of one comparison. */
function repoLines(repos: RepoDiff[], pad = ""): string[] {
  const lines: string[] = [];
  for (const r of repos) {
    if (r.unread && !r.changes.length) {
      lines.push(`${pad}${r.name}: ${r.changed ? `${short(r.before)} -> ${short(r.after)}, ` : ""}${r.unread}`);
      continue;
    }
    if (!r.changed) {
      lines.push(`${pad}${r.name}: unchanged (${short(r.after)})`);
      continue;
    }
    lines.push(`${pad}${r.name}: ${short(r.before)} -> ${short(r.after)}, ${r.changes.length} change(s)${r.capped ? " (the newest only)" : ""}; locally: git diff ${short(r.before)} ${short(r.after)}`);
    for (const ch of r.changes) {
      const who = ch.pr !== undefined ? `PR ${ch.pr}` : `commit ${short(ch.commits[0])}`;
      const named = ch.named?.length ? ` <- named in the error: ${ch.named.slice(0, 3).join(", ")}` : "";
      const files = ch.paths.length ? ` [${list(ch.paths)}]` : "";
      lines.push(`${pad}  ${who} "${ch.title}"${ch.stories.length ? ` (${storyText(ch.stories)})` : ""}${files}${named}`);
    }
  }
  return lines;
}

const notAlike = (g: GreenRef, pad = "") => (g.differs.length ? [`${pad}NOT like for like, besides the code: ${g.differs.join("; ")}. Say this before blaming a change; these can be the cause themselves`] : []);

/** The text of `aihub pipeline since-green`. */
export function formatSinceGreen(d: SinceGreen): string {
  const lines = [`run ${d.run.id} of ${d.run.pipeline} on ${d.run.branch || "?"} (${short(d.run.commit)}) failed`];
  if (d.errors.length) lines.push(`error (quote it as is): ${d.errors.join(" | ")}`);
  if (!d.green) return [...lines, ...d.notes].join("\n");
  lines.push(`compared with run ${d.green.id} on ${d.green.branch} (${when(d.green)}): ${d.green.why}`);
  lines.push(...notAlike(d.green));
  if (d.tests) {
    const t = d.tests;
    lines.push(`tests: ${t.red.total} in the red run (${t.red.failed.length} failed: ${list(t.red.failed)})${t.green ? `, ${t.green.total} in run ${d.green.id}` : ""}${t.missing.length ? `; not passed in run ${d.green.id} (not in its test set, or not run): ${list(t.missing)}, so it proves nothing for them` : ""}`);
  }
  lines.push(...repoLines(d.repos));
  if (!d.repos.some((r) => r.changed)) lines.push(`no repository changed since the green run: the cause is outside the code (${d.green.differs.length ? "the differences above, " : ""}data, environment${d.tests?.missing.length ? ", the larger test set" : ""}); compare the two runs' logs. Running the red run again only helps against flakiness`);
  if (d.proof) {
    lines.push(`the failing tests passed in run ${d.proof.id} on ${d.proof.branch} (${when(d.proof)}): ${list(d.proof.passed)}; compare with it too`);
    lines.push(...notAlike(d.proof, "  "), ...repoLines(d.proof.repos, "  "));
  } else if (d.tests?.missing.length) lines.push(`no green run in the last ${LOOK_BACK} passed the failing tests: they may never have been green in this pipeline`);
  if (d.repos.some((r) => r.changed) || d.proof?.repos.some((r) => r.changed)) lines.push("start with the changes named in the error, then the rest; fix every error of this run in one go");
  return [...lines, ...d.notes].join("\n");
}
