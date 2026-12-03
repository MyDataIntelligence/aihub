import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { trace } from "./trace.js";
import { configHome, readUserSettings } from "./configHome.js";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { configFile, ensureCompaction, ensureDefaultAgent, ensureNeverTouchShellDeny, ensureSkillsPermission, neverTouchShellPattern, removeDefaultAgent, removeSkillsPermission } from "./opencodePermission.js";
import { neverTouchList } from "./never-touch.js";
import { loadTeamNear } from "./team.js";
import { clientDirs, CLIENTS, DEFAULT_CLIENTS, opencodeAgentSource, opencodeHasCopilotLogin, type AgentSource, type Client } from "./clients.js";
import { cliVersion, listFiles, packRoot, readPackFile, sha256, stamp } from "./pack.js";
import { RETIRED_SKILLS, sweepRetired } from "./retiredSkills.js";

// --dry-run: the same code path runs, but nothing is written and every planned write is printed.
const wf = (p: string, c: string) => (trace.dryRun ? trace.plan(`would write ${p}`) : writeFileSync(p, c, "utf8"));
const wq = (p: string, c: string) => (trace.dryRun ? undefined : writeFileSync(p, c, "utf8"));
const mk = (p: string) => (trace.dryRun ? undefined : void mkdirSync(p, { recursive: true }));
const rm = (p: string) => (trace.dryRun ? trace.plan(`would delete ${p}`) : unlinkSync(p));

export const MANIFEST = ".aihub-manifest.json";

interface Manifest {
  version: string;
  /** relative path -> sha256 of the content as aihub wrote it */
  files: Record<string, string>;
}

export interface Entry {
  rel: string;
  content: string;
}

export type Action = "created" | "updated" | "unchanged" | "removed" | "skipped";
export interface Result {
  action: Action;
  path: string;
  reason?: string;
}

export function readManifest(dir: string): Manifest {
  try {
    const m = JSON.parse(readFileSync(join(dir, MANIFEST), "utf8")) as Manifest;
    return { version: m.version, files: m.files ?? {} };
  } catch {
    return { version: "", files: {} };
  }
}

export const readNorm = (p: string): string => readFileSync(p, "utf8").replace(/\r\n/g, "\n");

/**
 * Write entries into dir. Files that are not ours (no manifest record) or that the user changed (checksum differs from
 * what we wrote) are never overwritten. Idempotent. Files we installed earlier that left the pack are removed when unmodified.
 */
export function installEntries(dir: string, entries: Entry[], version: string): Result[] {
  const man = readManifest(dir);
  const results: Result[] = [];
  const next: Record<string, string> = {};
  for (const e of entries) {
    const abs = join(dir, e.rel);
    const want = sha256(e.content);
    if (!existsSync(abs)) {
      mk(dirname(abs));
      wf(abs, e.content);
      next[e.rel] = want;
      results.push({ action: "created", path: abs });
      continue;
    }
    const cur = sha256(readNorm(abs));
    if (cur === want) {
      next[e.rel] = want;
      results.push({ action: "unchanged", path: abs });
    } else if (man.files[e.rel] === cur) {
      wf(abs, e.content);
      next[e.rel] = want;
      results.push({ action: "updated", path: abs });
    } else {
      if (man.files[e.rel]) next[e.rel] = man.files[e.rel];
      results.push({ action: "skipped", path: abs, reason: man.files[e.rel] ? "changed by the user" : "exists and is not an aihub file" });
    }
  }
  for (const [rel, sum] of Object.entries(man.files)) {
    if (entries.some((e) => e.rel === rel)) continue;
    const abs = join(dir, rel);
    if (!existsSync(abs)) continue;
    if (sha256(readNorm(abs)) === sum) {
      rm(abs);
      results.push({ action: "removed", path: abs, reason: "no longer in the pack" });
    } else next[rel] = sum;
  }
  if (Object.keys(next).length) {
    mk(dir);
    wq(join(dir, MANIFEST), JSON.stringify({ version, files: next }, null, 2) + "\n");
  }
  pruneEmpty(results, dir);
  return results;
}

