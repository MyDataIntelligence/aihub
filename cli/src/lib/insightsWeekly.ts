import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { configHome } from "./configHome.js";
import type { Ctx } from "./context.js";
import { spawn } from "./proc.js";

/**
 * The weekly report of `aihub insights`, only when the user turned it on. There is no timer and no process of its own:
 * `aihub bar` (the VS Code bar) and `aihub status` (the agent) look at one small file when they run anyway; when a week
 * has passed, one detached `aihub insights --weekly` makes the report and leaves one line for the bar. Off (no file):
 * the callers do one file check and nothing else.
 */

/** The user's own folder for the reports; never inside a repository. */
export const insightsDir = (env: NodeJS.ProcessEnv): string => join(configHome(env), "insights");
export const weeklyFile = (env: NodeJS.ProcessEnv): string => join(insightsDir(env), "weekly.json");
/** The id of the one bar line (an event like those of `aihub watch`). */
export const WEEKLY_EVENT = "insights-weekly";

export interface Weekly {
  on: boolean;
  /** when the last weekly report was written */
  lastRun?: number;
  /** when the making of a report was last started (a failed run is tried again after RETRY_MS, not at once) */
  startedAt?: number;
  /** a report the user has not opened yet */
  ready?: { report: string; at: number; line: string };
}

export const WEEK_MS = 7 * 24 * 60 * 60_000;
export const RETRY_MS = 6 * 60 * 60_000;

export function readWeekly(env: NodeJS.ProcessEnv): Weekly {
  try {
    return JSON.parse(readFileSync(weeklyFile(env), "utf8")) as Weekly;
  } catch {
    return { on: false };
  }
}

export function writeWeekly(env: NodeJS.ProcessEnv, w: Weekly): void {
  mkdirSync(insightsDir(env), { recursive: true });
  writeFileSync(weeklyFile(env), JSON.stringify(w), "utf8");
}

/** True when the weekly report is on: one file check, so a caller only loads this module when it is. */
export const weeklyOn = (env: NodeJS.ProcessEnv): boolean => existsSync(weeklyFile(env));

/**
 * Called by `aihub bar` and `aihub status` when the weekly report is on: starts the making of this week's report when it
 * is due (at most once per RETRY_MS) and gives the line of a report that is ready and not opened yet.
 */
export function weeklyTick(ctx: Pick<Ctx, "env" | "now" | "spawnReaper">): string | undefined {
  const w = readWeekly(ctx.env);
  if (!w.on) return undefined;
  const now = (ctx.now ?? Date.now)();
  if (now - (w.lastRun ?? 0) >= WEEK_MS && now - (w.startedAt ?? 0) >= RETRY_MS) {
    writeWeekly(ctx.env, { ...w, startedAt: now });
    const args = ["insights", "--days", "7", "--weekly"];
    if (ctx.spawnReaper) ctx.spawnReaper(args);
    else if (!process.env.VITEST && process.argv[1]) {
      try {
        spawn(process.execPath, [process.argv[1], ...args], { cwd: insightsDir(ctx.env), detached: true, stdio: "ignore", windowsHide: true, env: ctx.env }).unref();
      } catch {
        /* the report is a convenience: the next call tries again after RETRY_MS */
      }
    }
  }
  return w.ready?.line;
}
