import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { GENERIC_ERROR } from "./errorSignature.js";
import { clampLines, WINDOW_BYTES } from "./fabric-digest.js";
import { parse } from "yaml";
import { branchRef, findActivePr, getPr, shortBranch, type AdoClient } from "./ado.js";
import { repoClient, type Ctx } from "./context.js";
import { AihubError, WaitAgain } from "./errors.js";
import { currentBranch, git } from "./git.js";
import { parsePrRef } from "./pr.js";
import { readUtf8, refuseNeverTouchPipelineAt } from "./team.js";
import { trace } from "./trace.js";
import { ADO_PARALLEL, pool } from "./pool.js";

export interface Build {
  id: number;
  buildNumber?: string;
  status?: string; // notStarted | inProgress | completed | cancelling | postponed
  result?: string; // succeeded | failed | partiallySucceeded | canceled
  sourceBranch?: string;
  reason?: string;
  queueTime?: string;
  finishTime?: string;
  definition?: { id: number; name: string };
  sourceVersion?: string;
  templateParameters?: Record<string, unknown>;
}

interface TimelineRecord {
  id: string;
  parentId?: string | null;
  type: string;
  name: string;
  identifier?: string;
  result?: string | null;
  state?: string;
  order?: number;
  log?: { id: number } | null;
}

export interface SelectOpts {
  pr?: string;
  branch?: string;
  run?: number;
  definition?: string;
  top?: number;
}

const stateOf = (b: Build) => (b.status === "completed" ? (b.result ?? "completed") : (b.status ?? "unknown"));
const defName = (b: Build) => b.definition?.name ?? "pipeline";
const stamp = (t?: string) => (t ? t.slice(0, 16).replace("T", " ") : "-");

/** A pipeline by id, name or YAML path: the same resolver as `pipeline def` (a name used twice is never picked silently). */
async function definitionId(client: AdoClient, name: string): Promise<number> {
  const ref = name.trim();
  if (/^\d+$/.test(ref)) return Number(ref);
  if (!/\.ya?ml$/i.test(ref)) {
    const defs = await client.list<{ id: number; name: string }>("build/definitions", { name: ref });
    const hit = defs.filter((d) => d.name.toLowerCase() === ref.toLowerCase());
    if (hit.length === 1) return hit[0].id;
    if (!hit.length && defs.length === 1) return defs[0].id;
  }
  // a YAML path, a name used twice (its ids) or none: the resolver of pipeline def says which
  return (await (await import("./pipelineAdmin.js")).resolveDefinition(client, ref)).id;
}

async function buildsFor(client: AdoClient, branchName: string | undefined, def: number | undefined, top: number): Promise<Build[]> {
  const r = await client.get<{ value?: Build[] }>("build/builds", {
    ...(branchName ? { branchName } : {}),
    ...(def ? { definitions: def } : {}),
    queryOrder: "queueTimeDescending",
    $top: top,
  });
  return r.value ?? [];
}

/** Builds for the selection (newest first). Without flags: the current branch, through its active PR when there is one. */
export async function selectBuilds(client: AdoClient, root: string, o: SelectOpts): Promise<{ builds: Build[]; label: string }> {
  const top = o.top ?? 20;
  if (o.run) return { builds: [await client.get<Build>(`build/builds/${o.run}`)], label: `run ${o.run}` };
  const def = o.definition ? await definitionId(client, o.definition) : undefined;
  let branch = o.branch;
  let prId: number | undefined;
  if (o.pr) prId = parsePrRef(o.pr);
  else if (!branch) {
    branch = currentBranch(root);
    const active = await findActivePr(client, branch);
    if (active) prId = active.pullRequestId;
  }
  if (prId) {
    const pr = await getPr(client, prId);
    let builds = await buildsFor(client, `refs/pull/${prId}/merge`, def, top);
    if (!builds.length) builds = await buildsFor(client, branchRef(shortBranch(pr.sourceRefName)), def, top);
    return { builds, label: `PR !${prId}` };
  }
  return { builds: await buildsFor(client, branchRef(branch!), def, top), label: `branch ${branch}` };
}

export function latestPerDefinition(builds: Build[]): Build[] {
  const seen = new Set<number>();
  const out: Build[] = [];
  for (const b of builds) {
    const k = b.definition?.id ?? 0;
    if (!seen.has(k)) (seen.add(k), out.push(b));
  }
  return out;
}

// ---- timeline and logs ------------------------------------------------------

export async function failedSteps(client: AdoClient, buildId: number): Promise<{ stage: string; step: string; logId?: number }[]> {
  const t = await client.get<{ records?: TimelineRecord[] }>(`build/builds/${buildId}/timeline`);
  const recs = t.records ?? [];
  const byId = new Map(recs.map((r) => [r.id, r]));
  const stageOf = (r: TimelineRecord): string => {
    let p = r.parentId ? byId.get(r.parentId) : undefined;
    let name = "";
    while (p) {
      if (p.type === "Stage") return p.name;
      if (!name && p.type === "Job") name = p.name;
      p = p.parentId ? byId.get(p.parentId) : undefined;
    }
    return name;
  };
  return recs
    .filter((r) => r.type === "Task" && r.result === "failed")
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    .map((r) => ({ stage: stageOf(r), step: r.name, logId: r.log?.id }));
}

