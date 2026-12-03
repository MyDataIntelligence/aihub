import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parse } from "../lib/args.js";
import type { Ctx } from "../lib/context.js";
import { AihubError } from "../lib/errors.js";
import { matchFixes } from "../lib/errorSignature.js";
import { DIGEST_VERSION, analyse, anonymise, digestSession, render, scrubber, userLanguage, type Digest, type RawSession } from "../lib/insights.js";
import { WEEKLY_EVENT, insightsDir, readWeekly, weeklyFile, writeWeekly } from "../lib/insightsWeekly.js";
import { apiRunner, createSession, isRunning, lastAnswer, opencodeApi, promptSession, sessionInfo, type ApiRunner } from "../lib/opencodeApi.js";

export const INSIGHTS_USAGE = `aihub insights [--days 7 | --since <2026-12-01|3d|48h>] [--share] [--summarize <provider/model>] [--from <folder of exported sessions>] [--lang nl|en] [--json]   (your own opencode conversations of the period, read from opencode and counted on this PC without a model: time, cost and context per day, the slowest tools, waiting, repeated attempts, what you had to repeat or correct, needless stops and questions, recurring errors, one proposal per point. --share also writes an anonymised copy to hand over; --summarize adds a summary by that model, which then reads the anonymised copy)
aihub insights show [--json]   (the last report again)
aihub insights weekly on|off|status   (on: one report a week, announced as one line in the bar and in aihub status; no timer or process of its own)`;

/** The title of the chat that writes a summary: such a chat is never counted itself. */
const SUMMARY_TITLE = "aihub insights summary";
const lastFile = (env: NodeJS.ProcessEnv) => join(insightsDir(env), "last.json");

interface Last {
  at: number;
  report: string;
  share?: string;
  summary: string[];
}

function sinceOf(v: { days?: string; since?: string }, now: number): number {
  if (v.since) {
    const span = /^(\d+)\s*([hdw])$/i.exec(v.since.trim());
    if (span) return now - Number(span[1]) * { h: 3_600_000, d: 86_400_000, w: 604_800_000 }[span[2].toLowerCase() as "h" | "d" | "w"];
    const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v.since.trim());
    if (day) return new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3])).getTime();
    throw new AihubError(`--since ${v.since}: give a date (2026-12-01) or a span (3d, 48h, 2w)`);
  }
  const days = v.days === undefined ? 7 : Number(v.days);
  if (!Number.isFinite(days) || days <= 0) throw new AihubError("--days must be a number of days, e.g. --days 7");
  return now - days * 86_400_000;
}

const updatedOf = (info: Record<string, any>): number => Number(info?.time?.updated ?? info?.time?.created ?? 0);

/** The sessions of the service that changed since `since`, newest first (the list is paged with its own cursor). */
function listSessions(since: number, api: ApiRunner): Record<string, any>[] {
  const out: Record<string, any>[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 80; page++) {
    const res = opencodeApi("GET", `/api/session${cursor ? `?cursor=${cursor}` : ""}`, undefined, api) as { data?: Record<string, any>[]; cursor?: { next?: string | null } } | undefined;
    const rows = Array.isArray(res?.data) ? res.data : [];
    out.push(...rows);
    const next = res?.cursor?.next ?? undefined;
    if (!rows.length || !next || next === cursor || Math.min(...rows.map(updatedOf)) < since) break;
    cursor = next;
  }
  const seen = new Set<string>();
  return out.filter((s) => s?.id && updatedOf(s) >= since && !seen.has(s.id) && seen.add(s.id) && s.title !== SUMMARY_TITLE);
}

/** One conversation with all its messages: the export of opencode 2.4, or the session and its message pages where there is no export. */
function readSession(info: Record<string, any>, api: ApiRunner): RawSession {
  const id = encodeURIComponent(String(info.id));
  try {
    const res = opencodeApi("GET", `/api/session/${id}/export`, undefined, api) as { data?: RawSession } & Partial<RawSession>;
    const d = res?.data ?? res;
    if (d && Array.isArray(d.messages)) return { info: { ...info, ...(d.info ?? {}) }, messages: d.messages };
  } catch (e) {
    if (!/HTTP 404|Not Found/i.test((e as Error).message)) throw e;
  }
  const messages: Record<string, any>[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 400; page++) {
    const res = opencodeApi("GET", `/api/session/${id}/message${cursor ? `?cursor=${cursor}` : ""}`, undefined, api) as { data?: Record<string, any>[]; cursor?: { next?: string | null } } | undefined;
    const rows = Array.isArray(res?.data) ? res.data : [];
    messages.push(...rows);
    const next = res?.cursor?.next ?? undefined;
    if (!rows.length || !next || next === cursor) break;
    cursor = next;
  }
  return { info, messages };
}

