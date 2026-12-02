import { spawnSync } from "./proc.js";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

/** opencode's data folder (opencode 2.0 and 1.x): `$XDG_DATA_HOME/opencode`, else `~/.local/share/opencode` (also on Windows). */
export function opencodeData(env: NodeJS.ProcessEnv): string | undefined {
  if (env.XDG_DATA_HOME) return join(env.XDG_DATA_HOME, "opencode");
  const home = env.USERPROFILE || env.HOME;
  return home ? join(home, ".local", "share", "opencode") : undefined;
}

/**
 * Does opencode have a GitHub Copilot login? opencode 2.0 keeps logins in `opencode.db` (table `credential`), 1.x in `auth.json`.
 * Only the provider name is looked at, never the token.
 */
export function opencodeHasCopilotLogin(env: NodeJS.ProcessEnv): boolean {
  const data = opencodeData(env);
  if (!data) return false;
  try {
    const auth = JSON.parse(readFileSync(join(data, "auth.json"), "utf8")) as Record<string, unknown>;
    if (auth["github-copilot"] || auth["github-copilot-enterprise"]) return true;
  } catch {
    /* no 1.x login file */
  }
  const db = join(data, "opencode.db");
  if (!existsSync(db)) return false;
  const warn = process.emitWarning;
  try {
    // node:sqlite (Node 22.5+) is experimental: its warning would land in the agent's output
    process.emitWarning = (() => undefined) as typeof process.emitWarning;
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: new (p: string, o: { readOnly: boolean }) => { prepare(q: string): { all(): unknown[] }; close(): void } };
    const conn = new DatabaseSync(db, { readOnly: true });
    try {
      return conn.prepare("SELECT 1 FROM credential WHERE integration_id IN ('github-copilot', 'github-copilot-enterprise') LIMIT 1").all().length > 0;
    } finally {
      conn.close();
    }
  } catch {
    return false;
  } finally {
    process.emitWarning = warn;
  }
}

export type Client = "opencode" | "github-copilot" | "codex" | "claude";
export const CLIENTS: Client[] = ["opencode", "github-copilot", "codex", "claude"];
/** What `--client all` (and no flag) means. Claude Code is explicit: opencode also reads ~/.claude/skills, which would list every skill twice. */
export const DEFAULT_CLIENTS: Client[] = ["opencode", "github-copilot", "codex"];

/** Which bundled agent set feeds a folder: opencode 1.x (`agent/`, `permission` map), opencode 2.x (`agents/`, `permissions` list), Copilot, Codex (TOML) or Claude Code. */
export type AgentSource = "opencode" | "opencode2" | "copilot" | "codex" | "claude";

export interface ClientDirs {
  skills: string;
  /** Slash command / prompt directory and which bundled command set feeds it; absent when the client has none in this scope. */
  commands?: { dir: string; source: "opencode" | "copilot" };
  /** Folder for the optional aihub agents; `other` is the folder of the other opencode format, cleaned up when the format changes. */
  agents?: { dir: string; source: AgentSource; other?: string };
}

const home = (env: NodeJS.ProcessEnv): string => env.HOME || env.USERPROFILE || homedir();

let probed: string | undefined;
let probedRaw = "";
let probedHelp: string | undefined;

/** The opencode program on PATH (with the Windows extensions), or undefined: its change time says whether a remembered answer still holds. */
function opencodeOnPath(env: NodeJS.ProcessEnv): string | undefined {
  const exts = process.platform === "win32" ? (env.PATHEXT || ".EXE;.CMD;.BAT").split(";").filter(Boolean) : [""];
  for (const dir of (env.PATH || env.Path || "").split(delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const f = join(dir, `opencode${ext.toLowerCase()}`);
      try {
        if (statSync(f).isFile()) return f;
      } catch {
        /* not here */
      }
    }
  }
  return undefined;
}

/**
 * `opencode --version` and `--help` start a 210 MB program (about a second each on the work laptop, and `doctor` asked both).
 * Their answers are kept in `<AIHUB_HOME>/opencode-probe.json` with the program's path, size and change time; a new opencode
 * (another time or size) is asked again.
 */
