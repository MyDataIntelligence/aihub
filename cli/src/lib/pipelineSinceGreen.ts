// `aihub pipeline since-green --run <id|link>`: what changed since the last green run of the same pipeline. A failed
// integration test is nearly always explained by that diff, so it is the first step of a fix: the last green run on the
// same branch, else on the target branch (staging), and per repository the run checked out the commits and pull requests
// in between, the ones named in the error first.
import { basename } from "node:path";
import { shortBranch, type AdoClient } from "./ado.js";
import type { Ctx } from "./context.js";
import { errorLines, parseRunRef, pipelineLogs, runClientFor, type Build } from "./pipeline.js";
import { commitsBetween, groupChanges, pullRequestsOf, short, storyText, type Change } from "./sinceGreen.js";
import { defaultTargetFor, loadTeamNear } from "./team.js";

/** How many succeeded runs per branch are read to find the last one before the failed run. */
const LOOK_BACK = 20;

type RunBuild = Build & { repository?: { id?: string; name?: string } };

export interface RunRepo {
  alias: string;
  /** repository id (from the run) */
  id?: string;
  name: string;
  version: string;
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

export interface SinceGreen {
  run: { id: number; pipeline: string; branch: string; commit: string };
  green?: { id: number; branch: string; commit: string; finished?: string; why: string };
  errors: string[];
  repos: RepoDiff[];
  notes: string[];
}

/**
 * The repositories a run checked out with their versions: `self` and every repository resource of the run.
 * @example await runRepos(client, build) // [{ alias: "self", name: "cdp_central_repo", version: "4e1a9b0..." }, { alias: "developers", name: "cdp_developers", ... }]
 */
export async function runRepos(c: AdoClient, b: RunBuild): Promise<RunRepo[]> {
  const out: RunRepo[] = [];
  if (b.sourceVersion) out.push({ alias: "self", id: b.repository?.id, name: b.repository?.name ?? "self", version: b.sourceVersion });
  if (!b.definition?.id) return out;
  try {
    type Res = { repository?: { id?: string; fullName?: string; name?: string }; version?: string };
    const r = await c.get<{ resources?: { repositories?: Record<string, Res> } }>(`pipelines/${b.definition.id}/runs/${b.id}`, { "api-version": "7.1" });
    for (const [alias, x] of Object.entries(r.resources?.repositories ?? {})) {
      if (!x?.version) continue;
      if (alias === "self") {
        if (!out.length) out.push({ alias, id: x.repository?.id, name: b.repository?.name ?? "self", version: x.version });
        continue;
      }
      out.push({ alias, id: x.repository?.id, name: (x.repository?.fullName ?? x.repository?.name ?? alias).split("/").pop()!, version: x.version });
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

/** The last succeeded run of the definition on `branch` before run `before` (by id: it was queued earlier). */
async function lastGreen(c: AdoClient, definition: number, branch: string, before: number): Promise<RunBuild | undefined> {
  const r = await c.get<{ value?: RunBuild[] }>("build/builds", { definitions: definition, branchName: branch, resultFilter: "succeeded", queryOrder: "queueTimeDescending", $top: LOOK_BACK });
  return (r.value ?? []).filter((b) => b.id < before && b.result === "succeeded").sort((x, y) => y.id - x.id)[0];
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

  // 1. the last green run on the same branch; 2. else on the target branch (staging)
  let green = run.sourceBranch ? await lastGreen(client, run.definition.id, run.sourceBranch, run.id) : undefined;
  let why = `last green run on ${branch}`;
  const target = o.target ?? defaultTargetFor(loadTeamNear(ctx.cwd), run.repository?.name ?? client.remote.repo) ?? "staging";
  if (!green && branch !== target) {
    green = await lastGreen(client, run.definition.id, `refs/heads/${target}`, Number.MAX_SAFE_INTEGER);
    why = `no green run on ${branch}: the last green run on ${target}`;
  }
  if (!green) return { ...data, notes: [`no green run of ${pipeline} on ${branch}${branch !== target ? ` or ${target}` : ""} in the last ${LOOK_BACK}: nothing to compare`] };
  data.green = { id: green.id, branch: shortBranch(green.sourceBranch ?? ""), commit: green.sourceVersion ?? "", finished: green.finishTime, why };

  const [before, after] = await Promise.all([runRepos(client, green), runRepos(client, run)]);
  const words = errorWords(errors);
  for (const a of after) {
    const b = before.find((x) => (a.id && x.id === a.id) || x.alias === a.alias);
    const diff: RepoDiff = { name: a.name, before: b?.version ?? "", after: a.version, changed: !!b && b.version !== a.version, changes: [] };
    data.repos.push(diff);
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
  return data;
}

/** The text of `aihub pipeline since-green`. */
export function formatSinceGreen(d: SinceGreen): string {
  const lines = [`run ${d.run.id} of ${d.run.pipeline} on ${d.run.branch || "?"} (${short(d.run.commit)}) failed`];
  if (d.errors.length) lines.push(`error (quote it as is): ${d.errors.join(" | ")}`);
  if (!d.green) return [...lines, ...d.notes].join("\n");
  lines.push(`compared with run ${d.green.id} on ${d.green.branch} (${short(d.green.commit)}${d.green.finished ? `, ${d.green.finished.slice(0, 16).replace("T", " ")} UTC` : ""}): ${d.green.why}`);
  for (const r of d.repos) {
    if (r.unread && !r.changes.length) {
      lines.push(`${r.name}: ${r.changed ? `${short(r.before)} -> ${short(r.after)}, ` : ""}${r.unread}`);
      continue;
    }
    if (!r.changed) {
      lines.push(`${r.name}: unchanged (${short(r.after)})`);
      continue;
    }
    lines.push(`${r.name}: ${short(r.before)} -> ${short(r.after)}, ${r.changes.length} change(s)${r.capped ? " (the newest only)" : ""}; locally: git diff ${short(r.before)} ${short(r.after)}`);
    for (const ch of r.changes) {
      const who = ch.pr !== undefined ? `PR ${ch.pr}` : `commit ${short(ch.commits[0])}`;
      const named = ch.named?.length ? ` <- named in the error: ${ch.named.slice(0, 3).join(", ")}` : "";
      const files = ch.paths.length ? ` [${ch.paths.slice(0, 4).join(", ")}${ch.paths.length > 4 ? ` +${ch.paths.length - 4}` : ""}]` : "";
      lines.push(`  ${who} "${ch.title}"${ch.stories.length ? ` (${storyText(ch.stories)})` : ""}${files}${named}`);
    }
  }
  if (!d.repos.some((r) => r.changed)) lines.push("no repository changed since the green run: the cause is outside the code (data, environment, parameters); compare the two runs' logs");
  else lines.push("start with the changes named in the error, then the rest; fix every error of this run in one go");
  return [...lines, ...d.notes].join("\n");
}