/** The digests of the conversations since `since`: read from opencode once, then kept on this PC until the conversation changes. */
/** A digest of a conversation is kept this long at least (longer when the period asked for is longer). */
export const DIGEST_KEEP_MS = 90 * 86_400_000;

/** Removes digests no period reaches any more: one file per conversation ever read, kept for ever before. */
function pruneDigests(cache: string, keepMs: number, now: number): void {
  try {
    for (const n of readdirSync(cache)) {
      if (!n.endsWith(".json")) continue;
      const f = join(cache, n);
      if (now - statSync(f).mtimeMs > keepMs) rmSync(f, { force: true });
    }
  } catch {
    /* a cache */
  }
}

function fromService(env: NodeJS.ProcessEnv, since: number, api: ApiRunner, now: number): { digests: Digest[]; unread: number } {
  let sessions: Record<string, any>[];
  try {
    sessions = listSessions(since, api);
  } catch (e) {
    throw new AihubError(`${(e as Error).message}; aihub insights reads the conversations from opencode 2.4 or later (its background service); a folder of exported sessions works too: aihub insights --from <folder>`);
  }
  const cache = join(insightsDir(env), "cache");
  mkdirSync(cache, { recursive: true });
  // a digest is written when its conversation changed: one older than the period holds no conversation of it
  pruneDigests(cache, Math.max(DIGEST_KEEP_MS, now - since), now);
  const digests: Digest[] = [];
  let unread = 0;
  for (const info of sessions) {
    const file = join(cache, `${String(info.id).replace(/[^A-Za-z0-9_-]/g, "")}.json`);
    try {
      const kept = JSON.parse(readFileSync(file, "utf8")) as Digest;
      if (kept.v === DIGEST_VERSION && kept.updated === updatedOf(info)) {
        digests.push(kept);
        continue;
      }
    } catch {
      /* not read before */
    }
    try {
      const d = digestSession(readSession(info, api));
      d.updated = updatedOf(info);
      writeFileSync(file, JSON.stringify(d), "utf8");
      digests.push(d);
    } catch {
      unread++;
    }
  }
  return { digests, unread };
}

/** A folder of exported sessions (`{ data: { info, messages } }` per file; an `index.json` may name the parents). */
function fromFolder(folder: string): { digests: Digest[]; unread: number } {
  if (!existsSync(folder) || !statSync(folder).isDirectory()) throw new AihubError(`--from ${folder}: no such folder; give the folder with the exported sessions (one .json per conversation)`);
  const files: string[] = [];
  const walk = (dir: string, depth: number) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory() && depth < 2) walk(join(dir, e.name), depth + 1);
      else if (e.isFile() && e.name.endsWith(".json")) files.push(join(dir, e.name));
    }
  };
  walk(folder, 0);
  const parents = new Map<string, string>();
  const digests: Digest[] = [];
  let unread = 0;
  for (const f of files) {
    try {
      const j = JSON.parse(readFileSync(f, "utf8"));
      if (Array.isArray(j)) {
        for (const row of j) if (row?.id && row?.parentID) parents.set(String(row.id), String(row.parentID));
        continue;
      }
      const d = (j?.data ?? j) as RawSession;
      if (d?.info?.id && Array.isArray(d.messages)) digests.push(digestSession(d));
    } catch {
      unread++;
    }
  }
  if (!digests.length) throw new AihubError(`--from ${folder}: no exported session in it (a .json file with info and messages per conversation)`);
  for (const d of digests) if (!d.parent && parents.has(d.id)) d.parent = parents.get(d.id);
  return { digests: digests.filter((d) => d.title !== SUMMARY_TITLE), unread };
}