const ERROR_RE = /##\[error\]|\berror\b|\bfailed\b|exception|traceback/i;

export function cleanLog(text: string): string[] {
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z\s?/, ""));
}

/** Last `n` lines, with error lines marked `>> `. */
export function excerpt(lines: string[], n: number): string[] {
  const tail = lines.filter((l, i, a) => l !== "" || i < a.length - 1).slice(-n);
  return tail.map((l) => (ERROR_RE.test(l) ? `>> ${l}` : `   ${l}`));
}

export async function stepLog(client: AdoClient, buildId: number, logId: number): Promise<string[]> {
  return cleanLog(await client.getText(`build/builds/${buildId}/logs/${logId}`));
}

// ---- commands -----------------------------------------------------------------

/** "90s", "30m", "1h". A bare number means minutes, unless `unitRequired` (then it is refused with a hint). */
export function parseDuration(s: string | undefined, fallbackMs: number, opt: { flag?: string; unitRequired?: boolean } = {}): number {
  const flag = opt.flag ?? "--timeout";
  if (!s) return fallbackMs;
  const m = /^(\d+)\s*(s|m|h)?$/i.exec(s.trim());
  if (!m) throw new AihubError(`${flag} '${s}' is not a duration (use 90s, 30m or 1h)`);
  if (!m[2] && opt.unitRequired) throw new AihubError(`${flag} '${s}' needs a unit: ${s}s, ${s}m or ${s}h`);
  return Number(m[1]) * { s: 1000, m: 60_000, h: 3_600_000 }[(m[2] ?? "m").toLowerCase() as "s" | "m" | "h"];
}

const line = (b: Build) => `${defName(b)} #${b.buildNumber ?? b.id} (run ${b.id}): ${stateOf(b)}`;
const isDone = (b: Build) => b.status === "completed";
const isBad = (b: Build) => isDone(b) && b.result !== "succeeded" && b.result !== "partiallySucceeded";

async function failureReport(client: AdoClient, b: Build, tail = 30): Promise<string[]> {
  const out: string[] = [];
  const steps = await failedSteps(client, b.id);
  if (!steps.length) return [`  no failed step in the timeline of run ${b.id}`];
  for (const s of steps) {
    out.push(`  failed: ${s.stage ? `${s.stage} / ` : ""}${s.step}`);
  }
  const first = steps.find((s) => s.logId);
  if (first?.logId) out.push(...excerpt(await stepLog(client, b.id, first.logId), tail).map((l) => `  ${l}`));
  return out;
}

export async function pipelineStatus(ctx: Ctx, o: SelectOpts & { json?: boolean }): Promise<string> {
  const { root, client } = repoClient(ctx);
  const { builds, label } = await selectBuilds(client, root, o);
  const latest = o.run ? builds : latestPerDefinition(builds);
  if (!latest.length) return `${label}: no pipeline runs found`;
  if (o.json) return JSON.stringify(latest.map((b) => ({ id: b.id, name: defName(b), number: b.buildNumber, state: stateOf(b) })));
  const out = [label];
  // the failed steps of the failing runs ADO_PARALLEL at a time; the lines keep the order of the runs
  const steps = await pool(latest, ADO_PARALLEL, async (b) => (isBad(b) ? (await failedSteps(client, b.id)).slice(0, 3) : []));
  latest.forEach((b, i) => {
    out.push(`  ${line(b)}`);
    for (const l of steps[i]) out.push(`    failed: ${l.stage ? `${l.stage} / ` : ""}${l.step}`);
  });
  return out.join("\n");
}

/**
 * How long `pipeline follow` waits without --timeout: just under the 90 minutes the skills name for a wait in the
 * background. It was 30 minutes, and an integration test of one to two hours then woke the agent with a timeout several
 * times per run.
 */
const FOLLOW_DEFAULT = "85m";
const FOLLOW_DEFAULT_MS = 85 * 60_000;

