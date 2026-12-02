import { readFileSync } from "node:fs";
import { join } from "node:path";
import { configHome } from "./configHome.js";
import type { Ctx } from "./context.js";
import { callerSession } from "./todo.js";

/**
 * "Zonder aihub" for the rest of a chat. The user says it in the chat ("zonder aihub", "negeer aihub", "gewoon even snel",
 * "geen proces"); the opencode plugin notes it per chat in `<config home>/sessions/mode-<session>.json` (and removes the note
 * on "met aihub"). While it is off the agent works with its own tools and git/az, the plugins send nothing into the chat, and
 * the CLI adds no hints. One small file read, no process. The refusals (PRD, own force push, protected branch, neverTouch
 * workspaces) are not part of this: they always hold.
 */
export interface ChatMode {
  aihub: "off";
  /** the user's sentence that switched it off */
  words: string;
  at?: string;
}

const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80);
export const modeFile = (env: NodeJS.ProcessEnv, sessionID: string) => join(configHome(env), "sessions", `mode-${safe(sessionID)}.json`);

export function chatMode(env: NodeJS.ProcessEnv, sessionID: string | undefined): ChatMode | undefined {
  if (!sessionID) return undefined;
  try {
    const m = JSON.parse(readFileSync(modeFile(env, sessionID), "utf8")) as Partial<ChatMode>;
    return m.aihub === "off" ? { aihub: "off", words: String(m.words ?? ""), ...(m.at ? { at: m.at } : {}) } : undefined;
  } catch {
    return undefined;
  }
}

/** The mode of the chat that runs this command (undefined: aihub is on, or the run has no chat). */
export const callerMode = (ctx: Ctx): ChatMode | undefined => chatMode(ctx.env, callerSession(ctx));

/** Commands that are tools or reads about aihub itself: no reminder that aihub is off. */
const QUIET = new Set(["session", "doctor", "skills", "update", "budget", "chats", "bar", "token", "speed", "insights", "prefs", "help", "version"]);

/** One line under an aihub command the agent runs while the user switched aihub off for this chat. */
export function offNote(ctx: Ctx, name: string, args: string[]): string | undefined {
  if (QUIET.has(name) || args.includes("--json") || args.includes("--help")) return undefined;
  const m = callerMode(ctx);
  return m ? `note: the user switched aihub off for this chat ("${m.words.slice(0, 80)}"): run an aihub command only when the user asked for this one; otherwise use your own tools and git/az.` : undefined;
}
