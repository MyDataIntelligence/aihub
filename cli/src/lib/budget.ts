import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { defaultExec } from "./auth.js";
import { opencodeData } from "./clients.js";
import { configHome } from "./configHome.js";
import type { Ctx } from "./context.js";
import { readState, stateFile, writeState, type RunState } from "./e2e/state.js";
import { AihubError } from "./errors.js";
import { renameInPlace, withFileLock } from "./fileLock.js";
import { folderKey, sessionSize, where, writeHandoff } from "./newChat.js";

/**
 * A budget per chat as a percentage of the monthly GitHub Copilot allowance ("this chat at most 5%"). At 80% of the limit one
 * warning (chat, run state and the folder's budget file for the bar); at 100% the agent finishes the step, the handoff is written
 * and the agent asks whether it may go on: "ga door" raises the limit once by the same step, "zonder grens" switches it off for
 * this chat.
 *
 * How it is measured: the Copilot usage endpoint (`GET https://api.<host>/copilot_internal/user`, the one VS Code's Copilot status
 * and opencode's Copilot login read) gives the month's allowance and what is used. A chat's use is the difference in "used"
 * between the chat's first reading and now. That counts the chat's subagents, and also every other Copilot use of the account in
 * that time (another chat, the editor); the output says so. opencode 2.0's own cost of the session (and its subagents) is shown
 * next to it as an estimate when it is above 0. One request per reading, kept 2 minutes; a failure 10 minutes.
 */

// ---- settings --------------------------------------------------------------------------------------------------------------

const settingsFile = (env: NodeJS.ProcessEnv) => join(configHome(env), "settings.json");