/** The known cause and fix of an error line, from the work error log on this PC. */
async function knownErrors(env: NodeJS.ProcessEnv): Promise<(line: string) => { id: string; cause?: string; fix?: string } | undefined> {
  try {
    const rows = (await import("../lib/workErrors.js")).allRows(env);
    if (!rows.length) return () => undefined;
    const fixes = rows.map((r) => ({ error: r.message, fix: r.id }));
    return (line) => {
      const id = matchFixes(fixes, line)[0]?.fix.fix;
      const row = id ? rows.find((r) => r.id === id) : undefined;
      return row ? { id: row.id, ...(row.cause ? { cause: row.cause } : {}), ...(row.fix ? { fix: row.fix } : {}) } : undefined;
    };
  } catch {
    return () => undefined;
  }
}

/** One model turn in a chat of its own: the model reads the anonymised report and answers with a short summary. */
async function modelSummary(ctx: Ctx, model: string, file: string, lang: "nl" | "en", api: ApiRunner | undefined): Promise<string> {
  const made = createSession({ title: SUMMARY_TITLE, directory: insightsDir(ctx.env), model }, api);
  const ask =
    lang === "nl"
      ? "Lees het bijgevoegde rapport. Antwoord alleen met een samenvatting in gewone taal van hooguit zes zinnen: wat kostte de meeste tijd, wat moet de gebruiker als eerste veranderen. Gebruik geen tools en verzin geen cijfers."
      : "Read the attached report. Answer only with a summary in plain words of at most six sentences: what cost the most time, what should the user change first. Use no tools and invent no numbers.";
  promptSession(made.id, ask, [{ path: file, name: basename(file) }], api);
  const sleep = ctx.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let i = 0; i < 45; i++) {
    await sleep(4000);
    const info = sessionInfo(made.id, api);
    if (!isRunning(info) && (info.time?.idle || info.outcome)) break;
  }
  const answer = lastAnswer(made.id, api);
  if (!answer) throw new AihubError(`${model} gave no summary within three minutes; the report without it is written (leave --summarize out, or name another model: opencode models lists them)`);
  return answer;
}