/** Remove only the files aihub wrote and the user did not change. */
export function uninstallDir(dir: string): Result[] {
  const man = readManifest(dir);
  const results: Result[] = [];
  const keep: Record<string, string> = {};
  for (const [rel, sum] of Object.entries(man.files)) {
    const abs = join(dir, rel);
    if (!existsSync(abs)) continue;
    if (sha256(readNorm(abs)) === sum) {
      rm(abs);
      results.push({ action: "removed", path: abs });
    } else {
      keep[rel] = sum;
      results.push({ action: "skipped", path: abs, reason: "changed by the user" });
    }
  }
  const mf = join(dir, MANIFEST);
  if (Object.keys(keep).length) wq(mf, JSON.stringify({ version: man.version, files: keep }, null, 2) + "\n");
  else if (existsSync(mf) && !trace.dryRun) unlinkSync(mf);
  pruneEmpty([...results, { action: "removed", path: mf }], dir);
  return results;
}

/**
 * Delete the folders this run emptied: from the folder of each file it removed upwards, while the folder is empty and inside
 * `top` (`top` included). An empty folder of the user's own (a draft skill, a notes folder) is never touched.
 */
function pruneEmpty(results: Result[], top: string): void {
  if (trace.dryRun) return;
  const root = resolve(top);
  const inside = (d: string) => {
    const r = relative(root, d);
    return r === "" || (!r.startsWith("..") && !isAbsolute(r));
  };
  for (const r of results) {
    if (r.action !== "removed") continue;
    let d = dirname(resolve(r.path));
    while (inside(d) && existsSync(d)) {
      try {
        if (readdirSync(d).length) break;
        rmdirSync(d);
      } catch {
        break;
      }
      if (d === root) break;
      d = dirname(d);
    }
  }
}

export function skillEntries(version = cliVersion()): Entry[] {
  const src = join(packRoot(), "skills");
  return listFiles(src).map((rel) => ({ rel, content: stamp(rel, readPackFile(join(src, rel)), version) }));
}

export function commandEntries(source: "opencode" | "copilot", version = cliVersion()): Entry[] {
  const src = join(packRoot(), "commands", source);
  return listFiles(src).map((rel) => ({ rel, content: stamp(rel, readPackFile(join(src, rel)), version) }));
}

/**
 * The opencode plugins (plugins/opencode, or plugins/opencode2 for opencode 2.0, in the pack): the run state of a story says when
 * opencode waits for the user. Both have the same file names: an update to 2.0 replaces the 1.x plugin, which 2.0 cannot load.
 */
export function pluginEntries(version = cliVersion(), source: "opencode" | "opencode2" = "opencode"): Entry[] {
  const src = join(packRoot(), "plugins", source);
  if (!existsSync(src)) return [];
  return listFiles(src).map((rel) => ({ rel, content: stamp(rel, readPackFile(join(src, rel)), version) }));
}

/** opencode loads `{plugin,plugins}/*.{ts,js}` from its config folder (the folder above `skills`). */
const opencodePluginDir = (skillsDir: string) => join(dirname(skillsDir), "plugin");

/**
 * i-have-adhd (third party, MIT, `extras/i-have-adhd/`, copied unchanged): answers shaped for an ADHD reader in every opencode
 * chat (the next action first, numbered steps, no preamble or closer). On for everyone, always on; off for one person:
 * `"iHaveAdhd": false` in <config home>/settings.json. Installed as upstream's clone install: `<opencode config>/vendor/i-have-adhd/`,
 * a loader in the plugin folder, and the flag file its plugin reads (`$XDG_CONFIG_HOME/opencode/.i-have-adhd-always`).
 */