interface Probe {
  bin: string;
  stamp: string;
  versionRaw?: string;
  help?: string;
}
const probeFile = (env: NodeJS.ProcessEnv) => join(env.AIHUB_HOME || join(homedir(), ".aihub"), "opencode-probe.json");
function remembered(env: NodeJS.ProcessEnv): { file: string; now: Probe; kept: Probe | undefined } | undefined {
  const bin = opencodeOnPath(env);
  if (!bin) return undefined;
  let stamp = "";
  try {
    const st = statSync(bin);
    stamp = `${st.size}:${Math.round(st.mtimeMs)}`;
  } catch {
    return undefined;
  }
  const file = probeFile(env);
  let kept: Probe | undefined;
  try {
    const k = JSON.parse(readFileSync(file, "utf8")) as Probe;
    if (k.bin === bin && k.stamp === stamp) kept = k;
  } catch {
    /* nothing kept yet */
  }
  return { file, now: { bin, stamp }, kept };
}
function keep(env: NodeJS.ProcessEnv, part: Partial<Probe>): void {
  const r = remembered(env);
  if (!r) return;
  try {
    mkdirSync(join(r.file, ".."), { recursive: true });
    writeFileSync(r.file, JSON.stringify({ ...(r.kept ?? r.now), ...part }), "utf8");
  } catch {
    /* only a speed-up */
  }
}

/** The installed opencode version: AIHUB_OPENCODE_VERSION (tests, overrides) or `opencode --version`; undefined when opencode is not installed. */
export function opencodeVersion(env: NodeJS.ProcessEnv): string | undefined {
  if (env.AIHUB_OPENCODE_VERSION !== undefined) return env.AIHUB_OPENCODE_VERSION || undefined;
  if (probed === undefined) {
    const kept = remembered(env)?.kept?.versionRaw;
    if (kept !== undefined) probedRaw = kept;
    else {
      const r = spawnSync("opencode", ["--version"], { encoding: "utf8", timeout: 8000, shell: process.platform === "win32" });
      probedRaw = r.status === 0 ? String(r.stdout ?? "").trim() : "";
      if (r.status === 0) keep(env, { versionRaw: probedRaw });
    }
    probed = /\d+\.\d+\.\d+\S*/.exec(probedRaw)?.[0] ?? "";
  }
  return probed || undefined;
}

/**
 * Whether `opencode --help` lists `--agent` for the chat (TUI) itself. opencode 1.x does; the 2.0 preview has the flag only on `run` and
 * `mini`, and its chat stops with "Unrecognized flag: --agent". Version numbers do not tell them apart (both ship 0.0.0-* builds), the help does.
 */
export const helpTakesAgentFlag = (help: string): boolean => /^\s*--agent\b/m.test(help);

/** `--agent` on the opencode chat: AIHUB_OPENCODE_AGENT_FLAG=0/1 (tests, overrides) or `opencode --help`, asked once per opencode version; true when opencode cannot be asked. */
export function opencodeTakesAgentFlag(env: NodeJS.ProcessEnv): boolean {
  if (env.AIHUB_OPENCODE_AGENT_FLAG !== undefined) return env.AIHUB_OPENCODE_AGENT_FLAG !== "0";
  if (probedHelp === undefined) {
    const kept = remembered(env)?.kept?.help;
    if (kept !== undefined) probedHelp = kept;
    else {
      const r = spawnSync("opencode", ["--help"], { encoding: "utf8", timeout: 8000, shell: process.platform === "win32" });
      probedHelp = `${r.stdout ?? ""}\n${r.stderr ?? ""}`;
      if (!probedHelp.trim()) probedHelp = "--agent";
      else keep(env, { help: probedHelp });
    }
  }
  return helpTakesAgentFlag(probedHelp);
}

/**
 * opencode 2.0: a version 2 or higher, or the 2.0 preview, which prints "opencode2 v0.0.0-beta-…" (its number says nothing, its name does).
 */
export const isOpencode2 = (versionText: string): boolean => /\bopencode2\b|OpenCode 2/i.test(versionText) || Number(/(?:^|\s)v?(\d+)\.\d+\.\d+/.exec(versionText)?.[1]) >= 2;

