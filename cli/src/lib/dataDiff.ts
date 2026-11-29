import { repoClient, type Ctx } from "./context.js";
import { AihubError } from "./errors.js";
import { chooseWorkspace, fabricWorkspaces, guardEnv, inferEnv, matchingWorkspaces, type FabricWorkspace } from "./fabric.js";
import { sqlGuard } from "./fabric-diag.js";
import { resolvePr } from "./pr.js";
import { loadTeam, type TeamConfig } from "./team.js";
import { editSection } from "./templates.js";
import { shortBranch } from "./ado.js";

/**
 * `aihub pr data-diff`: the same read-only checks against the baseline workspace (where the target branch lives) and the feature
 * workspace of the branch, as a before/after table with deltas and a one-line verdict. Never ACC/PRD: such a workspace is refused.
 */
export interface DataTable {
  /** schema.table or table */
  name: string;
  count?: boolean;
  nulls?: string[];
  sums?: string[];
  distinct?: string[];
  /** one custom SELECT returning one row; every column becomes a metric */
  sql?: string;
}

export interface DataChecks {
  /** Warehouse or Lakehouse (name) that exists in both workspaces */
  item: string;
  /** Lakehouse (default) or Warehouse: a lakehouse name is ambiguous with its SQL endpoint, so the type is always passed */
  itemType?: "Lakehouse" | "Warehouse";
  baseline?: string;
  feature?: string;
  section?: string;
  /** At most this many queries at the same time, both workspaces together (default 15); throttling is retried. */
  maxParallelQueries?: number;
  tables: DataTable[];
}

export interface Rows {
  columns: string[];
  rows: unknown[][];
}

/** Runs one SELECT in a workspace; `how` says through what (SQL endpoint or Livy). */
export type DataRunner = ((workspace: string, item: string, sql: string, itemType?: string) => Promise<Rows & { how: string }>) & {
  /** All queries of one workspace in one call (one Livy session per lakehouse); one outcome per query, in order. */
  batch?: (workspace: string, item: string, sqls: string[], itemType?: string) => Promise<((Rows & { how: string }) | { error: string })[]>;
};

export interface Metric {
  table: string;
  metric: string;
  before?: number | string | null;
  after?: number | string | null;
  delta?: number;
  pct?: number;
  changed: boolean;
  error?: string;
}

export interface DataDiff {
  baseline: string;
  feature: string;
  item: string;
  how: string;
  metrics: Metric[];
  verdict: string;
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const bracket = (id: string): string => `[${id}]`;

function ident(v: string, what: string): string {
  if (!IDENT.test(v)) throw new AihubError(`dataChecks: ${what} '${v}' is not a plain identifier (letters, digits, underscore)`);
  return v;
}

/** schema.table -> [schema].[table]; a bare table stays [table]. */
function tableRef(name: string): string {
  const parts = name.split(".");
  if (parts.length > 2) throw new AihubError(`dataChecks: table '${name}' must be schema.table or table`);
  return parts.map((p) => bracket(ident(p, "table"))).join(".");
}

/** The SELECT of one table's built-in metrics (one row) with the metric names, or a custom SELECT. */
export function queryFor(t: DataTable): { sql: string; metrics: string[] } {
  if (t.sql) return { sql: sqlGuard(t.sql), metrics: [] };
  const cols: string[] = [];
  const names: string[] = [];
  const add = (name: string, expr: string) => (names.push(name), cols.push(`${expr} AS ${bracket(name)}`));
  if (t.count !== false) add("count", "COUNT_BIG(*)");
  for (const c of t.nulls ?? []) add(`nulls_${ident(c, "column")}`, `SUM(CASE WHEN ${bracket(c)} IS NULL THEN 1 ELSE 0 END)`);
  for (const c of t.sums ?? []) add(`sum_${ident(c, "column")}`, `SUM(CAST(${bracket(c)} AS FLOAT))`);
  for (const c of t.distinct ?? []) add(`distinct_${ident(c, "column")}`, `COUNT(DISTINCT ${bracket(c)})`);
  if (!cols.length) throw new AihubError(`dataChecks: table '${t.name}' has no check (count, nulls, sums, distinct or sql)`);
  return { sql: sqlGuard(`SELECT ${cols.join(", ")} FROM ${tableRef(t.name)}`), metrics: names };
}

export function dataChecksOf(team: TeamConfig): DataChecks | undefined {
  const d = (team as { dataChecks?: Partial<DataChecks> }).dataChecks;
  if (!d || !Array.isArray(d.tables) || !d.tables.length) return undefined;
  if (!d.item) throw new AihubError("dataChecks.item is required: the Warehouse or Lakehouse (name) that exists in both workspaces");
  return d as DataChecks;
}

const num = (v: unknown): number | undefined => {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "bigint") return Number(v);
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return undefined;
};

