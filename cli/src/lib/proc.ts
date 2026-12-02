import * as cp from "node:child_process";
import { perfOn, recordChild } from "./perf.js";
import { scrubGitOptions } from "./gitEnv.js";
import { gitMemoBeforeSpawn, gitMemoGet, gitMemoPut } from "./gitMemo.js";
import { gitSignInEnv } from "./gitSignIn.js";
import { dropAdoCacheAfterPush } from "./adoCache.js";

/**
 * The only way aihub starts a child process. Every call gets `windowsHide: true`, so no console window ever appears or
 * takes focus on Windows (watchers, git polls, toast PowerShell, az, node). A caller can still pass
 * `windowsHide: false` when a window is the point (the terminal `aihub open` starts for the developer).
 */
export function withHidden(args: unknown[]): unknown[] {
  const last = args[args.length - 1];
  if (last && typeof last === "object" && !Array.isArray(last)) {
    const o = last as Record<string, unknown>;
    return [...args.slice(0, -1), o.windowsHide === undefined ? { ...o, windowsHide: true } : o];
  }
  return [...args, { windowsHide: true }];
}

/** The arguments every child process of aihub starts with: hidden, and without the repository variables (dbt deps, a test command or a hook may run git). */
const prepared = (args: unknown[]): unknown[] => nonInteractive(withHidden(withGitSignIn(withGitEnvironment(oneShellLine(args)))));

/** A network git call (fetch, push, ...) to Azure DevOps with the setting on: aihub's own token in its environment (gitSignIn.ts). */
function withGitSignIn(args: unknown[]): unknown[] {
  const [cmd, list] = args;
  if (cmd !== "git" || !Array.isArray(list)) return args;
  const at = args.length > 2 ? args.length - 1 : args.length; // after withGitEnvironment the options are always last
  const o = (args[at] && typeof args[at] === "object" && !Array.isArray(args[at]) ? args[at] : {}) as { cwd?: string; env?: NodeJS.ProcessEnv };
  const words = list.map(String);
  if (words.find((w, i) => !w.startsWith("-") && !(i > 0 && (words[i - 1] === "-c" || words[i - 1] === "-C"))) === "push") dropAdoCacheAfterPush(); // adoCache.ts
  const extra = gitSignInEnv(o.cwd, words, o.env ?? process.env);
  if (!extra) return args;
  return [...args.slice(0, at), { ...o, env: { ...(o.env ?? process.env), ...extra } }];
}

/**
 * `shell: true` with an argument list: Node 24 prints DEP0190 ("Passing args to a child process with shell option true") into
 * every output (it showed in each `aihub fabric` answer). The command and its quoted arguments become one line instead.
 */
export function oneShellLine(args: unknown[]): unknown[] {
  const [cmd, list, opts] = args;
  if (typeof cmd !== "string" || !Array.isArray(list) || !list.length || !opts || typeof opts !== "object" || !(opts as { shell?: unknown }).shell) return args;
  const quote = (a: string) => (/^[\w@%+=:,./\\-]+$/.test(a) ? a : `"${a.replace(/"/g, '\\"')}"`);
  return [[cmd, ...list.map((a) => quote(String(a)))].join(" "), [], opts, ...args.slice(3)];
}

/**
 * A hidden child never waits for a prompt nobody sees: no git or credential-manager prompt and no "install the az extension?"
 * question. In an agent run stdin is a pipe that stays open, so such a prompt hung until the tool's time-out (300 s). A caller's
 * own value wins; a visible process (`windowsHide: false`, the terminal `aihub open` starts) keeps the normal prompts.
 */
export const NON_INTERACTIVE = { GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", AZURE_EXTENSION_USE_DYNAMIC_INSTALL: "yes_without_prompt" } as const;
function nonInteractive(args: unknown[]): unknown[] {
  const o = args[args.length - 1] as { windowsHide?: boolean; env?: NodeJS.ProcessEnv };
  if (!o || o.windowsHide === false) return args;
  const env = { ...(o.env ?? process.env) };
  for (const [k, v] of Object.entries(NON_INTERACTIVE)) if (env[k] === undefined) env[k] = v;
  return [...args.slice(0, -1), { ...o, env }];
}

/** No child process inherits GIT_DIR and the other repository variables (see gitEnv.ts). */
function withGitEnvironment(args: unknown[]): unknown[] {
  const at = args.length > 1 && args[args.length - 1] && typeof args[args.length - 1] === "object" && !Array.isArray(args[args.length - 1]) ? args.length - 1 : -1;
  return at >= 0 ? [...args.slice(0, at), scrubGitOptions(args[at])] : [...args, scrubGitOptions(undefined)];
}

const rawSync = cp.spawnSync as unknown as (...x: unknown[]) => unknown;
const rawSpawn = cp.spawn as unknown as (...x: unknown[]) => unknown;
type SpawnSyncFn = typeof cp.spawnSync;
type SpawnFn = typeof cp.spawn;

/** Tests count the processes a command starts (the process budget per command); off otherwise. */
let observer: ((command: string, args: string[]) => void) | undefined;
export function observeSpawns(fn: ((command: string, args: string[]) => void) | undefined): void {
  observer = fn;
}
const optsOf = (a: unknown[]): unknown => (Array.isArray(a[1]) ? a[2] : a[1]);

export const spawnSync: SpawnSyncFn = ((...a: unknown[]) => {
  const remembered = gitMemoGet(a[0], a[1], optsOf(a));
  if (remembered) return remembered;
  gitMemoBeforeSpawn(a[0], a[1]);
  observer?.(String(a[0]), Array.isArray(a[1]) ? a[1].map(String) : []);
  const t0 = perfOn() ? performance.now() : 0;
  const r = rawSync(...prepared(a)) as { status?: number | null };
  if (perfOn()) recordChild(a[0], a[1], performance.now() - t0, r?.status);
  gitMemoPut(a[0], a[1], optsOf(a), r);
  return r;
}) as SpawnSyncFn;
export const spawn: SpawnFn = ((...a: unknown[]) => {
  gitMemoBeforeSpawn(a[0], a[1]);
  observer?.(String(a[0]), Array.isArray(a[1]) ? a[1].map(String) : []);
  const child = rawSpawn(...prepared(a)) as cp.ChildProcess;
  if (perfOn()) {
    const t0 = performance.now();
    child.once("close", (code) => recordChild(a[0], a[1], performance.now() - t0, code));
  }
  return child;
}) as SpawnFn;