export async function pipelineFollow(ctx: Ctx, o: SelectOpts & { timeout?: string; interval?: number }): Promise<void> {
  const { root, client } = repoClient(ctx);
  const sleep = ctx.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = ctx.now ?? Date.now;
  const timeout = parseDuration(o.timeout, FOLLOW_DEFAULT_MS);
  const interval = o.interval ?? 15_000;
  const start = now();
  const shown = new Map<number, string>();
  let empty = 0;
  for (;;) {
    const { builds, label } = await selectBuilds(client, root, o);
    const latest = o.run ? builds : latestPerDefinition(builds);
    if (!latest.length) {
      if (++empty > 4) throw new AihubError(`${label}: no pipeline run found after waiting; is a pipeline configured for it?`);
    } else {
      for (const b of latest) {
        const st = stateOf(b);
        if (shown.get(b.id) !== st) {
          shown.set(b.id, st);
          ctx.out(`[${stamp(new Date(now()).toISOString()).slice(11)}] ${line(b)}`);
        }
      }
      if (latest.every(isDone)) {
        const bad = latest.filter(isBad);
        for (const b of bad) {
          ctx.out(`${line(b)}`);
          const report = await failureReport(client, b);
          for (const l of report) ctx.out(l);
          // the second red round of one pipeline on one pull request: a note, never a stop (seven full rounds of an hour each,
          // none green, were waited on for one pull request)
          const rounds = o.pr ? builds.filter((x) => x.definition?.id === b.definition?.id && isBad(x)).length : 0;
          if (rounds >= 2) ctx.out(`note: red round ${rounds} of ${defName(b)} on this pull request: prove the cause with the cheapest check (one scenario, an existing test) before the next full run`);
          const seen = errorLines(report.join("\n")).map((message) => ({ source: "pipeline" as const, message, repo: client.remote.repo || undefined, branch: b.sourceBranch ? shortBranch(b.sourceBranch) : undefined, ref: `run ${b.id}` }));
          if (seen.length) for (const l of await (await import("./workErrors.js")).noteWorkErrors(ctx, seen)) ctx.out(l);
        }
        if (bad.length) throw new AihubError(`${bad.length} of ${latest.length} pipeline run(s) did not succeed`);
        ctx.out(`${label}: all ${latest.length} pipeline run(s) finished green`);
        return;
      }
    }
    if (now() - start >= timeout) {
      // a run that outlasts the limit is no failure: exit 6, and the agent waits again
      const open = latest.filter((b) => !isDone(b)).map(line);
      throw new WaitAgain(`still running after ${o.timeout ?? FOLLOW_DEFAULT}: ${open.join("; ") || "no run yet"}; no failure: run the same aihub pipeline follow again`);
    }
    await sleep(interval);
  }
}

export async function pipelineRuns(ctx: Ctx, o: SelectOpts & { json?: boolean }): Promise<string> {
  const { root, client } = repoClient(ctx);
  const { builds, label } = await selectBuilds(client, root, { ...o, top: o.top ?? 10 });
  const rows = builds.slice(0, o.top ?? 10);
  if (o.json) return JSON.stringify(rows.map((b) => ({ id: b.id, result: stateOf(b), branch: b.sourceBranch && shortBranch(b.sourceBranch), time: b.queueTime, reason: b.reason, pipeline: defName(b) })));
  if (!rows.length) return `${label}: no pipeline runs found`;
  return [
    `${label}: ${rows.length} run(s)`,
    ...rows.map((b) => `${String(b.id).padEnd(7)} ${stateOf(b).padEnd(18)} ${(b.sourceBranch ?? "").replace(/^refs\/(heads\/)?/, "").padEnd(28)} ${stamp(b.queueTime)}  ${b.reason ?? ""}  ${defName(b)}`),
  ].join("\n");
}

/**
 * What `aihub pipeline logs` prints by default: half a Fabric log window. An agent's shell tool cuts output at about 50 KB and
 * reads every byte again each round; a handful of calls in one shell command stay under that. Never a wall: `--out <file>`
 * writes everything, an explicit `--tail N` prints what it asks for.
 */
export const LOGS_BYTES = WINDOW_BYTES / 2;
/** Lines (or, with --search, matches) per step when `--tail` is not given. */
const LOGS_TAIL = 40;

/** One step of a run with its whole log. */
export interface StepLog {
  step: string;
  result: string;
  lines: string[];
}

/** The matches of one `--search` text, per step. */
export interface LogSearch {
  pattern: string;
  matches: number;
  steps: { step: string; result: string; matches: number; lines: { n: number; text: string; match: boolean }[] }[];
}

const bytesOf = (lines: string[]) => lines.reduce((n, l) => n + Buffer.byteLength(l) + 1, 0);

/** The bytes each part gets when together they are over `bytes`: the small ones whole, the others share what is left. */
function shares(sizes: number[], bytes: number): number[] {
  const out = sizes.map(() => 0);
  let left = bytes;
  const order = sizes.map((_, i) => i).sort((a, b) => sizes[a] - sizes[b]);
  order.forEach((i, k) => {
    out[i] = Math.min(sizes[i], Math.floor(left / (order.length - k)));
    left -= out[i];
  });
  return out;
}