/** Livy sessions of a data diff at the same time (one per workspace; never more than fabric.maxParallelSpark's default). */
const DEFAULT_MAX_PARALLEL_SPARK_SESSIONS = 6;

/** At most this many data-diff queries at the same time (both workspaces together); throttling (429/430) is retried. */
export const DEFAULT_MAX_PARALLEL_QUERIES = 15;
const THROTTLED = /\b(429|430)\b|TooManyRequests|throttl/i;

/**
 * Runs the tasks with at most `max` at a time, in their own order of start. A task that the service throttles (429, 430
 * TooManyRequestsForCapacity) is tried again up to three times, 10, 20 and 30 seconds later; any other error is the task's result.
 */
export async function inParallel<T>(tasks: (() => Promise<T>)[], max: number, wait: (ms: number) => Promise<void>): Promise<PromiseSettledResult<T>[]> {
  const out: PromiseSettledResult<T>[] = new Array(tasks.length);
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const i = next++;
      for (let attempt = 0; ; attempt++) {
        try {
          out[i] = { status: "fulfilled", value: await tasks[i]() };
          break;
        } catch (e) {
          if (attempt < 3 && THROTTLED.test((e as Error).message)) {
            await wait(10_000 * (attempt + 1));
            continue;
          }
          out[i] = { status: "rejected", reason: e };
          break;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(max, tasks.length)) }, worker));
  return out;
}

interface Measured {
  values: Map<string, number | string | null>;
  errors: Map<string, string>;
  how: string;
}

/** Every table in both workspaces at once (at most `max` queries together): the baseline and the feature measurement. */
async function measureBoth(run: DataRunner, baseline: string, feature: string, checks: DataChecks, max: number, wait: (ms: number) => Promise<void>): Promise<[Measured, Measured]> {
  const sides: Measured[] = [baseline, feature].map(() => ({ values: new Map(), errors: new Map(), how: "" }));
  const jobs = [baseline, feature].flatMap((ws, side) => checks.tables.map((t) => ({ ws, side, t })));
  const one = (j: (typeof jobs)[number]) => () => run(j.ws, checks.item, queryFor(j.t).sql, checks.itemType ?? "Lakehouse");
  let results: PromiseSettledResult<Rows & { how: string }>[];
  if (run.batch) {
    // one call per workspace: through Livy one session per lakehouse instead of one per query; through the endpoint the call runs its
    // queries in parallel itself. The two workspaces at the same time (at most maxParallelSpark sessions).
    const perSide = await inParallel(
      [0, 1].map((side) => async () => {
        const mine = jobs.filter((j) => j.side === side);
        return run.batch!(mine[0].ws, checks.item, mine.map((j) => queryFor(j.t).sql), checks.itemType ?? "Lakehouse");
      }),
      DEFAULT_MAX_PARALLEL_SPARK_SESSIONS,
      wait,
    );
    results = [];
    for (const side of [0, 1]) {
      const mine = jobs.filter((j) => j.side === side);
      const got = perSide[side];
      if (got.status === "fulfilled" && got.value.length === mine.length) {
        for (const o of got.value) results.push("error" in o ? { status: "rejected", reason: new Error(o.error) } : { status: "fulfilled", value: o });
      } else {
        // the batch call failed as a whole: the queries one by one, as before
        results.push(...(await inParallel(mine.map(one), max, wait)));
      }
    }
  } else results = await inParallel(jobs.map(one), max, wait);
  results.forEach((r, i) => {
    const { side, t } = jobs[i];
    const m = sides[side];
    if (r.status === "rejected") {
      m.errors.set(t.name, (r.reason as Error).message.split("\n")[0]);
      return;
    }
    m.how = m.how || r.value.how;
    const row = r.value.rows[0] ?? [];
    r.value.columns.forEach((c, k) => {
      const v = row[k];
      m.values.set(`${t.name}\u0000${c}`, num(v) ?? (v === null || v === undefined ? null : String(v)));
    });
  });
  return [sides[0], sides[1]];
}