export const ADHD_SETTING = "iHaveAdhd";
export const adhdWanted = (env: NodeJS.ProcessEnv): boolean => readUserSettings(env)[ADHD_SETTING] !== false;
const ADHD_LOADER: Entry = { rel: "i-have-adhd.js", content: "export { default } from '../vendor/i-have-adhd/.opencode/plugins/i-have-adhd.mjs';\n" };
const adhdVendorDir = (skillsDir: string) => join(dirname(skillsDir), "vendor", "i-have-adhd");
/** The flag the upstream plugin looks for: always on (it reads XDG_CONFIG_HOME or ~/.config, not OPENCODE_CONFIG_DIR). */
const adhdFlag = (env: NodeJS.ProcessEnv) => join(env.XDG_CONFIG_HOME || join(env.HOME || env.USERPROFILE || homedir(), ".config"), "opencode", ".i-have-adhd-always");

function adhdEntries(): Entry[] {
  const src = join(packRoot(), "extras", "i-have-adhd");
  if (!existsSync(src)) return [];
  // unchanged, without aihub's stamp: the plugin reads the skill's front matter and its own paths
  return listFiles(src).filter((rel) => rel !== "SOURCE.md").map((rel) => ({ rel, content: readPackFile(join(src, rel)) }));
}

function adhdFlagSet(env: NodeJS.ProcessEnv, on: boolean): Result {
  const f = adhdFlag(env);
  if (on === existsSync(f)) return { action: "unchanged", path: f };
  if (trace.dryRun) return { action: on ? "created" : "removed", path: f };
  if (on) {
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, "", "utf8");
    return { action: "created", path: f, reason: "i-have-adhd always on" };
  }
  unlinkSync(f);
  return { action: "removed", path: f, reason: "i-have-adhd off (settings.json iHaveAdhd false)" };
}

/**
 * The models of the aihub agents: orchestrator (the main `aihub` agent; default the strong model), cheap (most subagents) and
 * strong (a red pipeline, a second try). AIHUB_MODEL_ORCHESTRATOR, AIHUB_MODEL_CHEAP and AIHUB_MODEL_STRONG, else
 * `subagentModels: { orchestrator, cheap, strong }` in <config home>/settings.json. Not set: the agent uses the model of the chat
 * (opencode's own default), except with GitHub Copilot as opencode's provider: then the main agent gets Terra
 * (COPILOT_MAIN_MODEL) and the cheap subagents Luna (COPILOT_CHEAP_MODEL). A model the user chose stays: the settings above,
 * and a chat model in opencode's config that is not the cheap one. A flex-tier model is never used.
 */
export type ModelTier = "orchestrator" | "cheap" | "strong";
export const isFlexModel = (m: string): boolean => /(^|[^a-z])flex([^a-z]|$)/i.test(m);
export const COPILOT_CHEAP_MODEL = "github-copilot/gpt-6-luna";
export const COPILOT_MAIN_MODEL = "github-copilot/gpt-6.1-terra";

/** The `model` in opencode's global config (provider/model), if one is set. */
export function opencodeChatModel(env: NodeJS.ProcessEnv): string | undefined {
  try {
    const text = readFileSync(configFile(env), "utf8");
    let m: unknown;
    try {
      m = (JSON.parse(text) as { model?: unknown }).model;
    } catch {
      m = /^\s{0,4}"model"\s*:\s*"([^"]+)"/m.exec(text)?.[1]; // opencode.jsonc with comments
    }
    return typeof m === "string" && m.trim() ? m.trim() : undefined;
  } catch {
    return undefined;
  }
}

