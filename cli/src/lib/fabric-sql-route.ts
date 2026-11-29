import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { configHome } from "./configHome.js";

/**
 * How `aihub fabric sql` (and everything that reads data through it: data diff) reaches the data of a lakehouse.
 *
 * Some PCs cannot reach the SQL endpoint at all (TDS, port 1433, closed by the company network); Livy (Spark SQL over HTTPS in the
 * lakehouse) always works there. `fabric.sqlRoute` in team.yaml, or `AIHUB_FABRIC_SQL_ROUTE` on one PC, says which route is used:
 *   endpoint  the SQL endpoint only (a warehouse always needs it)
 *   livy      Livy only: the SQL endpoint is never tried
 *   auto      (default) the SQL endpoint first; when it cannot be reached from this PC the same read-only query runs through Livy, and
 *             that is remembered on this PC for 12 hours, so the next query does not wait for the endpoint again
 */
export type SqlRoute = "auto" | "livy" | "endpoint";
export const SQL_ROUTES: SqlRoute[] = ["auto", "livy", "endpoint"];
export const UNREACHABLE_MEMORY_MS = 12 * 60 * 60_000;

export interface RouteSetting {
  route: SqlRoute;
  /** Where it was set: the environment variable, team.yaml, or the default. */
  source: "AIHUB_FABRIC_SQL_ROUTE" | "team.yaml" | "default";
}

export function sqlRouteSetting(team: unknown, env: NodeJS.ProcessEnv): RouteSetting {
  const fromEnv = (env.AIHUB_FABRIC_SQL_ROUTE ?? "").trim().toLowerCase();
  if ((SQL_ROUTES as string[]).includes(fromEnv)) return { route: fromEnv as SqlRoute, source: "AIHUB_FABRIC_SQL_ROUTE" };
  const fromTeam = String((team as { fabric?: { sqlRoute?: unknown } } | undefined)?.fabric?.sqlRoute ?? "").trim().toLowerCase();
  if ((SQL_ROUTES as string[]).includes(fromTeam)) return { route: fromTeam as SqlRoute, source: "team.yaml" };
  return { route: "auto", source: "default" };
}

/**
 * The SQL endpoint could not be reached from this PC (the network, not the query or the sign-in): a connect timeout, a refused or
 * reset connection, an unknown host, a socket that closed before the login. A wrong query, a missing table or a refused login are not.
 */
export function isEndpointUnreachable(message: string): boolean {
  if (/login failed|permission|denied|not authori[sz]ed|invalid object|invalid column|syntax|Refused: fabric sql/i.test(message)) return false;
  return /ETIMEDOUT|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|failed to connect|connect(ion)? ?time(d)? ?out|timed out|connection lost|socket hang up|socket (was )?closed|closed the connection|network-related|server was not found|actively refused|could not be reached|unreachable/i.test(message);
}

interface Memory {
  unreachableAt?: string;
  reason?: string;
}
const memoryFile = (env: NodeJS.ProcessEnv) => join(configHome(env), "fabric-sql-route.json");

function readMemory(env: NodeJS.ProcessEnv): Memory {
  try {
    const f = memoryFile(env);
    return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as Memory) : {};
  } catch {
    return {};
  }
}

/** Until when this PC goes straight to Livy (the SQL endpoint was unreachable from here); undefined when not remembered. */
export function endpointUnreachableUntil(env: NodeJS.ProcessEnv, now: number): number | undefined {
  const at = Date.parse(readMemory(env).unreachableAt ?? "");
  return Number.isFinite(at) && now - at < UNREACHABLE_MEMORY_MS ? at + UNREACHABLE_MEMORY_MS : undefined;
}

export function rememberEndpointUnreachable(env: NodeJS.ProcessEnv, now: number, reason: string): void {
  try {
    mkdirSync(configHome(env), { recursive: true });
    writeFileSync(memoryFile(env), JSON.stringify({ unreachableAt: new Date(now).toISOString(), reason: reason.slice(0, 200) }));
  } catch {
    /* the memory is a convenience: without it the next query tries the endpoint again */
  }
}

export function forgetEndpointUnreachable(env: NodeJS.ProcessEnv): void {
  try {
    if (existsSync(memoryFile(env))) writeFileSync(memoryFile(env), "{}");
  } catch {
    /* nothing to forget */
  }
}

/** What happens for the next query: straight to Livy, the SQL endpoint only, or the endpoint with Livy as the fallback. */
export function plannedRoute(setting: RouteSetting, env: NodeJS.ProcessEnv, now: number): "livy" | "endpoint" | "endpoint-then-livy" {
  if (setting.route === "livy") return "livy";
  if (setting.route === "endpoint") return "endpoint";
  return endpointUnreachableUntil(env, now) !== undefined ? "livy" : "endpoint-then-livy";
}

/** The doctor line: which route is active and why. */
export function routeLine(setting: RouteSetting, env: NodeJS.ProcessEnv, now: number): string {
  const until = setting.route === "auto" ? endpointUnreachableUntil(env, now) : undefined;
  const base = `${setting.route} (${setting.source === "default" ? "default" : setting.source})`;
  if (setting.route === "livy") return `${base}: lakehouse queries run through Livy; the SQL endpoint is never tried`;
  if (setting.route === "endpoint") return `${base}: queries use the SQL endpoint only`;
  return until !== undefined
    ? `${base}: the SQL endpoint was unreachable from this PC, lakehouse queries use Livy until ${new Date(until).toISOString().slice(0, 16).replace("T", " ")} UTC`
    : `${base}: the SQL endpoint first, Livy when it cannot be reached from this PC`;
}

/**
 * The read-only query in Spark SQL: `SELECT TOP n ...` becomes `SELECT ... LIMIT n`, and [bracketed] names become `backticked` ones.
 * Anything else is passed as it is (simple SELECT/WITH queries read the same in both).
 */
export function toSparkSql(query: string): string {
  let q = query.trim().replace(/;\s*$/, "");
  q = q.replace(/\[([^\]\r\n]+)\]/g, "`$1`");
  const top = /^(\s*(?:with\b[\s\S]*?\)\s*)?select\s+(?:distinct\s+)?)top\s*\(?\s*(\d+)\s*\)?\s+/i.exec(q);
  if (top) {
    q = q.slice(0, top[1].length) + q.slice(top[0].length);
    if (!/\blimit\s+\d+\s*$/i.test(q)) q = `${q} LIMIT ${top[2]}`;
  }
  return q;
}

/** Statements of a query file: split at ";" outside quotes, [brackets] and comments; empty pieces dropped. */
export function splitStatements(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    const n = text[i + 1];
    if (c === "-" && n === "-") {
      const end = text.indexOf("\n", i);
      const stop = end < 0 ? text.length : end;
      cur += text.slice(i, stop);
      i = stop;
    } else if (c === "/" && n === "*") {
      const end = text.indexOf("*/", i + 2);
      const stop = end < 0 ? text.length : end + 2;
      cur += text.slice(i, stop);
      i = stop;
    } else if (c === "'" || c === '"' || c === "[" || c === "`") {
      const close = c === "[" ? "]" : c;
      let j = i + 1;
      while (j < text.length && !(text[j] === close && text[j + 1] !== close)) j += text[j] === close ? 2 : 1;
      cur += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === ";") {
      out.push(cur);
      cur = "";
      i++;
    } else {
      cur += c;
      i++;
    }
  }
  out.push(cur);
  return out.map((x) => x.trim()).filter((x) => x && !/^(--[^\n]*\s*)+$/.test(x));
}