export async function computeDataDiff(
  run: DataRunner,
  checks: DataChecks,
  baseline: string,
  feature: string,
  opts: { maxParallel?: number; wait?: (ms: number) => Promise<void> } = {},
): Promise<DataDiff> {
  const max = Number.isInteger(checks.maxParallelQueries) && (checks.maxParallelQueries as number) >= 1 ? (checks.maxParallelQueries as number) : opts.maxParallel ?? DEFAULT_MAX_PARALLEL_QUERIES;
  const [a, b] = await measureBoth(run, baseline, feature, checks, max, opts.wait ?? ((ms) => new Promise((r) => setTimeout(r, ms))));
  const metrics: Metric[] = [];
  for (const t of checks.tables) {
    const err = a.errors.get(t.name) ?? b.errors.get(t.name);
    if (err) {
      metrics.push({ table: t.name, metric: "-", changed: false, error: err });
      continue;
    }
    const keys = [...new Set([...a.values.keys(), ...b.values.keys()])].filter((k) => k.startsWith(`${t.name}\u0000`));
    for (const k of keys) {
      const before = a.values.get(k) ?? null;
      const after = b.values.get(k) ?? null;
      const nb = num(before);
      const na = num(after);
      const m: Metric = { table: t.name, metric: k.slice(t.name.length + 1), before, after, changed: before !== after };
      if (nb !== undefined && na !== undefined) {
        m.delta = Math.round((na - nb) * 1e6) / 1e6;
        if (nb !== 0) m.pct = Math.round(((na - nb) / Math.abs(nb)) * 1000) / 10;
        m.changed = na !== nb;
      }
      metrics.push(m);
    }
  }
  return { baseline, feature, item: checks.item, how: a.how || b.how, metrics, verdict: verdictOf(metrics) };
}

const fmt = (v: unknown): string => (v === null || v === undefined ? "NULL" : typeof v === "number" ? (Number.isInteger(v) ? String(v) : String(Math.round(v * 1000) / 1000)) : String(v));
const sign = (n: number): string => (n > 0 ? `+${fmt(n)}` : fmt(n));

export function verdictOf(metrics: Metric[]): string {
  const bad = metrics.filter((m) => m.error);
  const ok = metrics.filter((m) => !m.error);
  const changed = ok.filter((m) => m.changed);
  const parts: string[] = [];
  if (!ok.length && bad.length) return `no data could be measured (${bad.length} table(s) failed)`;
  parts.push(changed.length ? `${changed.length} of ${ok.length} metrics changed: ${changed.slice(0, 5).map((m) => `${m.table} ${m.metric} ${m.delta !== undefined ? sign(m.delta) : `${fmt(m.before)} -> ${fmt(m.after)}`}`).join(", ")}${changed.length > 5 ? ", ..." : ""}` : `no metric changed (${ok.length} measured)`);
  if (bad.length) parts.push(`${bad.length} table(s) failed: ${bad.map((m) => m.table).join(", ")}`);
  return parts.join("; ");
}

export function renderText(d: DataDiff): string {
  const rows = d.metrics.map((m) => (m.error ? [m.table, "-", "-", "-", `error: ${m.error}`] : [m.table, m.metric, fmt(m.before), fmt(m.after), m.delta !== undefined ? `${sign(m.delta)}${m.pct !== undefined ? ` (${m.pct > 0 ? "+" : ""}${m.pct}%)` : ""}` : m.changed ? "changed" : "="]));
  const head = ["table", "metric", "before", "after", "delta"];
  const all = [head, ...rows];
  const w = head.map((_, i) => Math.max(...all.map((r) => r[i].length)));
  const line = (r: string[]) => r.map((c, i) => c.padEnd(w[i])).join("  ").trimEnd();
  return [`Data before/after: baseline ${d.baseline}, feature ${d.feature}, ${d.item} (read-only, via ${d.how || "n/a"})`, line(head), ...rows.map(line), `Verdict: ${d.verdict}`].join("\n");
}