/** The steps of a run whose logs are asked for, failed ones first, with their logs; `none` says why there are none. */
async function readSteps(ctx: Ctx, o: { run: number; step?: string; all?: boolean; project?: string; org?: string }): Promise<{ steps: StepLog[]; none?: string }> {
  const { client } = await runClientFor(ctx, o);
  const t = await client.get<{ records?: TimelineRecord[] }>(`build/builds/${o.run}/timeline`);
  const tasks = (t.records ?? []).filter((r) => r.type === "Task" && r.log?.id);
  const rank = (r: TimelineRecord) => (r.result === "failed" ? 0 : r.result === "canceled" ? 1 : 2);
  let sel = tasks.sort((a, b) => rank(a) - rank(b) || (a.order ?? 0) - (b.order ?? 0));
  if (o.step) sel = sel.filter((r) => r.name.toLowerCase().includes(o.step!.toLowerCase()));
  else if (!o.all) sel = sel.filter((r) => r.result === "failed");
  if (!sel.length) return { steps: [], none: o.step ? `run ${o.run}: no step matches '${o.step}'` : `run ${o.run}: no failed steps (use --step or --search)` };
  // the logs of the steps ADO_PARALLEL at a time; the output keeps the order of the steps
  const logs = await pool(sel, ADO_PARALLEL, (r) => stepLog(client, o.run, r.log!.id));
  // a log ends with a line end: that is no line of its own
  return { steps: sel.map((r, i) => ({ step: r.name, result: r.result ?? r.state ?? "", lines: logs[i][logs[i].length - 1] === "" ? logs[i].slice(0, -1) : logs[i] })) };
}

/**
 * The last `tail` lines of each step, error lines marked. With `budget` (bytes) a step that does not fit keeps its last
 * lines (the error of a step is at its end) and one closing line says how many were left out and how to get them.
 */
export function tailLogs(steps: StepLog[], tail: number, budget?: number): string[] {
  const blocks = steps.map((s) => excerpt(s.lines, tail));
  const room = budget === undefined ? undefined : shares(blocks.map(bytesOf), budget);
  let cut = 0;
  const out = steps.flatMap((s, i) => {
    let body = blocks[i];
    if (room && bytesOf(body) > room[i]) {
      let keep = 1;
      for (let used = Buffer.byteLength(body[body.length - 1]) + 1; keep < body.length; keep++) {
        used += Buffer.byteLength(body[body.length - 1 - keep]) + 1;
        if (used > room[i]) break;
      }
      cut += body.length - keep;
      body = body.slice(-keep);
      return [`== ${s.step} [${s.result}] last ${keep} lines`, ...body];
    }
    return [`== ${s.step} [${s.result}] last ${Math.min(tail, s.lines.length)} lines`, ...body];
  });
  return cut ? [...out, `... ${cut} earlier line(s) left out to stay under ${Math.round(budget! / 1000)} KB; all of it: add --out <file> (or --tail N)`] : out;
}

/**
 * The lines of a step log that contain `pattern` (any case; text, not a regex), the first `max` of them, each with `context`
 * lines before and after it. Windows that overlap or touch are one block.
 */
export function searchLog(lines: string[], pattern: string, context = 0, max = Infinity): { matches: number; lines: { n: number; text: string; match: boolean }[] } {
  const needle = pattern.toLowerCase();
  const hits = lines.flatMap((l, i) => (l.toLowerCase().includes(needle) ? [i] : []));
  const hit = new Set(hits);
  const show = new Set<number>();
  for (const i of hits.slice(0, max)) for (let k = Math.max(0, i - context); k <= Math.min(lines.length - 1, i + context); k++) show.add(k);
  return { matches: hits.length, lines: [...show].sort((a, b) => a - b).map((k) => ({ n: k + 1, text: lines[k], match: hit.has(k) })) };
}

/** Every `--search` text over the same step logs: one read of the run for all of them. */
export function searchLogs(steps: StepLog[], patterns: string[], context = 0, max = Infinity): LogSearch[] {
  return patterns.map((pattern) => {
    const found = steps.map((s) => ({ step: s.step, result: s.result, ...searchLog(s.lines, pattern, context, max) })).filter((s) => s.matches);
    return { pattern, matches: found.reduce((n, s) => n + s.matches, 0), steps: found };
  });
}

/** One line per search text: how often it was found, or that it was not. */
const searchHead = (s: LogSearch) => (s.matches ? `'${s.pattern}': ${s.matches} match(es) in ${s.steps.length} step(s)` : `'${s.pattern}': no log line contains it`);

/** The lines of one search: per step its matches as `line: text`, context lines as `line- text`, `--` between blocks. */
function searchLines(s: LogSearch, context: number): string[] {
  return s.steps.flatMap((st) => {
    const shown = st.lines.filter((l) => l.match).length;
    const out = [`== ${st.step} [${st.result}] ${st.matches} match(es)${shown < st.matches ? `, first ${shown} shown` : ""}`];
    let prev = 0;
    for (const l of st.lines) {
      if (context && prev && l.n > prev + 1) out.push("   --");
      out.push(`${String(l.n).padStart(5)}${l.match ? ":" : "-"} ${l.text}`);
      prev = l.n;
    }
    return out;
  });
}

