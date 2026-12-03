import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { spawnSync } from "./proc.js";
import { dirname, join } from "node:path";
import { clientDirs } from "./clients.js";
import { configHome, readUserSettings } from "./configHome.js";
import type { Result } from "./install.js";
import { trace } from "./trace.js";

/**
 * opencode asks for permission before a tool reads a file outside the project, and `opencode run` (no terminal)
 * rejects that and ends the turn. The skills read their templates next to SKILL.md in the global skills folder, so
 * `aihub skills install --client opencode` allows `external_directory` for that folder only (never a global allow).
 */
const FILES = ["opencode.json", "opencode.jsonc"];

export interface PermissionState {
  file: string;
  pattern: string;
  /** every folder aihub allows (skills, proposals) */
  patterns: string[];
  /** allowed: our patterns (or a global allow) are in place; missing: not all yet; unreadable: the file has comments or invalid JSON */
  state: "allowed" | "missing" | "unreadable";
}

const slash = (p: string) => p.replace(/\\/g, "/");

export function skillsPattern(skillsDir: string): string {
  return `${slash(skillsDir).replace(/\/$/, "")}/**`;
}

/**
 * The folder and, when it differs, its real path (a subst drive, a junction or a redirected OneDrive folder): opencode compares
 * the real path, so a rule for only the given path still asks.
 */
export function withRealPath(dir: string): string[] {
  try {
    const real = realpathSync.native(dir);
    return slash(real).toLowerCase() !== slash(dir).toLowerCase() ? [dir, real] : [dir];
  } catch {
    return [dir];
  }
}

/**
 * The folders outside a project that the aihub skills and prompts use: the skills themselves (templates next to
 * SKILL.md), and the proposals the agent writes for the story browser or the user to apply (/story-criteria,
 * /story-refine, a draft). Without these rules opencode asks for every write there, and `opencode run` refuses it.
 */
export function aihubPatterns(env: NodeJS.ProcessEnv): string[] {
  // the aihub config folder of this env (HOME/USERPROFILE of the env, as clientDirs does, so an isolated home stays isolated)
  const home = env.HOME || env.USERPROFILE;
  const aihubHome = env.AIHUB_CONFIG_HOME || env.XDG_CONFIG_HOME || !home ? configHome(env) : join(home, ".config", "aihub");
  return [...withRealPath(clientDirs("opencode", env, { global: true }).skills).map(skillsPattern), ...withRealPath(join(aihubHome, "stories", "proposals")).map((d) => `${slash(d)}/**`)];
}

export function configFile(env: NodeJS.ProcessEnv): string {
  const dir = join(clientDirs("opencode", env, { global: true }).skills, "..");
  for (const f of FILES) if (existsSync(join(dir, f))) return join(dir, f);
  return join(dir, FILES[0]);
}

type Json = Record<string, unknown>;

function readConfig(file: string): Json | undefined | "unreadable" {
  if (!existsSync(file)) return undefined;
  const text = readFileSync(file, "utf8").replace(/^﻿/, "");
  if (!text.trim()) return undefined;
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : "unreadable";
  } catch {
    return "unreadable"; // comments or trailing commas: editing would lose them, so we do not touch it
  }
}

const extOf = (cfg: Json): unknown => (cfg.permission as Json | undefined)?.external_directory;

export function permissionState(env: NodeJS.ProcessEnv): PermissionState {
  const file = configFile(env);
  const patterns = aihubPatterns(env);
  const pattern = patterns[0];
  const cfg = readConfig(file);
  if (cfg === "unreadable") return { file, pattern, patterns, state: "unreadable" };
  const ext = cfg ? extOf(cfg) : undefined;
  const allowed = ext === "allow" || (!!ext && typeof ext === "object" && patterns.every((p) => (ext as Json)[p] === "allow"));
  return { file, pattern, patterns, state: allowed ? "allowed" : "missing" };
}