export function sectionHeading(team: TeamConfig, checks: DataChecks): string {
  if (checks.section) return checks.section;
  return (team as { language?: string }).language === "nl" ? "Data vóór/na" : "Data before/after";
}

/** The PR section: a markdown table with deltas and the verdict, code-owned like Changes. */
export function renderMarkdown(d: DataDiff, lang?: string): string {
  const nl = lang === "nl";
  const esc = (s: string) => s.replace(/\|/g, "\\|");
  const rows = d.metrics.map((m) => (m.error ? `| ${esc(m.table)} | - | - | - | ${esc(m.error)} |` : `| ${esc(m.table)} | ${esc(m.metric)} | ${fmt(m.before)} | ${fmt(m.after)} | ${m.delta !== undefined ? `${sign(m.delta)}${m.pct !== undefined ? ` (${m.pct > 0 ? "+" : ""}${m.pct}%)` : ""}` : m.changed ? (nl ? "gewijzigd" : "changed") : "="} |`));
  return [
    `| ${nl ? "Tabel" : "Table"} | ${nl ? "Meting" : "Metric"} | ${nl ? "Vóór" : "Before"} | ${nl ? "Na" : "After"} | Delta |`,
    "|---|---|---|---|---|",
    ...rows,
    "",
    nl ? `**Oordeel:** ${d.verdict}` : `**Verdict:** ${d.verdict}`,
    "",
    nl ? `Gemeten (alleen lezen) in ${d.baseline} (vóór) en ${d.feature} (na) op ${d.item}, via ${d.how || "n/a"}.` : `Measured (read-only) in ${d.baseline} (before) and ${d.feature} (after) on ${d.item}, via ${d.how || "n/a"}.`,
  ].join("\n");
}

// ---- workspaces -------------------------------------------------------------------------------------------------------

function pickWorkspace(list: FabricWorkspace[], name: string | undefined, branch: string, what: "baseline" | "feature"): string {
  const byName = name ? (list.find((x) => x.name.toLowerCase() === name.toLowerCase()) ?? ({ name, environment: inferEnv(name) } as FabricWorkspace)) : undefined;
  // baseline: the workspace of the target branch, else the dev workspace; feature: the workspace of the branch, else a feature workspace, else dev
  const byRule = what === "baseline" ? (matchingWorkspaces(list, branch)[0] ?? list.find((x) => x.environment === "dev")) : chooseWorkspace(list, { branch });
  const w = byName ?? byRule;
  if (!w) throw new AihubError(`no ${what} workspace: set dataChecks.${what} in team.yaml, give --${what} <workspace>, or add a fabric.workspaces entry whose branches match '${branch}'`);
  guardEnv(w, undefined); // ACC and PRD are never read by the CLI
  return w.name;
}

export interface DataDiffOpts {
  pr?: string;
  write?: boolean;
  baseline?: string;
  feature?: string;
  json?: boolean;
}

/**
 * The default runner: `aihub fabric sql`, which follows fabric.sqlRoute itself (the SQL endpoint, or Livy when the endpoint cannot be
 * reached from this PC or the team set livy). When the SQL endpoint answers with another error (still provisioning), a lakehouse is read
 * through `aihub fabric livy run` (Spark SQL) once more; a query that already ran through Livy is never run twice.
 */