/** opencode 1.x reads `agent/` with a `permission` map; 2.x prefers `agents/` with a `permissions` list. Unknown (not installed) gets 1.x, which 2.x still translates. */
export function opencodeAgentSource(env: NodeJS.ProcessEnv): "opencode" | "opencode2" {
  const v = opencodeVersion(env);
  return isOpencode2(env.AIHUB_OPENCODE_VERSION !== undefined ? (v ?? "") : probedRaw || (v ?? "")) ? "opencode2" : "opencode";
}

function opencodeAgents(base: string, env: NodeJS.ProcessEnv): NonNullable<ClientDirs["agents"]> {
  const v2 = opencodeAgentSource(env) === "opencode2";
  return { dir: join(base, v2 ? "agents" : "agent"), source: v2 ? "opencode2" : "opencode", other: join(base, v2 ? "agent" : "agents") };
}

/**
 * The user prompt-file folder of VS Code (Copilot Chat reads `*.prompt.md` there as slash commands in every workspace):
 * AIHUB_VSCODE_USER_DIR, else the `User` folder of VS Code's user data (Windows %APPDATA%\Code\User, macOS ~/Library/Application
 * Support/Code/User, Linux ~/.config/Code/User). Undefined when that folder does not exist (VS Code not installed for this user).
 */
export function vscodeUserPrompts(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string | undefined {
  const user =
    env.AIHUB_VSCODE_USER_DIR ||
    (platform === "win32"
      ? env.APPDATA
        ? join(env.APPDATA, "Code", "User")
        : undefined
      : platform === "darwin"
        ? join(home(env), "Library", "Application Support", "Code", "User")
        : join(env.XDG_CONFIG_HOME || join(home(env), ".config"), "Code", "User"));
  return user && existsSync(user) ? join(user, "prompts") : undefined;
}

/** Global (per user) or project (inside `root`) locations of a client. Environment overrides come from `env`. */
export function clientDirs(client: Client, env: NodeJS.ProcessEnv, opts: { global: boolean; root?: string }): ClientDirs {
  if (opts.global) {
    if (client === "opencode") {
      const base = env.OPENCODE_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(home(env), ".config"), "opencode");
      return { skills: join(base, "skills"), commands: { dir: join(base, "command"), source: "opencode" }, agents: opencodeAgents(base, env) };
    }
    if (client === "codex") {
      const base = env.CODEX_HOME || join(home(env), ".codex");
      return { skills: join(base, "skills"), commands: { dir: join(base, "prompts"), source: "opencode" }, agents: { dir: join(base, "agents"), source: "codex" } };
    }
    if (client === "claude") {
      const base = env.CLAUDE_CONFIG_DIR || join(home(env), ".claude");
      return { skills: join(base, "skills"), commands: { dir: join(base, "commands"), source: "opencode" }, agents: { dir: join(base, "agents"), source: "claude" } };
    }
    const copilot = env.COPILOT_HOME || join(home(env), ".copilot");
    // the slash commands (/story-run, /pr, ...) are prompt files in VS Code's user profile; only when VS Code is there
    const prompts = vscodeUserPrompts(env);
    return { skills: join(copilot, "skills"), ...(prompts ? { commands: { dir: prompts, source: "copilot" as const } } : {}), agents: { dir: join(copilot, "agents"), source: "copilot" } };
  }
  const root = opts.root ?? ".";
  if (client === "opencode") {
    return { skills: join(root, ".opencode", "skills"), commands: { dir: join(root, ".opencode", "command"), source: "opencode" }, agents: opencodeAgents(join(root, ".opencode"), env) };
  }
  if (client === "github-copilot") {
    return { skills: join(root, ".github", "skills"), commands: { dir: join(root, ".github", "prompts"), source: "copilot" }, agents: { dir: join(root, ".github", "agents"), source: "copilot" } };
  }
  if (client === "claude") {
    return { skills: join(root, ".claude", "skills"), commands: { dir: join(root, ".claude", "commands"), source: "opencode" }, agents: { dir: join(root, ".claude", "agents"), source: "claude" } };
  }
  return { skills: join(root, ".agents", "skills"), agents: { dir: join(root, ".codex", "agents"), source: "codex" } };
}
