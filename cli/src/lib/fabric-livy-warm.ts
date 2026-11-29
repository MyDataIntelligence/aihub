import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { configHome } from "./configHome.js";

/**
 * Warm Livy sessions: starting a Spark session costs most of a Livy query (live: ~30 of 38 s). After a statement aihub keeps the
 * session of a lakehouse open for `fabric.livyKeepWarmSeconds` (default 120; 0 closes at once), so the next aihub call on the same
 * lakehouse reuses it. A detached reaper (`aihub fabric livy reap`) closes it once it has been idle that long, and in any case after an
 * hour: no orphan sessions on the capacity.
 */

export const DEFAULT_KEEP_WARM_SECONDS = 120;
export const MAX_WARM_LIFETIME_MS = 60 * 60_000;

export function keepWarmMs(team: unknown, env: NodeJS.ProcessEnv): number {
  const fromEnv = env.AIHUB_LIVY_KEEP_WARM_SECONDS;
  const raw = fromEnv !== undefined && fromEnv !== "" ? Number(fromEnv) : (team as { fabric?: { livyKeepWarmSeconds?: unknown } } | undefined)?.fabric?.livyKeepWarmSeconds;
  const n = raw === undefined ? DEFAULT_KEEP_WARM_SECONDS : Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.min(n, 3600) * 1000 : DEFAULT_KEEP_WARM_SECONDS * 1000;
}

export interface WarmEntry {
  sessionId: string;
  /** when a statement last finished in it (epoch ms) */
  lastUsed: number;
  /** when aihub started it (epoch ms): closed after MAX_WARM_LIFETIME_MS whatever happens */
  started: number;
  reaperPid?: number;
}

const file = (env: NodeJS.ProcessEnv) => join(configHome(env), "fabric-livy-warm.json");
export const warmKey = (workspaceId: string, lakehouseId: string) => `${workspaceId}/${lakehouseId}`.toLowerCase();

function readAll(env: NodeJS.ProcessEnv): Record<string, WarmEntry> {
  try {
    return existsSync(file(env)) ? (JSON.parse(readFileSync(file(env), "utf8")) as Record<string, WarmEntry>) : {};
  } catch {
    return {};
  }
}
function writeAll(env: NodeJS.ProcessEnv, all: Record<string, WarmEntry>): void {
  try {
    mkdirSync(configHome(env), { recursive: true });
    writeFileSync(file(env), JSON.stringify(all));
  } catch {
    /* without the record the session is not reused and the reaper closes it */
  }
}

export const getWarm = (env: NodeJS.ProcessEnv, key: string): WarmEntry | undefined => readAll(env)[key];

export function setWarm(env: NodeJS.ProcessEnv, key: string, entry: WarmEntry | undefined): void {
  const all = readAll(env);
  if (entry) all[key] = entry;
  else delete all[key];
  writeAll(env, all);
}

/** A warm session that may be reused now: idle for less than the keep-warm time and younger than the maximum lifetime. */
export function reusable(e: WarmEntry | undefined, keepMs: number, now: number): boolean {
  return !!e && keepMs > 0 && now - e.lastUsed < keepMs && now - e.started < MAX_WARM_LIFETIME_MS;
}

/** What the reaper does next: close the session now, or look again after `waitMs`. */
export function reaperStep(e: WarmEntry | undefined, sessionId: string, keepMs: number, now: number): { close: boolean; done: boolean; waitMs: number } {
  if (!e || e.sessionId !== sessionId) return { close: false, done: true, waitMs: 0 };
  if (now - e.lastUsed >= keepMs || now - e.started >= MAX_WARM_LIFETIME_MS) return { close: true, done: true, waitMs: 0 };
  return { close: false, done: false, waitMs: Math.max(1000, keepMs - (now - e.lastUsed) + 500) };
}

export const processAlive = (pid: number | undefined): boolean => {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * Closes this PC's warm Livy sessions in a workspace and forgets them: before `fabric run` starts notebooks there. On a small capacity
 * (a trial runs one Spark session at a time) a warm session kept for the next query holds the only slot, and every notebook start
 * answers 430 until the reaper closes it (live: a 4-item run took 5 min instead of 2). Returns the lakehouse ids it closed.
 */
export async function releaseWarmSessions(env: NodeJS.ProcessEnv, workspaceId: string, close: (lakehouseId: string, sessionId: string) => Promise<unknown>): Promise<string[]> {
  const all = readAll(env);
  const closed: string[] = [];
  for (const [key, e] of Object.entries(all)) {
    const [ws, lh] = key.split("/");
    if (ws !== workspaceId.toLowerCase() || !lh) continue;
    await close(lh, e.sessionId).catch(() => undefined);
    setWarm(env, key, undefined);
    closed.push(lh);
  }
  return closed;
}