export function subagentModels(env: NodeJS.ProcessEnv): Partial<Record<ModelTier, string>> & { refused?: string[]; cheapIsCopilotDefault?: boolean; orchestratorIsCopilotDefault?: boolean; chat?: string } {
  let file: { orchestrator?: unknown; cheap?: unknown; strong?: unknown } = {};
  try {
    file = (JSON.parse(readFileSync(join(configHome(env), "settings.json"), "utf8")) as { subagentModels?: typeof file }).subagentModels ?? {};
  } catch {
    /* no settings file */
  }
  const refused: string[] = [];
  const pick = (v: unknown) => {
    if (typeof v !== "string" || !v.trim()) return undefined;
    if (isFlexModel(v)) return void refused.push(v.trim());
    return v.trim();
  };
  const own = pick(env.AIHUB_MODEL_CHEAP) ?? pick(file.cheap);
  const strong = pick(env.AIHUB_MODEL_STRONG) ?? pick(file.strong);
  const ownMain = pick(env.AIHUB_MODEL_ORCHESTRATOR) ?? pick(file.orchestrator) ?? strong;
  // without a cheap model of the user's own, every subagent would follow the chat's (expensive) model: with GitHub Copilot use Luna
  const chat = opencodeChatModel(env);
  const provider = chat ? /^(github-copilot(?:-enterprise)?)\//.exec(chat)?.[1] : opencodeHasCopilotLogin(env) ? "github-copilot" : undefined;
  const copilot = !own && !!provider;
  const of = (model: string) => model.replace(/^github-copilot/, provider!);
  const cheap = own ?? (provider ? of(COPILOT_CHEAP_MODEL) : undefined);
  // the main agent: Terra with GitHub Copilot, unless the user chose a chat model of their own (one that is not the cheap model)
  const chatIsOwnChoice = !!chat && !!provider && chat !== of(COPILOT_CHEAP_MODEL);
  const mainDefault = !ownMain && !!provider && !chatIsOwnChoice;
  const orchestrator = ownMain ?? (mainDefault ? of(COPILOT_MAIN_MODEL) : undefined);
  return { orchestrator, cheap, strong, ...(copilot ? { cheapIsCopilotDefault: true } : {}), ...(mainDefault ? { orchestratorIsCopilotDefault: true } : {}), ...(chat ? { chat } : {}), ...(refused.length ? { refused } : {}) };
}

/** An agent file's `model: "{{aihub.model.orchestrator|cheap|strong}}"` line: the configured model, or no line at all. */
export function withModels(content: string, models: Partial<Record<ModelTier, string>>): string {
  return content.replace(/^model: "\{\{aihub\.model\.(orchestrator|cheap|strong)\}\}"\r?\n/m, (_m, tier: ModelTier) => (models[tier] ? `model: ${JSON.stringify(models[tier])}\n` : ""));
}

/**
 * team.yaml fabric.neverTouchWorkspaces in an opencode agent file: a deny for every shell command that names such a workspace,
 * last in the agent's rules (opencode: the last matching rule wins, and the agent's own "*": allow comes after the global config).
 */
export function withNeverTouch(content: string, workspaces: string[]): string {
  if (!workspaces.length) return content;
  const nl = content.includes("\r\n") ? "\r\n" : "\n";
  const patterns = workspaces.map((w) => JSON.stringify(neverTouchShellPattern(w)));
  const lines = content.split(/\r?\n/);
  const end = lines.indexOf("---", 1);
  if (end < 0) return content;
  // opencode 2.x: the permissions list is the last key of the front matter
  if (lines.slice(1, end).includes("permissions:")) {
    lines.splice(end, 0, ...patterns.flatMap((p) => ["  - action: shell", `    resource: ${p}`, "    effect: deny"]));
    return lines.join(nl);
  }
  // opencode 1.x: after the last rule of permission.bash
  const bash = lines.indexOf("  bash:");
  if (bash < 0 || bash > end) return content;
  let last = bash;
  while (last + 1 < end && lines[last + 1].startsWith("    ")) last++;
  lines.splice(last + 1, 0, ...patterns.map((p) => `    ${p}: deny`));
  return lines.join(nl);
}

/** The never-touch workspaces of the team file of the folder aihub runs in (no file: none). */
export const neverTouchHere = (cwd = process.cwd()): string[] => neverTouchList(loadTeamNear(cwd));

/** The optional aihub agents of one client (agents/<source> in the pack). */
export function agentEntries(source: AgentSource, version = cliVersion(), env: NodeJS.ProcessEnv = {}, neverTouch: string[] = neverTouchHere()): Entry[] {
  const src = join(packRoot(), "agents", source);
  if (!existsSync(src)) return [];
  const models = subagentModels(env);
  return listFiles(src).map((rel) => ({ rel, content: stamp(rel, withNeverTouch(withModels(readPackFile(join(src, rel)), models), neverTouch), version) }));
}