/** Writes the whole result to `--out` and says where it is. */
function writeWhole(out: string, lines: string[]): { file: string; lines: number; bytes: number; line: string } {
  const file = resolve(out);
  const text = `${lines.join("\n")}\n`;
  writeFileSync(file, text, "utf8");
  const bytes = Buffer.byteLength(text);
  const count = text.split("\n").length - 1;
  return { file, lines: count, bytes, line: `whole result: ${file} (${count} lines, ${Math.max(1, Math.round(bytes / 1024))} KB)` };
}

export interface LogsOptions {
  run: number;
  step?: string;
  /** one text, or several: one section per text */
  search?: string | string[];
  /** lines before and after each match */
  context?: number;
  /** lines per step (with search: matches per step); given, it is printed as asked, whatever the size */
  tail?: number;
  json?: boolean;
  /** write the whole result (every line of the steps, every match) to this file and print the summary and the path */
  out?: string;
  /** bytes of text to print at most when neither `tail` nor `out` is given; without it everything is printed */
  budget?: number;
  project?: string;
  org?: string;
}

/**
 * `aihub pipeline logs --run N`: the failed steps (or `--step`) with their last lines, or `--search` (may repeat): the lines
 * that contain a text, in every step, one section per text. All texts are searched in one read of the run.
 */
export async function pipelineLogs(ctx: Ctx, o: LogsOptions): Promise<string> {
  const patterns = [o.search ?? []].flat().filter((p) => p !== "");
  const { steps, none } = await readSteps(ctx, { ...o, all: patterns.length > 0 });
  if (none) return o.json ? JSON.stringify({ run: o.run, steps: [], note: none }) : none;
  const cap = o.tail ?? (o.out ? Infinity : LOGS_TAIL);
  const budget = o.tail === undefined && !o.out ? o.budget : undefined;
  if (!patterns.length) {
    const whole = o.out ? writeWhole(o.out, tailLogs(steps, cap)) : undefined;
    if (o.json) return JSON.stringify({ run: o.run, steps: steps.map((s) => ({ step: s.step, result: s.result, totalLines: s.lines.length, ...(whole ? {} : { lines: s.lines.slice(-cap) }) })), ...(whole ? { out: { file: whole.file, lines: whole.lines, bytes: whole.bytes } } : {}) });
    if (whole) return [...steps.map((s) => `== ${s.step} [${s.result}] ${s.lines.length} lines`), ...errorLines(steps.flatMap((s) => s.lines).join("\n")).map((e) => `error: ${e}`), whole.line].join("\n");
    return tailLogs(steps, cap, budget).join("\n");
  }
  const context = o.context ?? 0;
  const found = searchLogs(steps, patterns, context, cap);
  // one text: as it always was (no line of its own); several: each starts with its line, also when nothing matched
  const one = found.length === 1;
  const sections = found.map((s) => (one ? (s.matches ? searchLines(s, context) : [`run ${o.run}: no log line contains '${s.pattern}'`]) : [searchHead(s), ...searchLines(s, context)]));
  const whole = o.out ? writeWhole(o.out, sections.flat()) : undefined;
  if (o.json) return JSON.stringify({ run: o.run, searches: whole ? found.map((s) => ({ ...s, steps: s.steps.map((st) => ({ step: st.step, result: st.result, matches: st.matches })) })) : found, ...(whole ? { out: { file: whole.file, lines: whole.lines, bytes: whole.bytes } } : {}) });
  if (whole) return [...found.map(searchHead), whole.line].join("\n");
  if (budget === undefined) return sections.flat().join("\n");
  const room = shares(sections.map(bytesOf), budget);
  return sections.flatMap((s, i) => clampLines(s, Math.max(room[i], 1), "narrow the search (--step, another text) or add --out <file> for all of it")).join("\n");
}

/** A run id from a number or a build link (`...?buildId=123`, `.../results?buildId=123&view=logs`). */
/** Organisation and project of a run link (dev.azure.com/<org>/<project>/_build/... or <org>.visualstudio.com/<project>/_build/...); empty for an id. */
export function runLinkPlace(s: string): { org?: string; project?: string } {
  const m = /^https?:\/\/(?:dev\.azure\.com\/([^/]+)|([^./]+)\.visualstudio\.com)\/([^/]+)\/_build/i.exec(s.trim());
  return m ? { org: decodeURIComponent(m[1] ?? m[2]), project: decodeURIComponent(m[3]) } : {};
}

/**
 * The client for one run: its own project (a run link from another project, or --project) without a repository; else the
 * repository of this folder. Outside a repository without either: what to pass instead of "not a git repository".
 */