/** Adds `permission.external_directory["<skills>/**"] = "allow"`, keeping every other key (a string value becomes the "*" rule). */
export function ensureSkillsPermission(env: NodeJS.ProcessEnv): Result {
  const s = permissionState(env);
  const path = `${s.file} permission.external_directory`;
  if (s.state === "allowed") return { action: "unchanged", path };
  if (s.state === "unreadable") {
    return { action: "skipped", path, reason: `${s.file} has comments or is not plain JSON; add "permission": {"external_directory": {${s.patterns.map((p) => `"${p}": "allow"`).join(", ")}}} yourself` };
  }
  if (trace.dryRun) {
    trace.plan(`would allow external_directory ${s.patterns.join(", ")} in ${s.file}`);
    return { action: "created", path };
  }
  const existed = existsSync(s.file);
  const cfg = (readConfig(s.file) as Json | undefined) ?? { $schema: "https://opencode.ai/config.json" };
  const perm: Json = { ...((cfg.permission as Json | undefined) ?? {}) };
  const cur = perm.external_directory;
  const rules: Json = typeof cur === "string" ? { "*": cur } : { ...((cur as Json | undefined) ?? {}) };
  for (const p of s.patterns) rules[p] = "allow";
  perm.external_directory = rules;
  cfg.permission = perm;
  writeFileSync(s.file, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  return { action: existed ? "updated" : "created", path };
}

/** Removes only the rule aihub added. */
export function removeSkillsPermission(env: NodeJS.ProcessEnv): Result {
  const file = configFile(env);
  const patterns = aihubPatterns(env);
  const path = `${file} permission.external_directory`;
  const cfg = readConfig(file);
  if (!cfg || cfg === "unreadable") return { action: cfg === "unreadable" ? "skipped" : "unchanged", path, reason: cfg === "unreadable" ? "not plain JSON" : undefined };
  if (trace.dryRun) return { action: "removed", path };
  const ext = extOf(cfg);
  if (!ext || typeof ext !== "object" || !patterns.some((p) => (ext as Json)[p] === "allow")) return { action: "unchanged", path };
  const rules = { ...(ext as Json) };
  for (const p of patterns) delete rules[p];
  const perm = { ...(cfg.permission as Json) };
  if (Object.keys(rules).length) perm.external_directory = rules;
  else delete perm.external_directory;
  if (Object.keys(perm).length) cfg.permission = perm;
  else delete cfg.permission;
  writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  return { action: "removed", path };
}

// ---- never-touch workspaces: a shell net around aihub -----------------------------------------------------------------------

/** The opencode bash rule for one never-touch workspace (name or id): any command that names it literally. */
/** The agent a new opencode chat starts with after `aihub skills install`: `default_agent` in opencode's global config. */
export const DEFAULT_AGENT = "aihub";
/** `<config home>/settings.json`: false keeps opencode's own agent as the start of a new chat (`aihub skills install --default-agent off`). */
export const DEFAULT_AGENT_SETTING = "aihubIsDefaultAgent";
export const defaultAgentWanted = (env: NodeJS.ProcessEnv): boolean => readUserSettings(env)[DEFAULT_AGENT_SETTING] !== false;

export interface DefaultAgentState {
  file: string;
  /** aihub: a new chat starts with the aihub agent; own: the user's own choice (kept); none: opencode's own agent; unreadable: a config with comments */
  state: "aihub" | "own" | "none" | "unreadable";
  /** the agent named in the config, when one is */
  agent?: string;
  /** false: switched off in settings.json */
  wanted: boolean;
}

export function defaultAgentState(env: NodeJS.ProcessEnv): DefaultAgentState {
  const file = configFile(env);
  const wanted = defaultAgentWanted(env);
  const cfg = readConfig(file);
  if (cfg === "unreadable") {
    // a config with comments: read the one line, never rewrite the file
    let agent: string | undefined;
    try {
      agent = /^\s*"default_agent"\s*:\s*"([^"]+)"/m.exec(readFileSync(file, "utf8"))?.[1];
    } catch {
      /* gone */
    }
    return { file, state: agent === DEFAULT_AGENT ? "aihub" : agent ? "own" : "unreadable", ...(agent ? { agent } : {}), wanted };
  }
  const agent = typeof cfg?.default_agent === "string" && cfg.default_agent.trim() ? cfg.default_agent.trim() : undefined;
  return { file, state: agent === DEFAULT_AGENT ? "aihub" : agent ? "own" : "none", ...(agent ? { agent } : {}), wanted };
}

/**
 * A new opencode chat starts with the aihub agent: `default_agent: "aihub"` in the global config. Another agent the user named
 * there stays. Switched off (settings.json aihubIsDefaultAgent false): aihub's own line goes, nothing else is touched.
 */
