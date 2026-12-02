import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitFolders } from "./aihubDir.js";
import { configHome } from "./configHome.js";
import { isPartialClone } from "./partialClone.js";

/**
 * Git signs in to Azure DevOps with the token aihub already has, instead of starting the credential helper.
 *
 * Every git call over the network (fetch, push, pull, ls-remote) first gets "401" and then asks the credential helper: Git
 * Credential Manager starts about 30 processes for that (measured: 31 per fetch), which is seconds on the work laptop. With this
 * setting on, aihub hands git the Authorization header of its own sign-in (AIHUB_ADO_PAT, or the az token it keeps in its
 * cache file), scoped to the Azure DevOps host of `origin`, so git gets no 401 and never starts the helper.
 *
 * - Off by default. On: `"gitSignInWithAihubToken": true` in `<config home>/settings.json`, or AIHUB_GIT_SIGN_IN_WITH_AIHUB_TOKEN=1
 *   (0 switches it off again for one call).
 * - The token travels in the environment of that one git process (GIT_CONFIG_COUNT/KEY/VALUE): never on its command line, in
 *   `.git/config`, in a log or in the performance log.
 * - No token at hand (no PAT, no valid cached az token), or `origin` is not Azure DevOps: nothing is added and git signs in as
 *   before. A token Azure DevOps refuses gets a 401, and git then falls back to the credential helper as before.
 */
export const SETTING = "gitSignInWithAihubToken";
const NETWORK = new Set(["fetch", "push", "pull", "ls-remote"]);

let settingOn: boolean | undefined;
/** Tests: forget the setting read from settings.json. */
export function resetGitSignIn(): void {
  settingOn = undefined;
}

export function gitSignInOn(env: NodeJS.ProcessEnv): boolean {
  const v = env.AIHUB_GIT_SIGN_IN_WITH_AIHUB_TOKEN;
  if (v !== undefined && v !== "") return v === "1" || v.toLowerCase() === "true";
  if (settingOn === undefined) {
    try {
      settingOn = (JSON.parse(readFileSync(join(configHome(env), "settings.json"), "utf8")) as Record<string, unknown>)[SETTING] === true;
    } catch {
      settingOn = false;
    }
  }
  return settingOn;
}

/** The subcommand of a git argument list (after `-c k=v` and `-C dir`). */
function subOf(args: string[]): string {
  let i = 0;
  while (i < args.length && args[i].startsWith("-")) i += args[i] === "-c" || args[i] === "-C" ? 2 : 1;
  return args[i] ?? "";
}

/** `https://dev.azure.com/` or `https://<org>.visualstudio.com/` of origin, read from the config file (no git process), or undefined. */
export function azureDevOpsHost(cwd: string): string | undefined {
  const where = gitFolders(cwd);
  if (!where) return undefined;
  let text: string;
  try {
    text = readFileSync(join(where.commonDir, "config"), "utf8");
  } catch {
    return undefined;
  }
  const section = /^\s*\[remote "origin"\]\s*$([\s\S]*?)(?=^\s*\[|(?![\s\S]))/m.exec(text)?.[1] ?? "";
  const url = /^\s*url\s*=\s*(\S+)\s*$/m.exec(section)?.[1];
  if (!url) return undefined;
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" || !/(^|\.)dev\.azure\.com$|\.visualstudio\.com$/i.test(u.hostname)) return undefined;
    return `https://${u.hostname}/`;
  } catch {
    return undefined; // an ssh remote: no header needed
  }
}

/** The Authorization value aihub has without starting anything: the PAT, else a cached az token that is valid for 2 more minutes. */
export function tokenHeader(env: NodeJS.ProcessEnv, now: number): string | undefined {
  const pat = env.AIHUB_ADO_PAT || env.AZURE_DEVOPS_EXT_PAT;
  if (pat) return `Basic ${Buffer.from(`:${pat}`).toString("base64")}`;
  const file = join(tmpdir(), "aihub-az-token.json"); // the cache file of makeAuth (auth.ts)
  try {
    if (!existsSync(file)) return undefined;
    const c = JSON.parse(readFileSync(file, "utf8")) as { token?: string; expiresAt?: number };
    if (c.token && (c.expiresAt ?? 0) - 120_000 > now) return `Bearer ${c.token}`;
  } catch {
    /* a broken cache: the helper signs in */
  }
  return undefined;
}

/**
 * The extra environment for one git process: the Authorization header for origin's Azure DevOps host, as git configuration
 * in the environment. Undefined when the setting is off, the call is not a network call, or there is no token or no Azure
 * DevOps origin.
 *
 * In a partial clone (partialClone.ts) every git command may fetch a missing old file version (blame, checkout, worktree add):
 * those fetches get the same sign-in as the clone itself had, without the setting, so they never start the credential
 * manager per fetch or fail where only aihub can sign in. AIHUB_GIT_SIGN_IN_WITH_AIHUB_TOKEN=0 switches that off too.
 */
export function gitSignInEnv(cwd: string | undefined, args: string[], env: NodeJS.ProcessEnv, now = Date.now()): Record<string, string> | undefined {
  const dir = cwd ?? process.cwd();
  const network = NETWORK.has(subOf(args)) && gitSignInOn(env);
  if (!network && (env.AIHUB_GIT_SIGN_IN_WITH_AIHUB_TOKEN === "0" || !isPartialClone(dir))) return undefined;
  const host = azureDevOpsHost(dir);
  if (!host) return undefined;
  const header = tokenHeader(env, now);
  if (!header) return undefined;
  const n = Number(env.GIT_CONFIG_COUNT) || 0;
  return { GIT_CONFIG_COUNT: String(n + 1), [`GIT_CONFIG_KEY_${n}`]: `http.${host}.extraHeader`, [`GIT_CONFIG_VALUE_${n}`]: `Authorization: ${header}` };
}