export function fabricRunner(ctx: Ctx, fabricRun: (argv: string[], ctx: Ctx) => Promise<void>): DataRunner {
  // the JSON the command printed, also when it ended with an error afterwards (several queries: some failed)
  const call = async (argv: string[]): Promise<{ result: Record<string, unknown> }> => {
    const out: string[] = [];
    try {
      await fabricRun([...argv, "--json"], { ...ctx, out: (l) => out.push(l) });
    } catch (e) {
      const printed = out.join("\n");
      if (printed.includes('"results"')) return JSON.parse(printed);
      throw e;
    }
    return JSON.parse(out.join("\n"));
  };
  const how = (r: { route?: string; note?: string }) => (r.route === "livy" ? `Livy (Spark SQL; ${r.note ?? "fabric.sqlRoute"})` : "the SQL endpoint");
  const single = async (workspace: string, item: string, sql: string, itemType = "Lakehouse") => {
    try {
      const r = (await call(["sql", "--workspace", workspace, "--item", item, "--type", itemType, "--query", sql])).result as { columns: string[]; rows: unknown[][]; route?: string; note?: string };
      return { columns: r.columns, rows: r.rows, how: how(r) };
    } catch (sqlError) {
      if (itemType !== "Lakehouse" || /through Livy|used Livy|can only be read through its SQL endpoint|Confirm first/i.test((sqlError as Error).message)) throw sqlError;
      try {
        const r = (await call(["livy", "run", "--workspace", workspace, "--lakehouse", item, "--code", sql, "--kind", "sql"])).result as { columns?: { name: string }[]; rows?: unknown[][] };
        if (!r.columns) throw new AihubError("Livy returned no table");
        return { columns: r.columns.map((c) => c.name), rows: r.rows ?? [], how: "Livy (Spark SQL; the SQL endpoint failed)" };
      } catch {
        throw sqlError;
      }
    }
  };
  const runner: DataRunner = single;
  runner.batch = async (workspace, item, sqls, itemType = "Lakehouse") => {
    if (sqls.length === 1) return [await single(workspace, item, sqls[0], itemType)];
    const r = (await call(["sql", "--workspace", workspace, "--item", item, "--type", itemType, ...sqls.flatMap((q) => ["--query", q])])).result as { route?: string; note?: string; results?: ({ columns: string[]; rows: unknown[][] } | { error: string })[] };
    if (!Array.isArray(r.results)) throw new AihubError("the SQL call returned no results");
    return r.results.map((o) => ("error" in o ? { error: o.error } : { columns: o.columns, rows: o.rows, how: how(r) }));
  };
  return runner;
}

export async function prDataDiff(ctx: Ctx, o: DataDiffOpts, run: DataRunner): Promise<string> {
  const { root, client } = repoClient(ctx);
  const team = loadTeam(root);
  const checks = dataChecksOf(team);
  if (!checks) throw new AihubError("no dataChecks in team.yaml: add dataChecks.item and dataChecks.tables (see docs/team-yaml.md)");
  const pr = await resolvePr(ctx, client, root, o.pr);
  const source = shortBranch(pr.sourceRefName);
  const target = shortBranch(pr.targetRefName);
  const list = fabricWorkspaces(team);
  const baseline = pickWorkspace(list, o.baseline ?? checks.baseline, target, "baseline");
  const feature = pickWorkspace(list, o.feature ?? checks.feature, source, "feature");
  if (baseline.toLowerCase() === feature.toLowerCase()) throw new AihubError(`baseline and feature are the same workspace (${baseline}); nothing to compare. Set dataChecks.feature or --feature <workspace>`);
  const diff = await computeDataDiff(run, checks, baseline, feature, { wait: (ms) => (ctx.env.AIHUB_POLL_MS === "0" ? Promise.resolve() : new Promise((r) => setTimeout(r, ms))) });
  let written = false;
  if (o.write) {
    const lang = (team as { language?: string }).language;
    const heading = sectionHeading(team, checks);
    const description = editSection(pr.description ?? "", heading, { replace: renderMarkdown(diff, lang) });
    await client.patch(`${client.repoPath()}/pullrequests/${pr.pullRequestId}`, { description });
    written = true;
  }
  if (o.json) return JSON.stringify({ pr: pr.pullRequestId, written, ...diff });
  return `${renderText(diff)}${written ? `\nwritten to the '${sectionHeading(team, checks)}' section of PR !${pr.pullRequestId}` : ""}`;
}