function stamp(ms: number): string {
  const d = new Date(ms);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

/**
 * aihub insights: the user's own opencode conversations of a period, counted on this PC. Reads only; writes only into the
 * aihub config folder. Nothing leaves the PC: the anonymised copy of --share is a file the user hands over himself.
 */
export async function run(argv: string[], ctx: Ctx, api?: ApiRunner): Promise<void> {
  const p = parse(
    argv,
    { days: { type: "string" }, since: { type: "string" }, from: { type: "string" }, share: { type: "boolean" }, summarize: { type: "string" }, lang: { type: "string" }, json: { type: "boolean" }, weekly: { type: "boolean" } },
    true,
  );
  const v = p.values;
  const [sub, arg] = p.positionals;
  const env = ctx.env;
  const now = (ctx.now ?? Date.now)();

  if (sub === "weekly") {
    const w = readWeekly(env);
    if (arg === "on") {
      writeWeekly(env, { ...w, on: true });
      return void ctx.out("weekly report on: once a week the report is made when the bar or `aihub status` runs anyway (no timer, no process of its own); it shows as one line (\"weekly report ready\") and opens with: aihub insights show. Off again: aihub insights weekly off");
    }
    if (arg === "off") {
      rmSync(weeklyFile(env), { force: true });
      await clearEvent(env);
      return void ctx.out("weekly report off: nothing runs and nothing is checked any more; aihub insights still makes a report when you ask");
    }
    if (arg === "status" || arg === undefined) return void ctx.out(w.on ? `weekly report on${w.lastRun ? `, last made ${stamp(w.lastRun)}` : ", not made yet"}${w.ready ? `; ready: ${w.ready.report}` : ""}` : "weekly report off (aihub insights weekly on)");
    throw new AihubError("aihub insights weekly on|off|status");
  }
  if (sub === "show") {
    let last: Last;
    try {
      last = JSON.parse(readFileSync(lastFile(env), "utf8")) as Last;
    } catch {
      throw new AihubError("no report made yet; make one: aihub insights --days 7");
    }
    const w = readWeekly(env);
    if (w.ready) {
      writeWeekly(env, { ...w, ready: undefined });
      await clearEvent(env);
    }
    if (v.json) return void ctx.out(JSON.stringify(last));
    for (const l of last.summary) ctx.out(l);
    ctx.out(`report (${stamp(last.at)}): ${last.report}${last.share ? `\nanonymised copy to hand over: ${last.share}` : ""}`);
    return;
  }
  if (sub) throw new AihubError(`usage:\n${INSIGHTS_USAGE}`);

  const since = sinceOf(v, now);
  const read = v.from ? fromFolder(resolve(ctx.cwd, v.from)) : fromService(env, since, api ?? apiRunner(120_000), now);
  // an export folder is read as a whole when no period is asked: its conversations may be older than a week
  const from = v.from && !v.since && !v.days ? Math.min(...read.digests.map((d) => d.created || d.updated)) : since;
  const until = v.from ? Math.max(now, ...read.digests.map((d) => d.updated)) : now;
  const lang = v.lang === "nl" || v.lang === "en" ? v.lang : userLanguage(read.digests);
  const report = analyse(read.digests, { since: from, until, known: await knownErrors(env) });
  if (!report.conversations && !report.subagents) {
    if (v.json) return void ctx.out(JSON.stringify({ conversations: 0 }));
    if (read.unread) throw new AihubError(`opencode gave none of the ${read.unread} conversation(s) of this period (is its service running? opencode 2.4 or later is needed); a folder of exported sessions works too: aihub insights --from <folder>`);
    return void ctx.out(lang === "nl" ? "geen gesprekken in deze periode (ruimer: aihub insights --days 30)" : "no conversations in this period (wider: aihub insights --days 30)");
  }

  const dir = insightsDir(env);
  mkdirSync(dir, { recursive: true });
  const name = `insights-${stamp(until)}`;
  const persons = [env.USERNAME, env.USER, basename(env.USERPROFILE || env.HOME || homedir())].filter((x): x is string => !!x);
  const shared = v.share || v.summarize ? anonymise(report, scrubber(read.digests, persons)) : undefined;
  let summaryText: string | undefined;
  let summaryFailed: string | undefined;
  const shareFile = join(dir, `${name}-share.md`);
  if (shared) writeFileSync(shareFile, `${render(shared, lang, { shared: true }).markdown}\n`, "utf8");
  if (shared && v.summarize) {
    try {
      summaryText = await modelSummary(ctx, v.summarize, shareFile, lang, api);
    } catch (e) {
      summaryFailed = (e as Error).message;
    }
    if (summaryText) writeFileSync(shareFile, `${render(shared, lang, { shared: true, modelSummary: summaryText }).markdown}\n`, "utf8");
    if (!v.share) rmSync(shareFile, { force: true });
  }
  const out = render(report, lang, { modelSummary: summaryText });
  const file = join(dir, `${name}.md`);
  writeFileSync(file, `${out.markdown}\n`, "utf8");
  const last: Last = { at: now, report: file, ...(v.share ? { share: shareFile } : {}), summary: out.summary };
  writeFileSync(lastFile(env), JSON.stringify(last), "utf8");

  if (v.weekly) {
    // the detached weekly run: one line for the bar (an event like those of aihub watch) and for aihub status
    const line = lang === "nl" ? "weekrapport klaar: aihub insights show" : "weekly report ready: aihub insights show";
    writeWeekly(env, { ...readWeekly(env), lastRun: now, startedAt: undefined, ready: { report: file, at: now, line } });
    (await import("../lib/open.js")).storeEvent(env, { id: WEEKLY_EVENT, repo: dir, message: line, prompt: "aihub insights show", at: now });
    return;
  }
  if (v.json) return void ctx.out(JSON.stringify({ report, file, ...(v.share ? { shareFile } : {}), summary: out.summary, unread: read.unread, ...(summaryText ? { modelSummary: summaryText } : {}) }));
  if (summaryText) ctx.out(summaryText.trim());
  for (const l of out.summary) ctx.out(l);
  const nl = lang === "nl";
  ctx.out(nl ? `rapport (blijft op deze pc): ${file}` : `report (stays on this PC): ${file}`);
  if (v.share) ctx.out(nl ? `geanonimiseerde kopie om door te geven (lees hem eerst na): ${shareFile}` : `anonymised copy to hand over (read it first): ${shareFile}`);
  if (read.unread) ctx.out(nl ? `${read.unread} gesprek(ken) niet gelezen (opencode gaf ze niet)` : `${read.unread} conversation(s) not read (opencode did not give them)`);
  if (summaryFailed) ctx.out(summaryFailed);
}

/** Takes the bar line of the weekly report away (the report was opened, or weekly went off). */
async function clearEvent(env: NodeJS.ProcessEnv): Promise<void> {
  rmSync(join((await import("../lib/open.js")).openHome(env), `${WEEKLY_EVENT}.json`), { force: true });
}
