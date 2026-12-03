import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir, release, tmpdir } from "node:os";
import { basename, join, resolve, win32 } from "node:path";
import { gitFolders } from "./aihubDir.js";
import { configHome } from "./configHome.js";
import { azureDevOpsHost, gitSignInOn, resetGitSignIn, tokenHeader } from "./gitSignIn.js";
import type { Finding } from "./perfAdvisor.js";
import { safeExclusionPath } from "./perfAdvisor.js";
import { spawnSync } from "./proc.js";

/**
 * `aihub speed check` / `aihub speed fix`: why git and aihub are slow on this PC (antivirus scanning every process start,
 * Git Credential Manager starting ~30 processes per fetch, no Dev Drive) and what aihub can change itself. The check only
 * reads; the fix changes the user's own settings, and Defender folders only with one UAC prompt.
 */

export const LIMITS = { aihubStartMs: 500, gitStartMs: 80, helperProcesses: 10, manyFiles: 5000, slowStatusMs: 300 };

export interface FetchProbe {
  /** Every process the fetch started: git processes (one trace file each) plus the programs they started (the GCM .exe). */
  processes: number;
  /** The part started for signing in (git credential-manager, the GCM program and the git calls it makes). */
  helperProcesses: number;
  ms: number;
  ok: boolean;
  error?: string;
}

export interface SpeedFacts {
  platform: NodeJS.Platform;
  osBuild?: number;
  aihubStartMs?: number;
  gitStartMs?: number;
  /** The repository the fetch was measured in. */
  repo?: string;
  fetch?: FetchProbe;
  signIn: { on: boolean; tokenAtHand: boolean; azureDevOpsOrigin: boolean };
  /** Undefined: not Windows, or Defender's status could not be read. mode: Normal (Defender is the antivirus), Passive, EDR Block Mode, ... */
  defender?: { mode: string; realtime: boolean; managedByPolicy: boolean };
  /** Drive roots of Dev Drives (ReFS fixed volumes), e.g. D:\ */
  devDrives: string[];
  places: { repos: string[]; worktrees?: string; npmCache: string; pipCache: string; aihubConfig: string; aihubHome: string };
  home: string;
  /** git's own speed settings per known repository, with `git status` timed. */
  gitRepos?: GitRepoFacts[];
}

export interface GitRepoFacts {
  path: string;
  /** Entries in the index (read from its header, no git process). */
  files?: number;
  /** The faster of two `git status` runs, in ms. */
  statusMs?: number;
  /** Repository settings (lower-case keys) as `git config --get-regexp` gives them. */
  settings: Record<string, string>;
  commitGraph: boolean;
  /** In git's global `maintenance.repo` list. */
  maintenance: boolean;
}

/** The last folder of a path, Windows or POSIX, on any platform. */
const folderName = (p: string) => p.split(/[\\/]+/).filter(Boolean).pop() ?? p;

const median = (xs: number[]) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) / 2)] : undefined);

/** origin is set in the repository's config file (read without git): only then is a fetch measured. */
function hasOrigin(repo: string): boolean {
  const where = gitFolders(repo);
  try {
    return !!where && /^\s*\[remote "origin"\]/m.test(readFileSync(join(where.commonDir, "config"), "utf8"));
  } catch {
    return false;
  }
}

function timeStart(cmd: string, args: string[], n: number): number | undefined {
  const ms: number[] = [];
  for (let i = 0; i < n; i++) {
    const t0 = performance.now();
    const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 30_000 });
    if (r.error || r.status !== 0) return undefined;
    ms.push(performance.now() - t0);
  }
  const m = median(ms);
  return m === undefined ? undefined : Math.round(m);
}

/**
 * Counts the processes in a folder of git trace2 event files (GIT_TRACE2_EVENT=<folder>: one file per git process). A child
 * that is not git (the Git Credential Manager program) writes no file and is counted from its parent's child_start. A process
 * counts as sign-in when its command line names a credential helper, or its session id descends from one that does.
 */