export function ensureDefaultAgent(env: NodeJS.ProcessEnv): Result {
  const s = defaultAgentState(env);
  const path = `${s.file} default_agent`;
  if (!s.wanted) return s.state === "aihub" ? removeDefaultAgent(env) : { action: "unchanged", path };
  if (s.state === "aihub") return { action: "unchanged", path };
  if (s.state === "own") return { action: "skipped", path, reason: `your own default agent "${s.agent}" stays; for aihub set "default_agent": "${DEFAULT_AGENT}" yourself` };
  if (s.state === "unreadable") return { action: "skipped", path, reason: `${s.file} has comments or is not plain JSON; add "default_agent": "${DEFAULT_AGENT}" yourself` };
  if (trace.dryRun) {
    trace.plan(`would set default_agent "${DEFAULT_AGENT}" in ${s.file}`);
    return { action: "created", path };
  }
  const existed = existsSync(s.file);
  const cfg = (readConfig(s.file) as Json | undefined) ?? { $schema: "https://opencode.ai/config.json" };
  cfg.default_agent = DEFAULT_AGENT;
  mkdirSync(dirname(s.file), { recursive: true });
  writeFileSync(s.file, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  return { action: existed ? "updated" : "created", path };
}

/** Takes aihub's own `default_agent` line out (uninstall, or switched off); another agent's line is the user's and stays. */
export function removeDefaultAgent(env: NodeJS.ProcessEnv): Result {
  const file = configFile(env);
  const path = `${file} default_agent`;
  const cfg = readConfig(file);
  if (!cfg || cfg === "unreadable") return { action: cfg === "unreadable" && defaultAgentState(env).state === "aihub" ? "skipped" : "unchanged", path, reason: cfg === "unreadable" ? `not plain JSON; remove "default_agent": "${DEFAULT_AGENT}" yourself` : undefined };
  if (cfg.default_agent !== DEFAULT_AGENT) return { action: "unchanged", path };
  if (trace.dryRun) return { action: "removed", path };
  delete cfg.default_agent;
  writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  return { action: "removed", path };
}

export const neverTouchShellPattern = (ws: string) => `*${ws}*`;

/**
 * team.yaml fabric.neverTouchWorkspaces: opencode denies a shell command that names such a workspace literally (`az`, `curl`,
 * `pwsh` around aihub). The rules go last, so they win over a broader allow. Only adds; a name taken off the list stays denied
 * until the user removes the rule. A command that builds the name (variables, a file, base64) is not seen: aihub itself refuses.
 */
export function ensureNeverTouchShellDeny(env: NodeJS.ProcessEnv, workspaces: string[]): Result {
  const file = configFile(env);
  const path = `${file} permission.bash`;
  const want = [...new Set(workspaces.map((w) => w.trim()).filter(Boolean))].map(neverTouchShellPattern);
  if (!want.length) return { action: "unchanged", path };
  const cfg = readConfig(file);
  if (cfg === "unreadable") return { action: "skipped", path, reason: `${file} has comments or is not plain JSON; add "permission": {"bash": {${want.map((p) => `"${p}": "deny"`).join(", ")}}} yourself (last in that list)` };
  const bash = (cfg?.permission as Json | undefined)?.bash;
  const rules: Json = typeof bash === "string" ? { "*": bash } : { ...((bash as Json | undefined) ?? {}) };
  const keys = Object.keys(rules);
  if (want.every((p) => rules[p] === "deny") && keys.slice(-want.length).every((k) => want.includes(k))) return { action: "unchanged", path };
  if (trace.dryRun) {
    trace.plan(`would deny shell commands naming ${workspaces.join(", ")} in ${file}`);
    return { action: "updated", path };
  }
  for (const p of want) delete rules[p];
  for (const p of want) rules[p] = "deny";
  const out: Json = cfg ?? { $schema: "https://opencode.ai/config.json" };
  out.permission = { ...((out.permission as Json | undefined) ?? {}), bash: rules };
  writeFileSync(file, JSON.stringify(out, null, 2) + "\n", "utf8");
  return { action: cfg ? "updated" : "created", path };
}

// ---- compaction at about 150K tokens (opencode 2.0) -------------------------------------------------------------------------

/**
 * opencode 2.0 summarises a chat when its context reaches min(input limit - reserved, window - max(output, reserved)), so near
 * the model's window (1M on today's models): a chat grows to 500K and every turn sends all of it again. There is no absolute
 * threshold, and one global `compaction.reserved` would make a model with a small window compact on every turn. aihub
 * therefore sets the input limit of each model the team uses (the aihub agents' models, the chat's model, with GitHub Copilot
 * also Luna and Terra) to 150K + reserved, in the model's own config entry, and only where the window leaves room for the
 * output above that. A limit the user set himself stays.
 */
export const COMPACT_AT_TOKENS = 150_000;
/** opencode 2.0's defaults: `compaction.reserved` 20K; the output it keeps free is capped at 32K. */
const OPENCODE_RESERVED = 20_000;
const OPENCODE_OUTPUT_CAP = 32_000;
/** With GitHub Copilot: the cheap and the strong model the team uses. */
export const COPILOT_COMPACT_MODELS = ["github-copilot/gpt-6-luna", "github-copilot/gpt-6.1-terra"];
/**
 * The window and output of those two (models.dev), for when neither models.json nor the opencode service knows them: without
 * a window no limit could be set, and their chats grew to 500K and more.
 */
const COPILOT_COMPACT_LIMIT: Limit = { context: 1_050_000, output: 128_000 };

interface Limit {
  context: number;
  input?: number;
  output: number;
}

export interface CompactionRow {
  model: string;
  /** set: aihub's limit is in place; own: the user's own limit stays; missing: not yet; small: the window leaves no room; unknown: not in opencode's model list, so no limit can be set */
  state: "set" | "own" | "missing" | "small" | "unknown";
  limit?: Limit;
}

type Catalog = Record<string, { models?: Record<string, { limit?: Limit }> }>;

/** The answer of `opencode api GET /api/model` ({ data: [{ providerID, id, limit }] }) as a catalog. */
export function catalogFromModelList(text: string): Catalog {
  const out: Catalog = {};
  try {
    const list = (JSON.parse(text) as { data?: { providerID?: string; id?: string; limit?: Limit }[] }).data ?? [];
    for (const m of list) {
      if (!m.providerID || !m.id || !m.limit) continue;
      const p = (out[m.providerID] ??= { models: {} });
      p.models![m.id] = { limit: m.limit };
    }
  } catch {
    /* not the answer we know: no catalog */
  }
  return out;
}

let askedModelList: string | undefined;

/**
 * Does an opencode background service run for this user (or test world)? Its state file names the process; a missing file or a
 * process that is gone means none, and then nothing may start one: `opencode api` would start `serve --service` itself.
 */
export function opencodeServiceRuns(env: NodeJS.ProcessEnv): boolean {
  const base = env.XDG_STATE_HOME || join(env.HOME || env.USERPROFILE || homedir(), ".local", "state");
  try {
    const pid = Number((JSON.parse(readFileSync(join(base, "opencode", "service.json"), "utf8")) as { pid?: number }).pid);
    if (!Number.isInteger(pid) || pid <= 0) return false;
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: the process runs under another account, it still runs
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * opencode 2.4 and later keep their model list in the background service, not in models.json: asked once. A service that this
 * call itself just started answers with an empty list for a second or two (seen on 2.4.2), so an empty answer is asked again,
 * at most 3 times.
 */
function serviceModelList(env: NodeJS.ProcessEnv): string {
  if (env.AIHUB_OPENCODE_MODEL_LIST !== undefined) return env.AIHUB_OPENCODE_MODEL_LIST; // tests, overrides ("" = none)
  if (env.AIHUB_OPENCODE_VERSION !== undefined) return ""; // a given version (tests): opencode itself is not asked
  // no service running, or switched off: never start one for a model list (it hung an install for two minutes)
  if (env.AIHUB_OPENCODE_NO_SERVICE === "1" || !opencodeServiceRuns(env)) return "";
  if (askedModelList === undefined) {
    askedModelList = "";
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = spawnSync("opencode", ["api", "GET", "/api/model"], { encoding: "utf8", timeout: 5_000, shell: process.platform === "win32", env });
      if (r.status !== 0) break;
      askedModelList = String(r.stdout ?? "");
      if (Object.keys(catalogFromModelList(askedModelList)).length) break;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
    }
  }
  return askedModelList;
}

const limitIn = (cat: Catalog, model: string): Limit | undefined => {
  const [provider, ...rest] = model.split("/");
  return cat[provider]?.models?.[rest.join("/")]?.limit;
};

/**
 * opencode's model list: the window and output of each provider's models. opencode 1.x and the 2.0 preview cache models.dev in
 * models.json; opencode 2.4 and later do not write that file, so then the running service is asked (`opencode api GET /api/model`).
 * A models.json an older opencode left behind may not know the models of today: when one of the `wanted` models is not in it,
 * the service is asked as well, and its answer wins.
 */
function catalog(env: NodeJS.ProcessEnv, wanted: string[]): Catalog {
  const base = env.XDG_CACHE_HOME || join(env.HOME || env.USERPROFILE || homedir(), ".cache");
  let cached: Catalog = {};
  try {
    cached = JSON.parse(readFileSync(join(base, "opencode", "models.json"), "utf8")) as Catalog;
  } catch {
    /* no models.json: opencode 2.4 and later */
  }
  if (Object.keys(cached).length && wanted.every((m) => limitIn(cached, m))) return cached;
  const live = catalogFromModelList(serviceModelList(env));
  const out: Catalog = { ...cached };
  for (const [provider, p] of Object.entries(live)) out[provider] = { ...out[provider], models: { ...out[provider]?.models, ...p.models } };
  return out;
}

/** The models to compact at ~150K: the given ones and the chat's model; with GitHub Copilot among them also Luna and Terra. */
function compactionModels(cfg: Json | undefined, models: (string | undefined)[]): string[] {
  const list = [...models, typeof cfg?.model === "string" ? cfg.model : undefined].filter((m): m is string => !!m && m.includes("/"));
  if (list.some((m) => m.startsWith("github-copilot/"))) list.push(...COPILOT_COMPACT_MODELS);
  return [...new Set(list)];
}

const modelEntry = (cfg: Json | undefined, provider: string, model: string): Json | undefined =>
  ((((cfg?.provider as Json | undefined)?.[provider] as Json | undefined)?.models as Json | undefined)?.[model] as Json | undefined);

export function compactionState(env: NodeJS.ProcessEnv, models: (string | undefined)[]): { file: string; rows: CompactionRow[]; unreadable: boolean; catalogFound: boolean } {
  const file = configFile(env);
  const raw = readConfig(file);
  const cfg = raw === "unreadable" ? undefined : raw;
  const reserved = typeof (cfg?.compaction as Json | undefined)?.reserved === "number" ? ((cfg!.compaction as Json).reserved as number) : OPENCODE_RESERVED;
  const wanted = compactionModels(cfg, models);
  const cat = catalog(env, wanted);
  const rows = wanted.map((model): CompactionRow => {
    const [provider, ...rest] = model.split("/");
    const id = rest.join("/");
    const own = (modelEntry(cfg, provider, id)?.limit as Limit | undefined) ?? undefined;
    // set by aihub before: also without opencode's model list at hand
    if (own && own.input === COMPACT_AT_TOKENS + reserved) return { model, state: "set", limit: own };
    const known = limitIn(cat, model) ?? (COPILOT_COMPACT_MODELS.includes(model) ? COPILOT_COMPACT_LIMIT : undefined);
    if (!known || !(known.context > 0) || !(known.output > 0)) return { model, state: "unknown" };
    const want: Limit = { context: known.context, input: COMPACT_AT_TOKENS + reserved, output: known.output };
    if (own) return { model, state: "own", limit: own };
    // only where the window leaves room for the output above 150K: never a compaction on every turn
    const room = known.context - Math.max(Math.min(known.output, OPENCODE_OUTPUT_CAP), reserved);
    if (room <= COMPACT_AT_TOKENS || (known.input ?? known.context) <= want.input!) return { model, state: "small" };
    return { model, state: "missing", limit: want };
  });
  return { file, rows, unreadable: raw === "unreadable", catalogFound: Object.keys(cat).length > 0 };
}

/**
 * When opencode summarises a chat (personal setting `opencodeCompaction` in settings.json, or AIHUB_OPENCODE_COMPACTION):
 * - late (default): opencode's own moment, near the model's window (about 1M); `/compact` any time. A summary loses the detail
 *   of the conversation before it, so a long chat should keep it as long as the model can.
 * - manual: never by itself (`compaction.auto` false); only `/compact`.
 * - 150k: aihub's input limit per model, a summary at about 150K tokens (cheaper turns, more summaries).
 */
export type CompactionMode = "late" | "manual" | "150k";
export const COMPACTION_SETTING = "opencodeCompaction";
export function compactionMode(env: NodeJS.ProcessEnv): CompactionMode {
  const v = String(env.AIHUB_OPENCODE_COMPACTION ?? readUserSettings(env)[COMPACTION_SETTING] ?? "").trim().toLowerCase();
  return v === "manual" || v === "150k" ? v : "late";
}

/** The models that still carry aihub's 150K limit (an earlier install), and whether automatic compaction is off. */
export function aihubLimits(env: NodeJS.ProcessEnv): { file: string; models: string[]; unreadable: boolean; autoOff: boolean } {
  const file = configFile(env);
  const raw = readConfig(file);
  if (raw === "unreadable") return { file, models: [], unreadable: true, autoOff: false };
  const reserved = typeof (raw?.compaction as Json | undefined)?.reserved === "number" ? ((raw!.compaction as Json).reserved as number) : OPENCODE_RESERVED;
  const models: string[] = [];
  for (const [provider, p] of Object.entries((raw?.provider as Json | undefined) ?? {}))
    for (const [id, m] of Object.entries(((p as Json | undefined)?.models as Json | undefined) ?? {}))
      if (((m as Json | undefined)?.limit as Limit | undefined)?.input === COMPACT_AT_TOKENS + reserved) models.push(`${provider}/${id}`);
  return { file, models, unreadable: false, autoOff: (raw?.compaction as Json | undefined)?.auto === false };
}

/** `aihub skills install` for opencode 2.0: compaction as the personal setting says (see compactionMode). */
export function ensureCompaction(env: NodeJS.ProcessEnv, models: (string | undefined)[]): Result {
  const mode = compactionMode(env);
  if (mode === "150k") return ensureCompactionAt150K(env, models);
  const s = aihubLimits(env);
  const path = `${s.file} compaction (${mode === "manual" ? "only on /compact" : "near the model's window"})`;
  const wantOff = mode === "manual" && !s.autoOff;
  if (!s.models.length && !wantOff) return { action: "unchanged", path };
  if (s.unreadable) return { action: "skipped", path, reason: `${s.file} has comments or is not plain JSON; ${mode === "manual" ? 'set "compaction": {"auto": false} yourself' : "remove the input limit aihub set on your models yourself"}` };
  if (trace.dryRun) {
    trace.plan(`would ${[s.models.length ? `remove aihub's 150K limit of ${s.models.join(", ")}` : "", wantOff ? "set compaction.auto to false" : ""].filter(Boolean).join(" and ")} in ${s.file}`);
    return { action: "updated", path };
  }
  const cfg = readConfig(s.file) as Json;
  const providers = (cfg.provider as Json | undefined) ?? {};
  // only the limit aihub put there: the model entry, and the user's own keys in it, stay
  for (const model of s.models) {
    const [provider, ...rest] = model.split("/");
    const ms = (providers[provider] as Json).models as Json;
    const { limit: _l, ...entry } = ms[rest.join("/")] as Json;
    if (Object.keys(entry).length) ms[rest.join("/")] = entry;
    else delete ms[rest.join("/")];
    if (!Object.keys(ms).length) delete (providers[provider] as Json).models;
    if (!Object.keys(providers[provider] as Json).length) delete providers[provider];
  }
  if (cfg.provider && !Object.keys(providers).length) delete cfg.provider;
  if (wantOff) cfg.compaction = { ...((cfg.compaction as Json | undefined) ?? {}), auto: false };
  writeFileSync(s.file, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  return { action: "updated", path };
}

/** `aihub skills install` for opencode 2.0: the input limit per model so opencode summarises a chat at about 150K tokens. */
export function ensureCompactionAt150K(env: NodeJS.ProcessEnv, models: (string | undefined)[]): Result {
  const s = compactionState(env, models);
  const path = `${s.file} provider.<model>.limit (compact at ~150K)`;
  const todo = s.rows.filter((r) => r.state === "missing");
  if (!todo.length) return { action: "unchanged", path };
  if (s.unreadable) return { action: "skipped", path, reason: `${s.file} has comments or is not plain JSON; add "limit": {"context": ..., "input": ${todo[0].limit!.input}, "output": ...} to ${todo.map((r) => r.model).join(", ")} yourself` };
  if (trace.dryRun) {
    trace.plan(`would set the input limit of ${todo.map((r) => r.model).join(", ")} to ${todo[0].limit!.input} in ${s.file}`);
    return { action: "updated", path };
  }
  const existed = existsSync(s.file);
  const cfg = (readConfig(s.file) as Json | undefined) ?? { $schema: "https://opencode.ai/config.json" };
  const providers = { ...((cfg.provider as Json | undefined) ?? {}) };
  for (const r of todo) {
    const [provider, ...rest] = r.model.split("/");
    const p = { ...((providers[provider] as Json | undefined) ?? {}) };
    const ms = { ...((p.models as Json | undefined) ?? {}) };
    ms[rest.join("/")] = { ...((ms[rest.join("/")] as Json | undefined) ?? {}), limit: r.limit };
    p.models = ms;
    providers[provider] = p;
  }
  cfg.provider = providers;
  writeFileSync(s.file, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  return { action: existed ? "updated" : "created", path };
}