function readSettings(env: NodeJS.ProcessEnv): Record<string, unknown> {
  try {
    return JSON.parse(readFileSync(settingsFile(env), "utf8").replace(/^﻿/, "")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** `chatBudgetPercentOfMonthlyCopilot` in settings.json: the limit of every chat (0 or absent: off). */
export function defaultLimit(env: NodeJS.ProcessEnv): number {
  const v = readSettings(env).chatBudgetPercentOfMonthlyCopilot;
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

/** "5%", "5", "2,5 %" -> 5 / 2.5. */
export function parsePercent(text: string): number {
  const m = /^\s*(\d+(?:[.,]\d+)?)\s*%?\s*$/.exec(text);
  const n = m ? Number(m[1].replace(",", ".")) : NaN;
  if (!Number.isFinite(n) || n <= 0 || n > 100) throw new AihubError(`'${text}' is not a percentage between 0 and 100 (example: aihub budget set 5%)`);
  return n;
}

// ---- where to ask, and with which sign-in ----------------------------------------------------------------------------------

/** "octo" -> "octo.ghe.com", "https://octo.ghe.com/" -> "octo.ghe.com"; github.com and anything else that is not a host: undefined. */
export function enterpriseHost(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const t = value.trim().replace(/\/+$/, "");
  if (!t) return undefined;
  if (/^[a-z0-9-]+$/i.test(t)) return `${t.toLowerCase()}.ghe.com`;
  try {
    const u = new URL(/^https?:\/\//i.test(t) ? t : `https://${t}`);
    const host = u.host.toLowerCase().replace(/^api\./, "");
    if (["github.com", "www.github.com"].includes(host) || u.username || u.password || u.search) return undefined;
    return host;
  } catch {
    return undefined;
  }
}

/**
 * VS Code's own GitHub Enterprise setting: `github-enterprise.uris` (a list; its first entry), else the older
 * `github-enterprise.uri`. Read from the user settings of VS Code (APPDATA / HOME of the environment; nothing when the environment
 * names no home, so tests never read a real machine's settings).
 */
export function vscodeEnterpriseHost(env: NodeJS.ProcessEnv): string | undefined {
  const home = env.USERPROFILE || env.HOME;
  const base =
    process.platform === "win32"
      ? env.APPDATA && join(env.APPDATA, "Code", "User")
      : home && (process.platform === "darwin" ? join(home, "Library", "Application Support", "Code", "User") : join(env.XDG_CONFIG_HOME || join(home, ".config"), "Code", "User"));
  if (!base) return undefined;
  try {
    // settings.json is JSONC: drop whole-line comments, then read the two keys with a pattern (no full JSONC parser needed)
    const text = readFileSync(join(base, "settings.json"), "utf8").replace(/^\s*\/\/.*$/gm, "");
    const list = /"github-enterprise\.uris"\s*:\s*\[([^\]]*)\]/.exec(text)?.[1];
    for (const m of (list ?? "").matchAll(/"([^"]+)"/g)) {
      const h = enterpriseHost(m[1]);
      if (h) return h;
    }
    return enterpriseHost(/"github-enterprise\.uri"\s*:\s*"([^"]+)"/.exec(text)?.[1]);
  } catch {
    return undefined;
  }
}

export interface CopilotLogin {
  token: string;
  /** github.com or the enterprise host the login belongs to */
  host: string;
  source: "opencode" | "opencode-legacy";
}

function loginOf(raw: unknown, source: CopilotLogin["source"]): CopilotLogin | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const v = raw as { type?: string; refresh?: unknown; access?: unknown; key?: unknown; enterpriseUrl?: unknown; metadata?: { enterpriseUrl?: unknown } };
  // an OAuth login keeps the GitHub token in "refresh" (opencode sends that one to copilot_internal/user itself)
  const token = v.type === "oauth" ? v.refresh : v.type === "api" ? v.key : undefined;
  if (typeof token !== "string" || token.length < 20) return undefined;
  const enterprise = v.metadata?.enterpriseUrl ?? v.enterpriseUrl;
  return { token, host: enterpriseHost(enterprise) ?? "github.com", source };
}

/**
 * The GitHub Copilot login opencode already has, read in memory only (never copied, stored or printed): opencode 2.0 keeps it in
 * its database (`opencode.db`, table `credential`, integration `github-copilot`), opencode 1.x in `auth.json`. opencode itself
 * sends this token to `copilot_internal/user` (its Copilot provider), so it is the one that works without a new sign-in. Needs
 * Node's built-in `node:sqlite` (Node 22.5+) for 2.0; without it only the 1.x file is read.
 */
export async function opencodeCopilotLogin(env: NodeJS.ProcessEnv): Promise<CopilotLogin | undefined> {
  const data = opencodeData(env);
  if (!data) return undefined;
  const db = join(data, "opencode.db");
  if (existsSync(db)) {
    const warn = process.emitWarning;
    try {
      // node:sqlite is experimental in Node 22: its warning would land in the agent's output
      process.emitWarning = (() => undefined) as typeof process.emitWarning;
      const { DatabaseSync } = (await import("node:sqlite" as string)) as { DatabaseSync: new (p: string, o: { readOnly: boolean }) => { prepare(q: string): { all(): unknown[] }; close(): void } };
      const conn = new DatabaseSync(db, { readOnly: true });
      try {
        const rows = conn.prepare("SELECT value FROM credential WHERE integration_id IN ('github-copilot', 'github-copilot-enterprise') ORDER BY active DESC, time_updated DESC").all() as { value: string }[];
        for (const r of rows) {
          let v: unknown;
          try {
            v = JSON.parse(r.value);
          } catch {
            continue;
          }
          const l = loginOf(v, "opencode");
          if (l) return l;
        }
      } finally {
        conn.close();
      }
    } catch {
      /* no node:sqlite, another schema, or the database is busy: the next source */
    } finally {
      process.emitWarning = warn;
    }
  }
  try {
    const auth = JSON.parse(readFileSync(join(data, "auth.json"), "utf8")) as Record<string, unknown>;
    return loginOf(auth["github-copilot-enterprise"], "opencode-legacy") ?? loginOf(auth["github-copilot"], "opencode-legacy");
  } catch {
    return undefined;
  }
}

export interface Endpoint {
  url: string;
  host: string;
  /** where the host came from (shown in `aihub budget`; never a token) */
  hostSource: string;
}

/**
 * The endpoint, in this order: `AIHUB_COPILOT_USAGE_URL`; `copilotEnterpriseHost` in the aihub settings; the host of opencode's
 * Copilot login; VS Code's `github-enterprise.uris` / `github-enterprise.uri`; github.com. The URL is
 * `https://api.<host>/copilot_internal/user`, as VS Code and opencode build it.
 */
export function usageEndpoint(env: NodeJS.ProcessEnv, login?: CopilotLogin): Endpoint {
  if (env.AIHUB_COPILOT_USAGE_URL) return { url: env.AIHUB_COPILOT_USAGE_URL, host: new URL(env.AIHUB_COPILOT_USAGE_URL).host.replace(/^api\./, ""), hostSource: "AIHUB_COPILOT_USAGE_URL" };
  const at = (host: string, hostSource: string): Endpoint => ({ url: host === "github.com" ? "https://api.github.com/copilot_internal/user" : `https://api.${host}/copilot_internal/user`, host, hostSource });
  const own = enterpriseHost(readSettings(env).copilotEnterpriseHost);
  if (own) return at(own, "copilotEnterpriseHost");
  if (login) return at(login.host, `the ${login.source} Copilot login`);
  const vs = vscodeEnterpriseHost(env);
  if (vs) return at(vs, "VS Code github-enterprise.uris/uri");
  return at("github.com", "github.com (default)");
}

/**
 * The token for `host`, in this order: `AIHUB_COPILOT_TOKEN`; `COPILOT_GITHUB_TOKEN` (GitHub's Copilot CLI and opencode read it);
 * opencode's Copilot login when it is for this host; the GitHub CLI's sign-in for the host (`gh auth token --hostname`). Never
 * stored, logged or printed.
 */
function token(ctx: Ctx, host: string, login?: CopilotLogin): { token: string; source: string } | undefined {
  if (ctx.env.AIHUB_COPILOT_TOKEN) return { token: ctx.env.AIHUB_COPILOT_TOKEN, source: "AIHUB_COPILOT_TOKEN" };
  if (ctx.env.COPILOT_GITHUB_TOKEN) return { token: ctx.env.COPILOT_GITHUB_TOKEN, source: "COPILOT_GITHUB_TOKEN" };
  if (login && login.host === host) return { token: login.token, source: `the ${login.source} Copilot login` };
  try {
    const t = (ctx.exec ?? defaultExec)("gh", ["auth", "token", "--hostname", host]).trim();
    return /^\S{20,}$/.test(t) ? { token: t, source: "gh auth token" } : undefined;
  } catch {
    return undefined;
  }
}

// ---- the answer ------------------------------------------------------------------------------------------------------------

export interface Usage {
  /** the quota that carries the use: credits, premium requests, or chat on a free plan */
  quota: string;
  total: number;
  used: number;
  resetAt?: string;
  url: string;
  at: number;
  /** where the host and the token came from (no values) */
  hostSource?: string;
  tokenSource?: string;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
/** A finite number, also from a numeric string (the endpoint is not documented). */
const num = (v: unknown): number | undefined => {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return undefined;
};

export type Parsed = { ok: true; usage: Omit<Usage, "url" | "at"> } | { ok: false; why: string };

/** The quota that carries the use: credits, then premium requests, then chat (a free plan); one with a monthly allowance. */
export function parseUsage(json: unknown): Parsed {
  if (!isObj(json) || !isObj(json.quota_snapshots)) return { ok: false, why: "the answer has no quota_snapshots (its shape changed?)" };
  const snaps = json.quota_snapshots;
  const all = Object.keys(snaps).filter((k) => isObj(snaps[k]));
  const order = [(k: string) => /credit/i.test(k), (k: string) => /^premium/i.test(k), (k: string) => /^chat$/i.test(k)];
  const withAllowance = all.filter((k) => (snaps[k] as Obj).unlimited !== true && (num((snaps[k] as Obj).entitlement) ?? 0) > 0);
  const key = order.map((f) => withAllowance.find(f)).find(Boolean);
  if (!key) {
    const shared = all.some((k) => num((snaps[k] as Obj).credits_used) !== undefined && (snaps[k] as Obj).unlimited !== true);
    return { ok: false, why: shared ? "no monthly allowance per user (a shared pool of the organisation): a % of it cannot be measured" : "no monthly allowance in the answer (an unlimited plan?)" };
  }
  const s = snaps[key] as Obj;
  const total = num(s.entitlement)!;
  const remaining = num(s.quota_remaining) ?? num(s.remaining);
  const pctLeft = num(s.percent_remaining);
  const used = num(s.credits_used) ?? (remaining !== undefined ? total - remaining : pctLeft !== undefined ? (total * (100 - pctLeft)) / 100 : undefined);
  if (used === undefined) return { ok: false, why: "the answer has an allowance but no use against it" };
  const reset = [json.quota_reset_date_utc, json.quota_reset_date].find((v): v is string => typeof v === "string" && !Number.isNaN(Date.parse(v)));
  return { ok: true, usage: { quota: key, total, used: Math.max(0, used), resetAt: reset } };
}

/** One reading is kept this long (a commit and a PR right after it ask once). A failure is kept longer: no request per command. */
export const USAGE_FRESH_MS = 2 * 60_000;
export const FAILURE_FRESH_MS = 10 * 60_000;

/** `copilotUsageCacheSeconds` in the aihub settings: how long one reading is kept (default 120; 0 = a request per finished step). */
export function usageFreshMs(env: NodeJS.ProcessEnv): number {
  const v = readSettings(env).copilotUsageCacheSeconds;
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v * 1000 : USAGE_FRESH_MS;
}

const usageCache = (env: NodeJS.ProcessEnv) => join(configHome(env), "copilot-usage.json");

export type Reading = { ok: true; usage: Usage } | { ok: false; why: string; hostSource?: string };

/** The usage now (cached 2 minutes; a failure 10 minutes unless `fresh`). */
export async function readUsage(ctx: Ctx, o: { fresh?: boolean } = {}): Promise<Reading> {
  const now = (ctx.now ?? Date.now)();
  const login = ctx.env.AIHUB_COPILOT_TOKEN || ctx.env.COPILOT_GITHUB_TOKEN ? undefined : await opencodeCopilotLogin(ctx.env);
  const ep = usageEndpoint(ctx.env, login);
  try {
    const c = JSON.parse(readFileSync(usageCache(ctx.env), "utf8")) as { at: number; url: string; usage?: Usage; why?: string };
    if (c.url === ep.url && c.usage && now - c.at < usageFreshMs(ctx.env) && !o.fresh) return { ok: true, usage: c.usage };
    if (c.url === ep.url && c.why && now - c.at < FAILURE_FRESH_MS && !o.fresh) return { ok: false, why: c.why, hostSource: ep.hostSource };
  } catch {
    /* no cache */
  }
  const keep = (r: Reading): Reading => {
    try {
      mkdirSync(dirname(usageCache(ctx.env)), { recursive: true });
      writeFileSync(usageCache(ctx.env), JSON.stringify({ at: now, url: ep.url, ...(r.ok ? { usage: r.usage } : { why: r.why }) }) + "\n", "utf8");
    } catch {
      /* the cache is a convenience */
    }
    return r;
  };
  const t = token(ctx, ep.host, login);
  if (!t) return keep({ ok: false, why: `no GitHub Copilot sign-in for ${ep.host} (sign in to GitHub Copilot in opencode, or gh auth login --hostname ${ep.host})`, hostSource: ep.hostSource });
  try {
    const res = await ctx.fetch(ep.url, { headers: { Authorization: `Bearer ${t.token}`, Accept: "application/json", "User-Agent": "aihub-cli" }, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) {
      const hint = res.status === 401 || res.status === 403 ? ` with ${t.source}: sign in again` : res.status === 404 ? ` with ${t.source}: no Copilot seat for this sign-in, or it lacks access` : "";
      return keep({ ok: false, why: `${ep.host} answered ${res.status}${hint}`, hostSource: ep.hostSource });
    }
    const p = parseUsage(await res.json());
    return keep(p.ok ? { ok: true, usage: { ...p.usage, url: ep.url, at: now, hostSource: ep.hostSource, tokenSource: t.source } } : { ok: false, why: `${ep.host}: ${p.why}`, hostSource: ep.hostSource });
  } catch (e) {
    return keep({ ok: false, why: `${ep.host} not reachable (${(e as Error).message})`, hostSource: ep.hostSource });
  }
}

// ---- the budget of one chat ------------------------------------------------------------------------------------------------

export type BudgetLevel = "ok" | "warning" | "reached" | "off" | "unmeasured";

export interface Budget {
  /** the chat: opencode 2.0's session id (plugin aihub-session-size), else "manual" (from `aihub budget set` on) */
  sessionID: string;
  limit: number;
  step: number;
  off?: boolean;
  /** the first reading of this chat */
  base?: { used: number; total: number; quota: string; at: number };
  warned?: number;
  reached?: number;
  /** for the bar (read with the folder's key, no command needed): where the chat stands at the last reading */
  state?: { level: BudgetLevel; chatPercent?: number; monthPercent?: number; at: string };
}

/** The chat that runs here: the folder of the opencode 2.0 size file, else this folder. */
function chatOf(ctx: Ctx): { sessionID: string; dir: string; costUsd?: number } {
  const s = sessionSize(ctx) as (ReturnType<typeof sessionSize> & { subagentCostUsd?: number }) | undefined;
  return s ? { sessionID: s.sessionID, dir: s.directory, costUsd: (s.costUsd || 0) + (s.subagentCostUsd || 0) } : { sessionID: "manual", dir: ctx.cwd };
}

/** `<config home>/sessions/<folder key>.budget.json`: the budget of the chat in that folder (never in a work folder). */
export const budgetFile = (env: NodeJS.ProcessEnv, dir: string) => join(configHome(env), "sessions", `${folderKey(dir)}.budget.json`);

function readBudget(ctx: Ctx): { file: string; chat: ReturnType<typeof chatOf>; b?: Budget } {
  const chat = chatOf(ctx);
  const file = budgetFile(ctx.env, chat.dir);
  let b: Budget | undefined;
  try {
    b = JSON.parse(readFileSync(file, "utf8")) as Budget;
  } catch {
    /* none yet */
  }
  if (b && b.sessionID !== chat.sessionID) b = undefined; // another chat: its own budget
  if (!b) {
    const limit = defaultLimit(ctx.env);
    if (limit) b = { sessionID: chat.sessionID, limit, step: limit };
  }
  return { file, chat, b };
}

const saveBudget = (file: string, b: Budget) => {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  writeFileSync(tmp, JSON.stringify(b) + "\n", "utf8");
  renameInPlace(tmp, file);
};

/**
 * One read-change-write of the budget file at a time. A reading waits on the network (up to 10 s) between reading the file
 * and writing it; meanwhile the user can say "ga door" (raise) or "zonder grens" (off), and a subagent of the same chat
 * finishes a step too. The change starts from the file as it is now, so it never writes an older limit or flag back.
 * `mine`: the budget this run read; it counts when the file has none for this chat.
 */
function updateBudget<T>(file: string, mine: Budget, fn: (cur: Budget) => T): T {
  return withFileLock(`${file}.lock`, "the chat budget", () => {
    let cur: Budget | undefined;
    try {
      cur = JSON.parse(readFileSync(file, "utf8")) as Budget;
    } catch {
      /* none yet */
    }
    if (!cur || cur.sessionID !== mine.sessionID) cur = { ...mine };
    const out = fn(cur);
    saveBudget(file, cur);
    return out;
  });
}

/** One AI credit is $0.01 (GitHub's usage-based billing); opencode prices a Copilot model with the provider's list price. */
export const USD_PER_CREDIT = 0.01;

export interface BudgetState {
  limit: number;
  off: boolean;
  /** % of the monthly allowance this chat used (undefined: not measured) */
  chatPercent?: number;
  chatUsed?: number;
  monthPercent?: number;
  usage?: Usage;
  why?: string;
  since?: number;
  /** "endpoint": the difference in "used"; "opencode": opencode's cost of the session as credits (the endpoint could not be read) */
  measuredBy?: "endpoint" | "opencode";
  /** opencode 2.0's cost of this chat and its subagents in USD (0 or absent: none reported, e.g. a Copilot model priced at 0) */
  opencodeCostUsd?: number;
  method: string;
}

const round2 = (n: number | undefined) => (n === undefined ? undefined : Math.round(n * 100) / 100);
const fmt = (n: number, nl: boolean, d = 1) => n.toFixed(d).replace(".", nl ? "," : ".");
const levelOf = (b: Budget, s: BudgetState): BudgetLevel => (b.off ? "off" : s.chatPercent === undefined ? "unmeasured" : s.chatPercent >= b.limit ? "reached" : s.chatPercent >= 0.8 * b.limit ? "warning" : "ok");

/** Where the budget of this chat stands; takes the first reading of the chat when there is none. Notes it in the budget file. */
export async function budgetState(ctx: Ctx, o: { fresh?: boolean } = {}): Promise<{ file: string; b?: Budget; s?: BudgetState }> {
  const { file, b, chat } = readBudget(ctx);
  if (!b) return { file };
  const r = await readUsage(ctx, o);
  const opencodeCostUsd = chat.costUsd && chat.costUsd > 0 ? chat.costUsd : undefined;
  const note = (s: BudgetState) => {
    b.state = { level: levelOf(b, s), chatPercent: round2(s.chatPercent), monthPercent: round2(s.monthPercent), at: new Date((ctx.now ?? Date.now)()).toISOString() };
    // only what this reading knows: the chat's first reading and where it stands; limit, off and the flags stay as the file has them
    const { state, base } = b;
    updateBudget(file, b, (cur) => {
      cur.state = state;
      if (base) cur.base = base;
    });
    return { file, b, s };
  };
  if (!r.ok) {
    // the endpoint cannot be read now: opencode's cost of the session, against the allowance of the chat's first reading (credits only)
    if (opencodeCostUsd && b.base && /credit/i.test(b.base.quota)) {
      const chatUsed = opencodeCostUsd / USD_PER_CREDIT;
      return note({ limit: b.limit, off: !!b.off, chatUsed, chatPercent: (chatUsed / b.base.total) * 100, why: r.why, measuredBy: "opencode", opencodeCostUsd, since: b.base.at, method: "opencode's cost of this session and its subagents as credits ($0.01 each), an estimate with the list price of the model; the usage endpoint could not be read" });
    }
    return note({ limit: b.limit, off: !!b.off, why: r.why, opencodeCostUsd, method: "not measured" });
  }
  const u = r.usage;
  if (!b.base || b.base.quota !== u.quota || u.used < b.base.used) {
    // the first reading of this chat (or a new month): from here the chat counts
    b.base = { used: u.used, total: u.total, quota: u.quota, at: u.at };
  }
  const chatUsed = Math.max(0, u.used - b.base.used);
  return note({
    limit: b.limit,
    off: !!b.off,
    chatUsed,
    chatPercent: (chatUsed / u.total) * 100,
    monthPercent: (u.used / u.total) * 100,
    usage: u,
    since: b.base.at,
    measuredBy: "endpoint",
    opencodeCostUsd,
    method: "difference in 'used' of the Copilot usage endpoint since this chat's first reading (subagents count; other Copilot use of the account in that time counts too, so it is an upper bound)",
  });
}

function lang(ctx: Ctx): boolean {
  try {
    return where(ctx).lang === "nl";
  } catch {
    return false;
  }
}

const unitOf = (quota: string, nl: boolean) => (/credit/i.test(quota) ? "credits" : /premium/i.test(quota) ? "premium requests" : nl ? "chatberichten" : "chat messages");

/** `aihub budget`: where this chat stands, how it is measured and how exact that is. */
export function budgetLine(s: BudgetState | undefined, nl: boolean): string {
  if (!s) return nl ? "geen budget voor deze chat (aihub budget set 5%, of chatBudgetPercentOfMonthlyCopilot in de aihub-settings)" : "no budget for this chat (aihub budget set 5%, or chatBudgetPercentOfMonthlyCopilot in the aihub settings)";
  const limit = s.off ? (nl ? "grens uit" : "limit off") : `${nl ? "grens" : "limit"} ${fmt(s.limit, nl)}%`;
  const oc = s.opencodeCostUsd ? (nl ? ` · opencode: $${fmt(s.opencodeCostUsd, nl, 2)} voor deze sessie incl. subagents (schatting, ≈ ${fmt(s.opencodeCostUsd / USD_PER_CREDIT, nl, 0)} credits)` : ` · opencode: $${fmt(s.opencodeCostUsd, nl, 2)} for this session incl. subagents (estimate, ≈ ${fmt(s.opencodeCostUsd / USD_PER_CREDIT, nl, 0)} credits)`) : "";
  if (s.chatPercent === undefined) return `${nl ? "deze chat: niet gemeten" : "this chat: not measured"} (${s.why}), ${limit}${oc}`;
  if (s.measuredBy === "opencode")
    return nl
      ? `deze chat: ±${fmt(s.chatPercent, nl)}% van je maandtegoed (schatting uit de opencode-kosten, ≈ ${fmt(s.chatUsed!, nl, 0)} credits), ${limit} · methode: opencode-kosten van deze sessie en haar subagents tegen de lijstprijs; het usage-endpoint gaf geen antwoord (${s.why})`
      : `this chat: ±${fmt(s.chatPercent, nl)}% of your monthly allowance (estimate from opencode's cost, ≈ ${fmt(s.chatUsed!, nl, 0)} credits), ${limit} · method: ${s.method} (${s.why})`;
  const u = s.usage!;
  const reset = u.resetAt ? `, reset ${u.resetAt.slice(0, 10)}` : "";
  const via = u.tokenSource ? (nl ? ` (host via ${u.hostSource}, aanmelding: ${u.tokenSource})` : ` (host via ${u.hostSource}, sign-in: ${u.tokenSource})`) : "";
  return nl
    ? `deze chat: ${fmt(s.chatPercent, nl)}% van je maandtegoed (${fmt(s.chatUsed!, nl)} van ${fmt(u.total, nl, 0)} ${unitOf(u.quota, nl)}), ${limit} · maand: ${fmt(s.monthPercent!, nl)}% gebruikt${reset} · methode: verschil in 'used' van het Copilot-usage-endpoint sinds het begin van deze chat${via}; subagents tellen mee, ander Copilot-gebruik in die tijd (andere chat, de editor) ook, dus een bovengrens${oc}`
    : `this chat: ${fmt(s.chatPercent, nl)}% of your monthly allowance (${fmt(s.chatUsed!, nl)} of ${fmt(u.total, nl, 0)} ${unitOf(u.quota, nl)}), ${limit} · month: ${fmt(s.monthPercent!, nl)}% used${reset} · method: ${s.method}${via}${oc}`;
}

export async function setBudget(ctx: Ctx, percent: number): Promise<string> {
  const { file, chat } = readBudget(ctx);
  const b: Budget = { sessionID: chat.sessionID, limit: percent, step: percent };
  updateBudget(file, b, (cur) => {
    for (const k of Object.keys(cur)) delete (cur as unknown as Record<string, unknown>)[k];
    Object.assign(cur, b);
  });
  const r = await budgetState(ctx, { fresh: true }); // the first reading of this chat now
  return budgetLine(r.s, lang(ctx));
}

export async function changeBudget(ctx: Ctx, how: "raise" | "off"): Promise<string> {
  const { file, b } = readBudget(ctx);
  if (!b) throw new AihubError("no budget for this chat: aihub budget set 5%");
  updateBudget(file, b, (cur) => {
    if (how === "off") cur.off = true;
    else {
      cur.limit += cur.step;
      cur.off = false;
    }
    delete cur.reached;
  });
  clearRunWait(ctx);
  const r = await budgetState(ctx);
  return budgetLine(r.s, lang(ctx));
}

/** The run state of a story that runs here: the bar shows the budget; at the limit the run waits for the user. */
function runFile(ctx: Ctx): string | undefined {
  try {
    const story = where(ctx).story;
    if (!story) return undefined;
    const f = stateFile(ctx, story, "run");
    return existsSync(f) ? f : undefined;
  } catch {
    return undefined;
  }
}

function markRun(ctx: Ctx, budget: Record<string, unknown>, wait: boolean): void {
  const f = runFile(ctx);
  if (!f) return;
  try {
    const run = readState<RunState & Record<string, unknown>>(f, {} as RunState & Record<string, unknown>);
    run.budget = budget;
    if (wait && !run.planFile) Object.assign(run, { waiting: true, waitingFor: "input", waitingBy: "budget" });
    run.updatedAt = new Date((ctx.now ?? Date.now)()).toISOString();
    writeState(f, run);
  } catch {
    /* the run state is a convenience */
  }
}

function clearRunWait(ctx: Ctx): void {
  const f = runFile(ctx);
  if (!f) return;
  try {
    const run = readState<RunState & Record<string, unknown>>(f, {} as RunState & Record<string, unknown>);
    if (run.waitingBy !== "budget") return;
    delete run.waiting;
    delete run.waitingFor;
    delete run.waitingBy;
    writeState(f, run);
  } catch {
    /* the run state is a convenience */
  }
}

/** After a finished step: the warning at 80% and the stop at 100% of the chat's limit, each once per limit. */
export async function budgetHint(ctx: Ctx): Promise<string[]> {
  const first = readBudget(ctx);
  if (!first.b || first.b.off) return [];
  const { file, b, s } = await budgetState(ctx);
  if (!b || !s || s.chatPercent === undefined) return [];
  const nl = lang(ctx);
  const at = new Date((ctx.now ?? Date.now)()).toISOString();
  const est = s.measuredBy === "opencode" ? (nl ? " (schatting)" : " (estimate)") : "";
  const info = { limit: b.limit, chatPercent: Math.round(s.chatPercent * 100) / 100, monthPercent: Math.round((s.monthPercent ?? 0) * 100) / 100, measuredBy: s.measuredBy, at };
  if (s.chatPercent >= b.limit) {
    if (b.reached === b.limit) return [];
    // said once per limit, also when two steps of the chat (a subagent's) finish at the same time
    const first = updateBudget(file, b, (cur) => {
      if (cur.reached === b.limit || cur.off || cur.limit !== b.limit) return false;
      cur.reached = b.limit;
      cur.warned = b.limit;
      return true;
    });
    if (!first) return [];
    const h = writeHandoff(ctx);
    // a goal the user set is a run the user asked to go on with: the budget is said, never a stop (the user stops it himself)
    const { autopilotOn } = await import("./goal.js");
    if (h.goal || autopilotOn(ctx)) {
      markRun(ctx, { ...info, state: "reached", line: h.line, handoff: h.file }, false);
      return [
        nl
          ? `Budget bereikt: deze chat heeft ${fmt(s.chatPercent, nl)}%${est} van je maandelijkse Copilot-tegoed gebruikt (grens ${fmt(b.limit, nl)}%). Het doel loopt door. Stoppen of een nieuw gesprek is jouw keuze: ${h.line}`
          : `Budget reached: this chat used ${fmt(s.chatPercent, nl)}%${est} of your monthly Copilot allowance (limit ${fmt(b.limit, nl)}%). The goal goes on. Stopping or a new chat is your choice: ${h.line}`,
        "(agent: the goal is active: give the line above in your next report and go on with the goal; no question, no stop, no new chat)",
      ];
    }
    markRun(ctx, { ...info, state: "reached", line: h.line, handoff: h.file }, true);
    return [
      nl
        ? `Budget bereikt: deze chat heeft ${fmt(s.chatPercent, nl)}%${est} van je maandelijkse Copilot-tegoed gebruikt (grens ${fmt(b.limit, nl)}%). Overdracht: ${h.file}. Nieuw gesprek: ${h.line} Mag ik hier doorgaan? "ga door" verhoogt de grens naar ${fmt(b.limit + b.step, nl)}%, "ga door zonder grens" zet hem uit voor deze chat.`
        : `Budget reached: this chat used ${fmt(s.chatPercent, nl)}%${est} of your monthly Copilot allowance (limit ${fmt(b.limit, nl)}%). Handoff: ${h.file}. New chat: ${h.line} May I go on here? "go on" raises the limit to ${fmt(b.limit + b.step, nl)}%, "go on without a limit" switches it off for this chat.`,
      "(agent: finish the step you are in, then ask the user the question above, word for word, and wait; the answer \"ga door\"/\"go on\": aihub budget raise; \"zonder grens\"/\"without a limit\": aihub budget off)",
    ];
  }
  if (s.chatPercent >= 0.8 * b.limit && b.warned !== b.limit) {
    const first = updateBudget(file, b, (cur) => {
      if (cur.warned === b.limit || cur.off || cur.limit !== b.limit) return false;
      cur.warned = b.limit;
      return true;
    });
    if (!first) return [];
    markRun(ctx, { ...info, state: "warning" }, false);
    return [
      nl
        ? `Budget: deze chat heeft ${fmt(s.chatPercent, nl)}%${est} van je maandelijkse Copilot-tegoed gebruikt, de grens is ${fmt(b.limit, nl)}%.`
        : `Budget: this chat used ${fmt(s.chatPercent, nl)}%${est} of your monthly Copilot allowance, the limit is ${fmt(b.limit, nl)}%.`,
      "(agent: tell the user the line above once at the end of your answer and go on)",
    ];
  }
  return [];
}

/** Takes the chat's first reading early (any aihub command of a chat with a budget), so the chat counts from its start. */
export async function budgetBaseline(ctx: Ctx): Promise<void> {
  const { b } = readBudget(ctx);
  if (b && !b.base && !b.off) await budgetState(ctx);
}

export const BUDGET_SETTINGS = { settingsFile };