export function countTrace(dir: string): { processes: number; helperProcesses: number } {
  type Ev = { event?: string; sid?: string; argv?: string[] };
  const procs: { sid: string; argv: string[]; children: string[][] }[] = [];
  for (const f of readdirSync(dir)) {
    let sid = "";
    let argv: string[] = [];
    const children: string[][] = [];
    for (const line of readFileSync(join(dir, f), "utf8").split("\n")) {
      if (!line.trim()) continue;
      let e: Ev;
      try {
        e = JSON.parse(line) as Ev;
      } catch {
        continue;
      }
      if (!sid && e.sid) sid = e.sid;
      if (e.event === "start" && e.argv) argv = e.argv;
      if (e.event === "child_start" && e.argv) children.push(e.argv);
    }
    procs.push({ sid, argv, children });
  }
  const exe = (a: string) => basename(a.split(" ")[0].replace(/\\/g, "/")).replace(/\.exe$/i, "").toLowerCase();
  const traced = new Set(procs.map((p) => exe(p.argv[0] ?? "")));
  const isCred = (argv: string[]) => argv.some((a) => /credential/i.test(a));
  const credSids = procs.filter((p) => isCred(p.argv)).map((p) => p.sid).filter(Boolean);
  const underCred = (sid: string) => credSids.some((c) => sid === c || sid.startsWith(c + "/"));
  let processes = procs.length;
  let helper = 0;
  for (const p of procs) {
    const inHelper = underCred(p.sid) || isCred(p.argv);
    if (inHelper) helper++;
    for (const c of p.children) {
      if (traced.has(exe(c[0] ?? ""))) continue; // a git process: it has its own file
      processes++;
      if (inHelper || isCred(c)) helper++;
    }
  }
  return { processes, helperProcesses: helper };
}