/** The old skills (RETIRED_SKILLS) whose folder a skills install removed: from the removed files and the sweep. */
export function removedOldSkills(r: ClientReport): string[] {
  const names = new Set<string>();
  for (const x of r.results) {
    if (x.action !== "removed" || !x.path.startsWith(r.dir)) continue;
    const top = x.path.slice(r.dir.length).replace(/^[\\/]+/, "").split(/[\\/]/)[0];
    if (top in RETIRED_SKILLS && !existsSync(join(r.dir, top))) names.add(top);
  }
  return [...names].sort();
}

export interface ClientReport {
  client: Client;
  dir: string;
  results: Result[];
}

export function parseClients(value: string | undefined): Client[] {
  if (!value || value === "all") return [...DEFAULT_CLIENTS];
  if ((CLIENTS as string[]).includes(value)) return [value as Client];
  if (value === "copilot") return ["github-copilot"];
  throw new Error(`unknown client '${value}'; use opencode, github-copilot (or copilot), codex, claude or all`);
}

/** Does this client already have aihub agents in its global folder? */
export function clientHasAgents(env: NodeJS.ProcessEnv, client: Client): boolean {
  const a = clientDirs(client, env, { global: true }).agents;
  return !!a && [a.dir, a.other].some((d) => !!d && Object.keys(readManifest(d).files).length > 0);
}

/** After `aihub team set fabric.neverTouchWorkspaces`: the opencode shell net right away (global config, and the aihub agents when installed). */
export function applyNeverTouchToOpencode(env: NodeJS.ProcessEnv, workspaces: string[]): Result[] {
  const out: Result[] = [];
  if (existsSync(configFile(env))) out.push(ensureNeverTouchShellDeny(env, workspaces));
  const a = clientHasAgents(env, "opencode") ? clientDirs("opencode", env, { global: true }).agents : undefined;
  if (a) out.push(...installEntries(a.dir, agentEntries(a.source, cliVersion(), env, workspaces), cliVersion()).filter((r) => r.action !== "unchanged"));
  return out;
}

/** `agents: false` is --no-agents; "installed" (update) refreshes agents only for clients that already have them. */
/** `neverTouch`: team.yaml fabric.neverTouchWorkspaces of the folder the install runs in (opencode denies shell commands naming them). */
export function installClients(clients: Client[], env: NodeJS.ProcessEnv, opts: { global: boolean; root?: string; agents?: boolean | "installed"; neverTouch?: string[] }): ClientReport[] {
  const version = cliVersion();
  const neverTouch = opts.neverTouch ?? neverTouchHere();
  const out: ClientReport[] = [];
  for (const c of clients) {
    const d = clientDirs(c, env, opts);
    const skills = installEntries(d.skills, skillEntries(version), version);
    // old aihub skills the manifest no longer knows (an install without its record): aihub's when stamped and named so
    const swept = sweepRetired(d.skills, Object.keys(readManifest(d.skills).files));
    for (const n of swept.removed) skills.push({ action: "removed", path: join(d.skills, n), reason: "old aihub skill" });
    for (const k of swept.kept) skills.push({ action: "skipped", path: join(d.skills, k.name), reason: `old aihub skill kept: ${k.reason}` });
    out.push({ client: c, dir: d.skills, results: skills });
    if (d.commands) out.push({ client: c, dir: d.commands.dir, results: installEntries(d.commands.dir, commandEntries(d.commands.source, version), version) });
    const wantAgents = opts.agents === "installed" ? clientHasAgents(env, c) : opts.agents !== false;
    if (d.agents && wantAgents) {
      out.push({ client: c, dir: d.agents.dir, results: installEntries(d.agents.dir, agentEntries(d.agents.source, version, env, neverTouch), version) });
      // opencode changed from 1.x to 2.x (or back): take our unmodified files out of the folder of the other format
      if (d.agents.other && Object.keys(readManifest(d.agents.other).files).length) out.push({ client: c, dir: d.agents.other, results: uninstallDir(d.agents.other) });
      // a new opencode chat starts with the aihub agent (the user's own default agent stays; off: settings.json aihubIsDefaultAgent)
      if (c === "opencode" && opts.global) out.push({ client: c, dir: "default agent", results: [ensureDefaultAgent(env)] });
    }
    if (c === "opencode" && opts.global) out.push({ client: c, dir: "permission", results: [ensureSkillsPermission(env), ...(neverTouch.length ? [ensureNeverTouchShellDeny(env, neverTouch)] : [])] });
    if (c === "opencode" && opts.global && opencodeAgentSource(env) === "opencode2") {
      const m = subagentModels(env);
      out.push({ client: c, dir: "compaction", results: [ensureCompaction(env, [m.orchestrator, m.cheap, m.strong])] });
    }
    if (c === "opencode" && opts.global) {
      const adhd = adhdWanted(env);
      out.push({ client: c, dir: adhdVendorDir(d.skills), results: adhd ? installEntries(adhdVendorDir(d.skills), adhdEntries(), version) : uninstallDir(adhdVendorDir(d.skills)) });
      out.push({ client: c, dir: "i-have-adhd", results: [adhdFlagSet(env, adhd)] });
      out.push({ client: c, dir: opencodePluginDir(d.skills), results: installEntries(opencodePluginDir(d.skills), [...pluginEntries(version, opencodeAgentSource(env)), ...(adhd ? [ADHD_LOADER] : [])], version) });
    }
  }
  return out;
}