export async function runClientFor(ctx: Ctx, o: { project?: string; org?: string }): Promise<{ client: AdoClient; root?: string }> {
  if (o.project) return { client: await (await import("./pipelineView.js")).runClient(ctx, { project: o.project, org: o.org }) };
  try {
    return repoClient(ctx);
  } catch (e) {
    if (!/not a git repository/i.test((e as Error).message)) throw e;
    throw new AihubError("this folder is no repository: pass the run link (it names the project) or --project <name> [--org <org>], or run it in the repository");
  }
}

export function parseRunRef(s: string): number {
  const m = /^\d+$/.test(s.trim()) ? s.trim() : /[?&]buildId=(\d+)/.exec(s)?.[1];
  const n = Number(m);
  if (!Number.isInteger(n) || n <= 0) throw new AihubError(`'${s}' is not a run id or a build link`);
  return n;
}

const PROTECTED_DEFAULT = ["main", "master", "develop", "staging", "release/*"];
const isProtectedBranch = (patterns: string[], branch: string) =>
  patterns.some((p) => new RegExp("^" + p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$").test(branch));

export { GENERIC_ERROR };

/** The real error lines of a log ("##[error] ..."), the generic "exited with code 1" left out, at most `max`. */
export function errorLines(log: string, max = 3): string[] {
  const out: string[] = [];
  for (const raw of log.split("\n")) {
    const m = /##\[error\]\s*(.*)$/.exec(raw);
    const text = (m ? m[1] : "").trim();
    if (!text || GENERIC_ERROR.test(text) || out.includes(text)) continue;
    out.push(text.length > 300 ? `${text.slice(0, 297)}...` : text);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * `aihub pipeline logs --failed`: the failing steps of a run (a link, an id, or the newest failed run of this branch), led by
 * the branch, whether it is protected and how many runs in a row are red. These are facts for the reader, never an order to
 * stop: the user decides whether the work goes on.
 */
export async function pipelineFailed(ctx: Ctx, o: { run?: string; tail?: number; json?: boolean; out?: string; budget?: number; project?: string; org?: string }, protectedPatterns: string[] = []): Promise<string> {
  const { client, root } = o.run ? await runClientFor(ctx, o) : repoClient(ctx);
  let build: Build | undefined;
  if (o.run) build = await client.get<Build>(`build/builds/${parseRunRef(o.run)}`);
  else {
    const { builds } = await selectBuilds(client, root!, {});
    build = builds.find((b) => b.status === "completed" && b.result === "failed");
    if (!build) return "no failed run on this branch";
  }
  const branch = shortBranch(build.sourceBranch ?? "");
  const isProt = !!branch && isProtectedBranch([...PROTECTED_DEFAULT, ...protectedPatterns], branch);
  const history = build.sourceBranch && !build.sourceBranch.startsWith("refs/pull/") ? await buildsFor(client, build.sourceBranch, undefined, 10) : [];
  let red = 0;
  for (const b of history) {
    if (b.status !== "completed") continue;
    if (b.result === "failed") red++;
    else break;
  }
  const rounds = red || 1;
  const head = `run ${build.id} ${stateOf(build)} on ${branch || "(unknown branch)"}; protected: ${isProt ? "yes" : "no"}; red runs in a row: ${rounds}`;
  const note = isProt ? "note: protected branch; a fix goes through a pull request from a topic branch." : "";
  const { steps, none } = await readSteps(ctx, { run: build.id, project: o.project, org: o.org });
  const logs = none ?? tailLogs(steps, o.tail ?? LOGS_TAIL).join("\n");
  // the cause in the words of the log, first: quote it, do not paraphrase it
  const errors = errorLines(logs);
  // the work error log: seen before? then its known cause and fix come right under the error
  const failedRun = `run ${build.id}`;
  const known = errors.length ? await (await import("./workErrors.js")).noteWorkErrors(ctx, errors.map((message) => ({ source: "pipeline" as const, message, repo: client.remote.repo || undefined, branch: branch || undefined, ref: failedRun }))) : [];
  // the first step of a fix: what changed since the last green run (an integration test: read now; another pipeline: the command)
  const sinceGreen = await sinceGreenPart(ctx, build, o);
  const cause = errors.length ? `error (quote it as is): ${errors.join(" | ")}` : "";
  const top = [head, cause, ...known, note, sinceGreen.text].filter(Boolean);
  // --out: the facts and every line of the failed steps (or the last --tail N) go to the file
  const whole = o.out ? writeWhole(o.out, [...top, ...(none ? [none] : tailLogs(steps, o.tail ?? Infinity))]) : undefined;
  if (o.json) return JSON.stringify({ run: build.id, branch, protected: isProt, red: rounds, note: note || undefined, errors, ...(known.length ? { known } : {}), ...(sinceGreen.data ? { sinceGreen: sinceGreen.data } : {}), logs, ...(whole ? { out: { file: whole.file, lines: whole.lines, bytes: whole.bytes } } : {}) });
  if (whole) return [...top, whole.line].join("\n");
  // the facts are always whole; the step logs get the rest of the budget, at least a quarter of it
  const fits = none || o.budget === undefined || o.tail !== undefined;
  return [...top, fits ? logs : tailLogs(steps, LOGS_TAIL, Math.max(o.budget! / 4, o.budget! - bytesOf(top))).join("\n")].join("\n");
}

/** A pipeline whose name says it is an integration test (Robot, e2e, acceptance, regression). */
export const INTEGRATION_TEST = /robot|integrati|e2e|end[-_ ]?to[-_ ]?end|acceptance|regressi/i;

/** For `logs --failed`: the diff since the last green run of an integration test, or the command for another pipeline. */
async function sinceGreenPart(ctx: Ctx, build: Build, o: { project?: string; org?: string }): Promise<{ text: string; data?: unknown }> {
  const cmd = `aihub pipeline since-green --run ${build.id}`;
  if (!INTEGRATION_TEST.test(build.definition?.name ?? "")) return { text: `what changed since the last green run: ${cmd}` };
  try {
    const { pipelineSinceGreen, formatSinceGreen } = await import("./pipelineSinceGreen.js");
    const d = await pipelineSinceGreen(ctx, { run: String(build.id), project: o.project, org: o.org });
    // its first line and the error repeat the head: from the comparison on
    const text = formatSinceGreen(d)
      .split("\n")
      .filter((l) => !/^run \d+ of |^error \(quote/.test(l));
    return { text: [`since the last green run (${cmd}):`, ...text.map((l) => `  ${l}`)].join("\n"), data: d };
  } catch (e) {
    return { text: `what changed since the last green run: ${cmd} (not read now: ${String((e as Error).message).split("\n")[0]})` };
  }
}

/**
 * After a fix is pushed: the run of the failed pipeline for the pushed commit. When the push started one (a CI trigger)
 * that run is returned; otherwise the pipeline of the failed run is queued again on this branch. One command instead of
 * runs + run --name + watch.
 */
export async function pipelineRerun(ctx: Ctx, o: { run?: string }): Promise<{ id: number; pipeline: string; branch: string; queued: boolean }> {
  const { client, root } = repoClient(ctx);
  const branch = currentBranch(root);
  const head = git(root, ["rev-parse", "HEAD"]).trim();
  const { builds } = await selectBuilds(client, root, { branch });
  const failed = o.run ? await client.get<Build>(`build/builds/${parseRunRef(o.run)}`) : builds.find((b) => b.status === "completed" && b.result === "failed");
  if (!failed?.definition) throw new AihubError(`no failed run on ${branch} to run again; pass --run <id>`);
  const pipeline = failed.definition.name;
  refuseNeverTouchPipelineAt(ctx.cwd, "starts", pipeline, failed.definition.id);
  const ownOf = (list: Build[]) => list.find((b) => b.definition?.id === failed.definition!.id && b.sourceVersion === head && b.id !== failed.id && isDeepStrictEqual(b.templateParameters ?? {}, failed.templateParameters ?? {}));
  let own = ownOf(builds);
  // a CI trigger needs a few seconds after the push to create its run: look twice more before queuing a second one
  const sleep = ctx.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let i = 0; !own && i < 2; i++) {
    await sleep(5000);
    own = ownOf((await selectBuilds(client, root, { branch })).builds);
  }
  if (own) return { id: own.id, pipeline, branch, queued: false };
  const b = await client.post<Build>("build/builds", {
    definition: { id: failed.definition.id },
    sourceBranch: branchRef(branch),
    sourceVersion: head,
    ...(failed.templateParameters ? { templateParameters: failed.templateParameters } : {}),
  });
  return { id: b.id, pipeline, branch, queued: true };
}

export async function pipelineRun(ctx: Ctx, o: { name?: string; branch?: string; paramsFile?: string; json?: boolean }): Promise<string> {
  if (!o.name) throw new AihubError("aihub pipeline run needs --name <pipeline>");
  const { root, client } = repoClient(ctx);
  refuseNeverTouchPipelineAt(ctx.cwd, "starts", o.name);
  const id = await definitionId(client, o.name);
  refuseNeverTouchPipelineAt(ctx.cwd, "starts", id);
  const branch = o.branch ?? currentBranch(root);
  let templateParameters: Record<string, string> | undefined;
  if (o.paramsFile) {
    const p = parse(readUtf8(o.paramsFile)) as Record<string, unknown> | null;
    if (!p || typeof p !== "object") throw new AihubError("--params-file must hold key: value pairs");
    templateParameters = Object.fromEntries(Object.entries(p).map(([k, v]) => [k, String(v)]));
  }
  const b = await client.post<Build>("build/builds", {
    definition: { id },
    sourceBranch: branchRef(branch),
    ...(templateParameters ? { templateParameters } : {}),
  });
  return o.json ? JSON.stringify({ id: b.id, pipeline: o.name, branch }) : `queued ${o.name} on ${branch}: run ${b.id}`;
}

/** Pipelines queued in one `aihub pipeline run --name A --name B`: enough to try hypotheses side by side, few enough for the agents' pool. */
export const MAX_RUNS_AT_ONCE = 6;

/**
 * `aihub pipeline run --name A --name B [--branch b]`: several pipelines queued side by side on one branch, for diagnosis. Only dev and
 * test: a pipeline or branch that reads as ACC or PRD is refused before anything is queued, and at most MAX_RUNS_AT_ONCE at a time.
 * Follow them with `aihub wait --run <id> --run <id> --first` (the first that ends answers).
 */
export async function pipelineRunMany(ctx: Ctx, o: { names: string[]; branch?: string; paramsFile?: string; json?: boolean }): Promise<string> {
  const names = [...new Set(o.names.map((n) => n.trim()).filter(Boolean))];
  if (names.length > MAX_RUNS_AT_ONCE) throw new AihubError(`at most ${MAX_RUNS_AT_ONCE} pipelines at once; you gave ${names.length}`);
  const { root } = repoClient(ctx);
  const branch = o.branch ?? currentBranch(root);
  const { inferEnv } = await import("./fabric.js");
  const guarded = [...names, branch].filter((n) => inferEnv(n) !== "dev");
  if (guarded.length) throw new AihubError(`only dev and test runs are started side by side: ${guarded.map((n) => `'${n}' reads as ${inferEnv(n).toUpperCase()}`).join(", ")}; start that one alone if the developer asked for it`);
  const runs = await pool(names, ADO_PARALLEL, async (name) => {
    try {
      return { name, ...(JSON.parse(await pipelineRun(ctx, { name, branch, paramsFile: o.paramsFile, json: true })) as { id: number }) };
    } catch (e) {
      return { name, error: (e as Error).message };
    }
  });
  if (o.json) return JSON.stringify({ branch, runs });
  const ok = runs.filter((r): r is { name: string; id: number } => "id" in r);
  return [
    ...runs.map((r) => ("id" in r ? `queued ${r.name} on ${branch}: run ${r.id}` : `not queued ${r.name}: ${r.error}`)),
    ...(ok.length > 1 ? [`follow them: aihub wait ${ok.map((r) => `--run ${r.id}`).join(" ")} --first`] : []),
  ].join("\n");
}

/** Re-runs the failed stage(s) of a finished run (or the named one); a run without stages is queued again as a new run. */
export async function pipelineRetry(ctx: Ctx, o: { run: number; stage?: string; json?: boolean; project?: string; org?: string }): Promise<string> {
  const { client } = await runClientFor(ctx, o);
  if (trace.agent) {
    const run = await client.get<Build>(`build/builds/${o.run}`);
    refuseNeverTouchPipelineAt(ctx.cwd, "retries", run.definition?.name, run.definition?.id);
  }
  const t = await client.get<{ records?: (TimelineRecord & { identifier?: string })[] }>(`build/builds/${o.run}/timeline`);
  const stages = (t.records ?? []).filter((r) => r.type === "Stage");
  if (!stages.length) {
    const b = await client.get<Build>(`build/builds/${o.run}`);
    if (!b.definition?.id) throw new AihubError(`run ${o.run} has no pipeline definition`);
    const again = await client.post<Build>("build/builds", { definition: { id: b.definition.id }, sourceBranch: b.sourceBranch });
    return o.json ? JSON.stringify({ run: again.id, requeuedFrom: o.run }) : `run ${o.run} has no stages: queued ${defName(b)} again as run ${again.id}`;
  }
  const needle = o.stage?.toLowerCase();
  const pick = needle
    ? stages.filter((s) => s.name.toLowerCase() === needle || (s.identifier ?? "").toLowerCase() === needle)
    : stages.filter((s) => s.result === "failed" || s.result === "canceled");
  if (!pick.length) {
    throw new AihubError(
      needle
        ? `run ${o.run}: no stage '${o.stage}' (stages: ${stages.map((s) => s.name).join(", ")})`
        : `run ${o.run}: no failed stage to retry (stages: ${stages.map((s) => `${s.name} ${s.result ?? s.state}`).join(", ")}); pass --stage <name>`,
    );
  }
  for (const s of pick) {
    await client.patch(`build/builds/${o.run}/stages/${encodeURIComponent(s.identifier ?? s.name)}`, { state: "retry", forceRetryAllJobs: false }, { "api-version": "7.1-preview.1" });
  }
  return o.json
    ? JSON.stringify({ run: o.run, retried: pick.map((s) => s.name), webUrl: `${client.remote.orgUrl}/${encodeURIComponent(client.remote.project)}/_build/results?buildId=${o.run}` })
    : `run ${o.run}: retrying stage ${pick.map((s) => s.name).join(", ")}; follow with aihub pipeline follow --run ${o.run}`;
}