/** `git fetch --dry-run origin` in `repo` with a trace, counted; `signIn` forces aihub's token on or off for this one call. */
export function probeFetch(repo: string, env: NodeJS.ProcessEnv, signIn: boolean, o: { noHelper?: boolean } = {}): FetchProbe {
  const dir = mkdtempSync(join(tmpdir(), "aihub-trace-"));
  try {
    const e: NodeJS.ProcessEnv = { ...env, GIT_TRACE2_EVENT: dir, GCM_INTERACTIVE: "never", GIT_TERMINAL_PROMPT: "0", AIHUB_GIT_SIGN_IN_WITH_AIHUB_TOKEN: signIn ? "1" : "0" };
    if (o.noHelper) {
      // the test of the token itself: no credential helper to fall back on
      const n = Number(e.GIT_CONFIG_COUNT) || 0;
      Object.assign(e, { GIT_CONFIG_COUNT: String(n + 1), [`GIT_CONFIG_KEY_${n}`]: "credential.helper", [`GIT_CONFIG_VALUE_${n}`]: "" });
    }
    const t0 = performance.now();
    const r = spawnSync("git", ["fetch", "--dry-run", "--quiet", "origin"], { cwd: repo, env: e, encoding: "utf8", timeout: 120_000 });
    const ms = Math.round(performance.now() - t0);
    const ok = !r.error && r.status === 0;
    // the last line of git's error, without the remote's URL (it may carry an organisation name)
    const err = ok ? undefined : (r.error?.message ?? (`${r.stderr ?? ""}`.split(/\r?\n/).filter(Boolean).pop() ?? `exit ${r.status}`).replace(/'?https?:\/\/[^\s']+'?/g, "origin"));
    return { ...countTrace(dir), ms, ok, ...(err ? { error: err } : {}) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const WIN_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
$r = @{}
try { $s = Get-MpComputerStatus; $r.mode = "$($s.AMRunningMode)"; $r.rt = [bool]$s.RealTimeProtectionEnabled } catch {}
$pol = 'HKLM:\\SOFTWARE\\Policies\\Microsoft\\Windows Defender'
$r.policy = (Test-Path $pol) -and ((Get-ItemProperty $pol | Get-Member -MemberType NoteProperty | Where-Object { $_.Name -notlike 'PS*' }).Count -gt 0 -or (Test-Path "$pol\\Exclusions"))
$r.refs = @(Get-Volume | Where-Object { $_.FileSystem -eq 'ReFS' -and $_.DriveType -eq 'Fixed' -and $_.DriveLetter } | ForEach-Object { "$($_.DriveLetter):\\" })
$r | ConvertTo-Json -Compress`;

function windowsFacts(): { mode?: string; rt?: boolean; policy?: boolean; refs?: string[] | string } | undefined {
  const r = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", WIN_SCRIPT], { encoding: "utf8", timeout: 30_000 });
  if (r.error || r.status !== 0) return undefined;
  try {
    return JSON.parse(String(r.stdout).trim()) as never;
  } catch {
    return undefined;
  }
}

/** The npm and pip caches, from their variables or their default places (no npm or pip process). */
export function cachePlaces(env: NodeJS.ProcessEnv): { npmCache: string; pipCache: string } {
  const local = env.LOCALAPPDATA || join(env.USERPROFILE || homedir(), "AppData", "Local");
  const win = process.platform === "win32";
  const home = env.USERPROFILE || env.HOME || homedir();
  return {
    npmCache: env.npm_config_cache || env.NPM_CONFIG_CACHE || (win ? join(local, "npm-cache") : join(home, ".npm")),
    pipCache: env.PIP_CACHE_DIR || (win ? join(local, "pip", "Cache") : join(env.XDG_CACHE_HOME || join(home, ".cache"), "pip")),
  };
}

export function gatherSpeedFacts(env: NodeJS.ProcessEnv, o: { repos: string[]; probeRepo?: string; worktrees?: string }): SpeedFacts {
  const win = process.platform === "win32";
  const w = win ? windowsFacts() : undefined;
  const cli = process.argv[1];
  const probeRepo = o.probeRepo;
  return {
    platform: process.platform,
    osBuild: win ? Number(release().split(".")[2]) || undefined : undefined,
    aihubStartMs: cli && existsSync(cli) ? timeStart(process.execPath, [cli, "--version"], 1) : undefined,
    gitStartMs: timeStart("git", ["--version"], 3),
    repo: probeRepo,
    fetch: probeRepo && hasOrigin(probeRepo) ? probeFetch(probeRepo, env, gitSignInOn(env)) : undefined,
    signIn: { on: gitSignInOn(env), tokenAtHand: !!tokenHeader(env, Date.now()), azureDevOpsOrigin: !!(probeRepo && azureDevOpsHost(probeRepo)) },
    defender: w?.mode ? { mode: w.mode, realtime: !!w.rt, managedByPolicy: !!w.policy } : undefined,
    devDrives: w?.refs ? (Array.isArray(w.refs) ? w.refs : [w.refs]) : [],
    places: {
      repos: o.repos,
      worktrees: o.worktrees,
      ...cachePlaces(env),
      aihubConfig: configHome(env),
      aihubHome: env.AIHUB_HOME || join(env.USERPROFILE || env.HOME || homedir(), ".aihub"),
    },
    home: env.USERPROFILE || env.HOME || homedir(),
    gitRepos: gitRepoFacts(o.repos),
  };
}

/** Index entries from the index file's header ("DIRC", version, count): the number of tracked files without starting git. */
function indexEntries(gitDir: string): number | undefined {
  try {
    const b = readFileSync(join(gitDir, "index")).subarray(0, 12);
    return b.toString("latin1", 0, 4) === "DIRC" ? b.readUInt32BE(8) : undefined;
  } catch {
    return undefined;
  }
}

/** `git status` twice (the first may fill caches or start FSMonitor); the faster one counts. */
export function timeStatus(repo: string): number | undefined {
  const ms: number[] = [];
  for (let i = 0; i < 2; i++) {
    const t0 = performance.now();
    const r = spawnSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8", timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });
    if (r.error || r.status !== 0) return undefined;
    ms.push(Math.round(performance.now() - t0));
  }
  return Math.min(...ms);
}

const TUNING_KEYS = "^(core\\.(fsmonitor|untrackedcache)|feature\\.manyfiles|index\\.version|fetch\\.writecommitgraph|maintenance\\.(auto|strategy))$";

export function gitRepoFacts(repos: string[]): GitRepoFacts[] {
  const registered = String(spawnSync("git", ["config", "--global", "--get-all", "maintenance.repo"], { encoding: "utf8" }).stdout ?? "")
    .split(/\r?\n/)
    .filter(Boolean)
    .map(lower);
  return repos.map((path) => {
    const where = gitFolders(path);
    const cfg = spawnSync("git", ["config", "--local", "--get-regexp", TUNING_KEYS], { cwd: path, encoding: "utf8" });
    const settings: Record<string, string> = {};
    for (const l of String(cfg.stdout ?? "").split(/\r?\n/)) {
      const m = /^(\S+)\s+(.*)$/.exec(l.trim());
      if (m) settings[m[1].toLowerCase()] = m[2];
    }
    const objects = where ? join(where.commonDir, "objects", "info") : "";
    return {
      path,
      files: where ? indexEntries(where.gitDir) : undefined,
      statusMs: timeStatus(path),
      settings,
      commitGraph: !!where && (existsSync(join(objects, "commit-graph")) || existsSync(join(objects, "commit-graphs"))),
      maintenance: registered.includes(lower(path)),
    };
  });
}

const on = (v: string | undefined) => /^(true|1|yes|on)$/i.test(v ?? "");

/**
 * Big enough for git's large-repository settings: many files, or `git status` slow beyond the start of a git process itself
 * (on a laptop where the antivirus makes every start slow, a small repository is not "large").
 */
export const bigRepo = (r: GitRepoFacts, gitStartMs = 0) => (r.files ?? 0) > LIMITS.manyFiles || (r.statusMs ?? 0) - gitStartMs > LIMITS.slowStatusMs;

/** What is off in a big repository, as one finding with its apply and undo commands (only what aihub switches on is undone). */
export function gitTuningFinding(r: GitRepoFacts, platform: NodeJS.Platform, gitStartMs?: number): Finding | undefined {
  if (!bigRepo(r, gitStartMs)) return undefined;
  const g = (args: string) => `git -C ${cmdq(r.path)} ${args}`;
  const off: string[] = [];
  const apply: string[] = [];
  const revert: string[] = [];
  const set = (key: string, label: string) => {
    if (on(r.settings[key.toLowerCase()])) return;
    off.push(label);
    apply.push(g(`config ${key} true`));
    revert.push(g(`config --unset ${key}`));
    if (key === "core.fsmonitor") revert.push(g("fsmonitor--daemon stop")); // the background process goes too
  };
  // the built-in FSMonitor exists on Windows and macOS only
  if (platform === "win32" || platform === "darwin") set("core.fsmonitor", "FSMonitor");
  set("core.untrackedCache", "untracked cache");
  set("feature.manyFiles", "index v4 (feature.manyFiles)");
  set("fetch.writeCommitGraph", "commit-graph after fetch");
  if (!r.commitGraph) {
    off.push("commit-graph");
    apply.push(g("commit-graph write --reachable")); // a cache file; it stays after undo and does no harm
  }
  if (!r.maintenance) {
    off.push("git maintenance");
    apply.push(g("maintenance register"));
    revert.push(g("maintenance unregister"));
    if (!r.settings["maintenance.auto"]) revert.push(g("config --unset maintenance.auto"));
    if (!r.settings["maintenance.strategy"]) revert.push(g("config --unset maintenance.strategy"));
  }
  if (!off.length) return undefined;
  const name = folderName(r.path);
  return {
    // the folder name alone collides for two clones named alike (the second record replaced the first); records with the
    // old id form still start with "speed:" and are undone like the rest
    id: `speed:git:${name}:${createHash("sha1").update(resolve(r.path).replace(/\\/g, "/").toLowerCase()).digest("hex").slice(0, 8)}`,
    cause: "git",
    title: `git settings for a large repository in ${name}: ${off.join(", ")}`,
    evidence: [`${r.files ?? "?"} files, git status ${r.statusMs ?? "?"} ms`],
    scope: "user",
    change: `switches on in ${name} only: ${off.join(", ")}`,
    risk: off.includes("FSMonitor") ? "FSMonitor starts one light background process (git fsmonitor--daemon) for this repository; it stops on its own" : "none",
    undo: "aihub speed fix --undo",
    apply,
    revert,
  };
}

/** The ready commands for what can be fixed (empty: nothing to do). Used by --json, for example by an installer. */
export function fixCommands(f: SpeedFacts): string[] {
  const out: string[] = [];
  const plain = signInHelps(f) || f.devDrives.length > 0 || (f.gitRepos ?? []).some((r) => !!gitTuningFinding(r, f.platform, f.gitStartMs));
  if (plain) out.push("aihub speed fix --yes");
  if (f.platform === "win32" && f.defender?.mode === "Normal" && f.defender.realtime && defenderFolders(f).length) out.push("aihub speed fix --defender --yes");
  return out;
}

// ---- advice -----------------------------------------------------------------------------------------------------

const ms = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)} s` : `${Math.round(n)} ms`);
const lower = (p: string) => win32.normalize(p).replace(/[\\/]+$/, "").toLowerCase();
const under = (p: string, root: string) => lower(p) === lower(root) || lower(p).startsWith(lower(root).replace(/\\$/, "") + "\\");
export const onDevDrive = (p: string, f: SpeedFacts) => f.devDrives.some((d) => under(p, d));

/** Paths under the home folder are shown as ~\..., so a screenshot carries no user name. */
export const shortPath = (p: string, home: string) => (under(p, home) ? "~" + resolve(p).slice(resolve(home).length) : p);

/** The git sign-in change is worth it: the credential helper starts many processes, and aihub has a token for an Azure DevOps origin. */
export const signInHelps = (f: SpeedFacts) => !f.signIn.on && (f.fetch?.helperProcesses ?? 0) > LIMITS.helperProcesses && f.signIn.tokenAtHand && f.signIn.azureDevOpsOrigin;

/** The folders `fix --defender` would exclude: aihub's repositories, worktrees, config and the npm/pip caches; never a drive, the home folder or a parent of it, never on a Dev Drive (it has its own scan mode). */
export function defenderFolders(f: SpeedFacts): string[] {
  const p = f.places;
  const all = [...p.repos, p.worktrees, p.aihubConfig, p.aihubHome, p.npmCache, p.pipCache].filter((x): x is string => !!x);
  const seen = new Set<string>();
  return all.filter((x) => {
    const k = lower(x);
    if (seen.has(k) || !safeExclusionPath(x, f.home) || onDevDrive(x, f) || !existsSync(x)) return false;
    seen.add(k);
    return true;
  });
}

export const DEV_DRIVE_HOW = "Settings > System > Storage > Advanced storage settings > Disks & volumes > Create Dev Drive (a new VHD of 50 GB or more is enough)";

const offList = (f: Finding) => f.change.replace(/^.*only: /, "");

/** One line per point: what was measured and what to do, in plain words. */
export function adviceLines(f: SpeedFacts): string[] {
  const h = (p: string) => shortPath(p, f.home);
  const out: string[] = ["aihub speed check (only reads; nothing was changed)", ""];
  const row = (name: string, value: string, advice?: string) => {
    out.push(`${name.padEnd(13)}${value}`);
    if (advice) out.push(`${" ".repeat(13)}-> ${advice}`);
  };
  const avNote = f.defender?.mode === "Normal" ? "the antivirus scans every program start" : "an antivirus scans every program start";
  if (f.aihubStartMs !== undefined) row("aihub start", ms(f.aihubStartMs), f.aihubStartMs > LIMITS.aihubStartMs ? `slow (normal < ${LIMITS.aihubStartMs} ms): ${avNote}` : undefined);
  if (f.gitStartMs !== undefined) row("git start", ms(f.gitStartMs), f.gitStartMs > LIMITS.gitStartMs ? `slow (normal < ${LIMITS.gitStartMs} ms): ${avNote}; every git call pays this` : undefined);
  if (f.fetch) {
    const fe = f.fetch;
    const value = `${fe.processes} processes${fe.helperProcesses ? `, of which ${fe.helperProcesses} for signing in (Git Credential Manager)` : ""}, ${ms(fe.ms)}${fe.ok ? "" : ` (failed: ${fe.error})`}`;
    const advice = signInHelps(f)
      ? `aihub speed fix: git signs in with aihub's own token, the Credential Manager is skipped (${fe.helperProcesses} fewer processes per fetch and push)`
      : fe.helperProcesses > LIMITS.helperProcesses && !f.signIn.on && !f.signIn.tokenAtHand
        ? "sign in to aihub first (aihub doctor shows how); then aihub speed fix can skip the Credential Manager"
        : undefined;
    row("git fetch", value, advice);
  } else row("git fetch", "not measured (no repository with origin here)", "run aihub speed check inside a clone of an Azure DevOps repository");
  for (const r of f.gitRepos ?? []) {
    const fnd = gitTuningFinding(r, f.platform, f.gitStartMs);
    const value = `${folderName(r.path)}: ${r.files ?? "?"} files, git status ${r.statusMs !== undefined ? ms(r.statusMs) : "?"}`;
    const state = fnd ? `; off: ${offList(fnd)}` : bigRepo(r, f.gitStartMs) ? "; large-repository settings on" : ": fine";
    const advice = fnd ? `aihub speed fix: switches them on in this repository${/FSMonitor/.test(fnd.change) ? " (FSMonitor runs one light background process per repository)" : ""}` : undefined;
    row("git status", value + state, advice);
  }
  row("git sign-in", f.signIn.on ? "with aihub's token (Credential Manager skipped)" : `Credential Manager${f.signIn.tokenAtHand ? " (aihub has a token: can be skipped)" : ""}`);
  if (f.platform === "win32") {
    if (!f.defender) row("antivirus", "status unknown (Defender could not be read)", "another antivirus may be in charge: ask IT for folder exclusions for your repositories");
    else if (f.defender.mode !== "Normal") row("antivirus", `another antivirus is in charge (Defender: ${f.defender.mode})`, "aihub cannot add exclusions there: ask IT for folder exclusions for your repositories");
    else {
      const n = defenderFolders(f).length;
      row(
        "antivirus",
        `Microsoft Defender, real-time ${f.defender.realtime ? "on" : "off"}${f.defender.managedByPolicy ? ", managed by IT" : ""}`,
        f.defender.realtime && n ? `aihub speed fix --defender: ${n} folder(s) out of the scan (one UAC prompt; only if your employer's policy allows it${f.defender.managedByPolicy ? ", else ask IT" : ""})` : undefined,
      );
    }
    if (f.devDrives.length) {
      const off = [...f.places.repos, ...(f.places.worktrees ? [f.places.worktrees] : [])].filter((p) => !onDevDrive(p, f));
      row("Dev Drive", f.devDrives.join(", "), off.length ? `aihub speed fix: new worktrees and the npm/pip caches go to ${f.devDrives[0]}; moving a repository is your step (the fix prints the commands)` : undefined);
    } else {
      const can = (f.osBuild ?? 0) >= 22621;
      row("Dev Drive", "none", can ? `create one yourself: ${DEV_DRIVE_HOW}${f.defender?.mode === "Normal" ? "; Defender then scans it in performance mode" : ""}` : `needs Windows 11 (build 22621 or newer; this PC: ${f.osBuild ?? "?"})`);
    }
  }
  const p = f.places;
  out.push("", "where things are:");
  for (const r of p.repos) out.push(`  repository   ${h(r)}`);
  if (p.worktrees) out.push(`  worktrees    ${h(p.worktrees)}`);
  out.push(`  npm cache    ${h(p.npmCache)}`, `  pip cache    ${h(p.pipCache)}`, `  aihub        ${h(p.aihubConfig)}, ${h(p.aihubHome)}`);
  return out;
}

// ---- the changes `fix` makes ------------------------------------------------------------------------------------

const psq = (s: string) => `'${s.replace(/'/g, "''")}'`;
const cmdq = (s: string) => `"${s}"`;

/** Defender folder exclusions as one administrator command that also checks they are there afterwards (exit 3: not taken). */
export function defenderFinding(folders: string[]): Finding {
  const list = folders.map(psq).join(",");
  return {
    id: "speed:defender-folders",
    cause: "defender",
    title: `Defender skips ${folders.length} folder(s) of aihub`,
    evidence: [],
    scope: "admin",
    change: `Microsoft Defender stops scanning only these folders: ${folders.join(", ")}`,
    risk: "Malware inside these folders is no longer caught by the real-time scan.",
    undo: "aihub speed fix --undo",
    apply: [`Add-MpPreference -ExclusionPath ${list}; $x = @((Get-MpPreference).ExclusionPath); if (@(@(${list}) | Where-Object { $x -notcontains $_ }).Count) { exit 3 }`],
    revert: [`Remove-MpPreference -ExclusionPath ${list}`],
  };
}

/** The npm and pip caches on the Dev Drive (user settings: ~/.npmrc and the user variable PIP_CACHE_DIR). */
export function cacheFindings(drive: string, f: SpeedFacts): Finding[] {
  const out: Finding[] = [];
  const base = (id: string, what: string, apply: string[], revert: string[]): Finding => ({ id, cause: "git", title: what, evidence: [], scope: "user", change: what, risk: "none: the old cache stays where it is until you delete it", undo: "aihub speed fix --undo", apply, revert });
  if (!onDevDrive(f.places.npmCache, f)) {
    const to = join(drive, "caches", "npm");
    out.push(base("speed:npm-cache", `npm cache -> ${to}`, [`npm config set cache ${cmdq(to)} --location=user`], ["npm config delete cache --location=user"]));
  }
  if (!onDevDrive(f.places.pipCache, f)) {
    const to = join(drive, "caches", "pip");
    out.push(base("speed:pip-cache", `pip cache -> ${to}`, [`setx PIP_CACHE_DIR ${cmdq(to)}`], ["reg delete HKCU\\Environment /v PIP_CACHE_DIR /f"]));
  }
  return out;
}

/** What the user runs to move a repository to the Dev Drive (aihub never moves a repository itself). */
export function moveCommands(repo: string, drive: string): string[] {
  const to = join(drive, "src", folderName(repo));
  return [`robocopy ${cmdq(repo)} ${cmdq(to)} /E /MOVE /NFL /NDL`, `git -C ${cmdq(to)} worktree repair`];
}

export { resetGitSignIn };