export function uninstallClients(clients: Client[], env: NodeJS.ProcessEnv, opts: { global: boolean; root?: string }): ClientReport[] {
  const out: ClientReport[] = [];
  for (const c of clients) {
    const d = clientDirs(c, env, opts);
    out.push({ client: c, dir: d.skills, results: uninstallDir(d.skills) });
    if (d.commands) out.push({ client: c, dir: d.commands.dir, results: uninstallDir(d.commands.dir) });
    if (d.agents) out.push({ client: c, dir: d.agents.dir, results: uninstallDir(d.agents.dir) });
    if (d.agents?.other && existsSync(join(d.agents.other, MANIFEST))) out.push({ client: c, dir: d.agents.other, results: uninstallDir(d.agents.other) });
    if (c === "opencode" && opts.global) out.push({ client: c, dir: "permission", results: [removeSkillsPermission(env)] });
    if (c === "opencode" && opts.global) out.push({ client: c, dir: "default agent", results: [removeDefaultAgent(env)] });
    if (c === "opencode" && opts.global) out.push({ client: c, dir: opencodePluginDir(d.skills), results: uninstallDir(opencodePluginDir(d.skills)) });
    if (c === "opencode" && opts.global) out.push({ client: c, dir: adhdVendorDir(d.skills), results: [...uninstallDir(adhdVendorDir(d.skills)), adhdFlagSet(env, false)] });
  }
  return out;
}

/** The aihub version in the marker of an installed skills folder, or undefined when none is installed. */
export function installedVersion(skillsDir: string): string | undefined {
  try {
    return /aihub (\S+?) (?:-->|$)/m.exec(readFileSync(join(skillsDir, "start-here", "SKILL.md"), "utf8"))?.[1];
  } catch {
    return undefined;
  }
}

/** Negative when a is older than b (semver-like; a prerelease is older than its release). */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const m = /^(\d+)\.(\d+)\.(\d+)(?:-(.+))?/.exec(v);
    return m ? { n: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] } : { n: [0, 0, 0], pre: v };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) if (x.n[i] !== y.n[i]) return x.n[i] - y.n[i];
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  return x.pre.localeCompare(y.pre, undefined, { numeric: true });
}

/** Does this client already have aihub skills in its global folder? */
export function clientHasInstall(env: NodeJS.ProcessEnv, client: Client): boolean {
  const d = clientDirs(client, env, { global: true });
  return installedVersion(d.skills) !== undefined || Object.keys(readManifest(d.skills).files).length > 0;
}

/** Rewrite the copies of every selected client that has them from the bundled pack. */
export function updateClients(clients: Client[], env: NodeJS.ProcessEnv): ClientReport[] {
  return installClients(clients.filter((c) => clientHasInstall(env, c)), env, { global: true, agents: "installed" });
}