import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { Ctx } from "../lib/context.js";
import { readUserSettings, writeUserSetting } from "../lib/configHome.js";
import { AihubError } from "../lib/errors.js";
import { repoRoot } from "../lib/git.js";
import { SETTING as SIGN_IN } from "../lib/gitSignIn.js";
import { gitDirFor, isClone, worktreesFromFiles } from "../lib/machineScan.js";
import { applyFinding, readApplied, recordFile, undoApplied, type Runner } from "../lib/perfApply.js";
import { worktreeRootOf } from "../lib/repoSet.js";
import { findSet } from "../lib/setInfo.js";
import { adviceLines, cacheFindings, defenderFinding, defenderFolders, fixCommands, gatherSpeedFacts, gitTuningFinding, moveCommands, onDevDrive, probeFetch, resetGitSignIn, shortPath, signInHelps, timeStatus, type FetchProbe, type SpeedFacts } from "../lib/speed.js";
import { loadTeam } from "../lib/team.js";

/** Test hooks: measured facts, the fetch probe and the command runner (default: the real ones). */
export interface SpeedHooks {
  facts?: () => SpeedFacts;
  probe?: (repo: string, signIn: boolean, noHelper: boolean) => FetchProbe;
  run?: Runner;
  /** `git status` timed in a repository after the git settings changed. */
  statusMs?: (repo: string) => number | undefined;
}

const WORKTREES = "worktreesFolder";
const SETTINGS_ID = "speed:settings";

type Opts = { json?: boolean; repo?: string; yes?: boolean; defender?: boolean; undo?: boolean; "dry-run"?: boolean };

export async function run(argv: string[], ctx: Ctx): Promise<void> {
  const sub = argv[0];
  if (sub !== "check" && sub !== "fix") throw new AihubError("usage: aihub speed check [--json] [--repo <path>] | aihub speed fix [--yes] [--defender] [--undo]");
  let v: Opts;
  try {
    v = parseArgs({ args: argv.slice(1), options: { json: { type: "boolean" }, repo: { type: "string" }, yes: { type: "boolean" }, defender: { type: "boolean" }, undo: { type: "boolean" }, "dry-run": { type: "boolean" } } }).values;
  } catch (e) {
    throw new AihubError((e as Error).message);
  }
  const hooks = (ctx as Ctx & { speed?: SpeedHooks }).speed ?? {};
  if (sub === "fix" && v.undo) return undo(ctx, hooks, !(v.yes && !v["dry-run"]));
  const facts = hooks.facts ? hooks.facts() : measure(ctx, v.repo);
  if (sub === "check") {
    if (v.json) ctx.out(JSON.stringify({ ...facts, home: undefined, signInHelps: signInHelps(facts), defenderFolders: defenderFolders(facts), fixes: fixCommands(facts) }));
    else for (const l of adviceLines(facts)) ctx.out(l);
    // a repository with Sonar comments: the IDE extension catches them before the PR (advice only)
    if (!v.json && facts.repo) {
      const tip = (await import("../lib/sonar.js")).sonarIdeAdvice(facts.repo, loadTeam(facts.repo), ctx.env);
      if (tip) {
        ctx.out("");
        ctx.out(tip);
      }
    }
    return;
  }
  return fix(ctx, hooks, facts, v);
}

/** This repository and the other repositories of its worktree set; the worktree folder of this PC or the team. */
function measure(ctx: Ctx, repo?: string): SpeedFacts {
  let root: string | undefined;
  try {
    root = repoRoot(repo ?? ctx.cwd);
  } catch {
    root = undefined;
  }
  if (root) root = resolve(root); // git answers with forward slashes on Windows
  const repos = root ? [root, ...(findSet(root)?.repos.map((r) => resolve(r.path)) ?? [])] : [];
  let worktrees: string | undefined;
  try {
    worktrees = worktreeRootOf(root ? loadTeam(root) : {}, root, ctx.env);
  } catch {
    worktrees = undefined;
  }
  return gatherSpeedFacts(ctx.env, { repos: [...new Set(repos)], probeRepo: root, worktrees });
}

const fmt = (p: FetchProbe) => `${p.processes} processes (${p.helperProcesses} for signing in), ${p.ms} ms${p.ok ? "" : `, failed: ${p.error}`}`;

function recordSettings(ctx: Ctx, keys: Record<string, unknown>) {
  // aihub remembers what it set itself; --undo puts back exactly that (the old values)
  const now = new Date((ctx.now ?? Date.now)()).toISOString();
  const prev = readApplied(ctx.env).find((a) => a.id === SETTINGS_ID);
  const before: Record<string, unknown> = prev ? (JSON.parse(prev.revert[0] ?? "{}") as Record<string, unknown>) : {};
  const cur = readUserSettings(ctx.env);
  for (const k of Object.keys(keys)) if (!(k in before)) before[k] = cur[k] ?? null;
  const rest = readApplied(ctx.env).filter((a) => a.id !== SETTINGS_ID);
  const entry = { id: SETTINGS_ID, title: "aihub settings", scope: "user" as const, at: now, apply: [JSON.stringify(keys)], revert: [JSON.stringify(before)] };
  // written through applyFinding's record file format, without running anything
  writeRecord(ctx, [...rest, entry]);
}

function writeRecord(ctx: Ctx, applied: ReturnType<typeof readApplied>) {
  writeUserSettingFile(recordFile(ctx.env), JSON.stringify({ applied }, null, 2));
}

async function fix(ctx: Ctx, hooks: SpeedHooks, f: SpeedFacts, v: Opts): Promise<void> {
  const doIt = !!v.yes && !v["dry-run"];
  const probe = hooks.probe ?? ((repo: string, signIn: boolean, noHelper: boolean) => probeFetch(repo, ctx.env, signIn, { noHelper }));
  const plan: string[] = [];
  const h = (p: string) => shortPath(p, f.home);

  // 1. git signs in with aihub's token (P1b)
  const signIn = signInHelps(f) && !!f.repo;
  if (signIn) plan.push(`git signs in with aihub's own token (setting ${SIGN_IN}); the Credential Manager is skipped: now ${f.fetch!.helperProcesses} of ${f.fetch!.processes} processes per fetch are for signing in. aihub tests it first and switches it back off when git cannot sign in.`);

  // 2. Dev Drive: new worktrees and the caches there; repositories are moved by the user
  const drive = f.devDrives[0];
  const caches = drive ? cacheFindings(drive, f) : [];
  const wtTarget = drive && !(f.places.worktrees && onDevDrive(f.places.worktrees, f)) ? `${drive}worktrees` : undefined;
  if (wtTarget) plan.push(`new worktrees go to ${wtTarget} (setting ${WORKTREES}; existing worktrees stay where they are)`);
  for (const c of caches) plan.push(`${c.change} (${c.apply.join("; ")})`);

  // 3. git's own settings for large repositories (FSMonitor, untracked cache, index v4, commit-graph, maintenance)
  const tuning = (f.gitRepos ?? []).flatMap((r) => {
    const x = gitTuningFinding(r, f.platform, f.gitStartMs);
    return x ? [{ repo: r, finding: x }] : [];
  });
  for (const t of tuning) plan.push(`${t.finding.change} (${t.finding.evidence[0]})${/FSMonitor/.test(t.finding.change) ? "; FSMonitor starts one light background process for this repository" : ""}`);

  // 4. Defender folders: only with --defender, one UAC prompt
  const folders = v.defender ? defenderFolders(f) : [];
  let defenderNote: string | undefined;
  if (v.defender) {
    if (f.platform !== "win32") defenderNote = "Defender exclusions are only for Windows";
    else if (!f.defender || f.defender.mode !== "Normal") defenderNote = `Microsoft Defender is not the antivirus in charge here (${f.defender?.mode ?? "status unknown"}): aihub cannot add exclusions; ask IT for folder exclusions for your repositories`;
    else if (!folders.length) defenderNote = "no folder to exclude (all are on a Dev Drive, too broad, or missing)";
    else plan.push(`Microsoft Defender skips these folders (one UAC prompt; folders only, never programs or file types):\n${folders.map((p) => `      ${p}`).join("\n")}\n    WARNING: malware inside them is no longer caught. Only do this if your employer's security policy allows it.`);
  }

  if (!plan.length) {
    ctx.out(defenderNote ?? "nothing for aihub to change here; aihub speed check shows what was measured");
    if (drive) printMoves(ctx, f, drive);
    else if (f.platform === "win32") ctx.out(`no Dev Drive: make one yourself if you want one (aihub speed check says how)`);
    return;
  }
  if (!doIt) {
    ctx.out("aihub speed fix would change (nothing changed yet):");
    for (const p of plan) ctx.out(`  - ${p}`);
    if (defenderNote) ctx.out(`  (not: ${defenderNote})`);
    if (!v.defender && f.platform === "win32" && f.defender?.mode === "Normal" && defenderFolders(f).length) ctx.out("  (Defender folder exclusions only with --defender)");
    ctx.out(`ask the user once; then: aihub speed fix --yes${v.defender ? " --defender" : ""}   (undo all of it: aihub speed fix --undo --yes)`);
    if (drive) printMoves(ctx, f, drive);
    return;
  }

  const run = hooks.run;
  // 1
  if (signIn) {
    const repo = f.repo!;
    const test = probe(repo, true, true); // the token alone, without the helper to fall back on
    if (!test.ok) ctx.out(`git sign-in with aihub's token: not switched on, Azure DevOps refused the token (${test.error}). Sign in again (aihub doctor), then run aihub speed fix again.`);
    else {
      recordSettings(ctx, { [SIGN_IN]: true });
      writeUserSetting(ctx.env, SIGN_IN, true);
      resetGitSignIn();
      const after = probe(repo, true, false);
      if (!after.ok) {
        writeUserSetting(ctx.env, SIGN_IN, false);
        resetGitSignIn();
        ctx.out(`git sign-in with aihub's token: switched back off, the fetch failed with it (${after.error})`);
      } else ctx.out(`git sign-in with aihub's token: on. git fetch before: ${fmt(f.fetch!)}; now: ${fmt(after)}`);
    }
  }
  // 2
  if (wtTarget) {
    recordSettings(ctx, { [WORKTREES]: wtTarget });
    writeUserSetting(ctx.env, WORKTREES, wtTarget);
    ctx.out(`new worktrees: ${wtTarget}`);
  }
  // one cache that cannot move does not stop the git settings and Defender steps below
  for (const c of caches) {
    try {
      for (const l of applyFinding(ctx.env, c, { run })) ctx.out(l);
    } catch (e) {
      ctx.out(`${c.title}: stopped (${(e as Error).message.split("\n")[0]})`);
    }
  }
  // 3
  for (const t of tuning) {
    try {
      applyFinding(ctx.env, t.finding, { run });
    } catch (e) {
      ctx.out(`git settings in ${t.repo.path}: stopped (${(e as Error).message.split("\n")[0]})`);
      continue;
    }
    const after = (hooks.statusMs ?? timeStatus)(t.repo.path);
    ctx.out(`${t.finding.change}. git status before: ${t.repo.statusMs ?? "?"} ms; now: ${after ?? "?"} ms`);
  }
  // 4
  if (folders.length) {
    try {
      for (const l of applyFinding(ctx.env, defenderFinding(folders), { run, elevate: true })) ctx.out(l);
      ctx.out(`Defender: ${folders.length} folder(s) excluded and checked with Get-MpPreference`);
    } catch (e) {
      const m = (e as Error).message;
      if (/exit code 3/.test(m)) ctx.out(`Defender: the exclusions did not take: Defender is managed centrally. Ask IT to exclude these folders: ${folders.map(h).join(", ")}`);
      else ctx.out(`Defender: not changed (${m.split("\n")[0]}). Was the UAC prompt cancelled? Run aihub speed fix --defender --yes again, or ask IT.`);
    }
  }
  if (drive) printMoves(ctx, f, drive);
}

function printMoves(ctx: Ctx, f: SpeedFacts, drive: string) {
  const off = f.places.repos.filter((r) => !onDevDrive(r, f) && isClone(r)); // a clone moves; its worktrees follow with repair
  if (!off.length) return;
  ctx.out(`to move a repository to ${drive} yourself (close VS Code on it first; aihub never moves it):`);
  for (const r of off) {
    const wts = worktreesFromFiles(gitDirFor(r) ?? "").map((w) => `"${w.path}"`);
    const [copy, repair] = moveCommands(r, drive);
    ctx.out(`  ${copy}`);
    ctx.out(`  ${repair}${wts.length ? " " + wts.join(" ") : ""}`);
  }
}

/** Puts back everything `speed fix` changed: the settings to their old values, the caches, the Defender folders (one UAC prompt). */
function undo(ctx: Ctx, hooks: SpeedHooks, planOnly: boolean): void {
  const mine = readApplied(ctx.env).filter((a) => a.id.startsWith("speed:"));
  if (!mine.length) {
    ctx.out("aihub speed fix changed nothing that is still in place");
    return;
  }
  if (planOnly) {
    ctx.out("aihub speed fix --undo would put back:");
    for (const a of mine) ctx.out(`  - ${a.id === SETTINGS_ID ? `aihub settings ${Object.keys(JSON.parse(a.revert[0])).join(", ")}` : a.revert.join("; ")}${a.scope === "admin" ? " (one UAC prompt)" : ""}`);
    ctx.out("then: aihub speed fix --undo --yes");
    return;
  }
  for (const a of mine) {
    if (a.id === SETTINGS_ID) {
      for (const [k, old] of Object.entries(JSON.parse(a.revert[0]) as Record<string, unknown>)) writeUserSetting(ctx.env, k, old === null ? undefined : old);
      resetGitSignIn();
      writeRecord(ctx, readApplied(ctx.env).filter((x) => x.id !== SETTINGS_ID));
      ctx.out(`aihub settings put back: ${Object.keys(JSON.parse(a.revert[0])).join(", ")}`);
      continue;
    }
    // one change that cannot be put back does not keep the others in place; it stays recorded for the next --undo
    try {
      for (const l of undoApplied(ctx.env, a.id, { run: hooks.run, elevate: a.scope === "admin" })) ctx.out(l);
    } catch (e) {
      ctx.out(`${a.title}: not put back (${(e as Error).message.split("\n")[0]}); it stays recorded, aihub speed fix --undo --yes tries again`);
    }
  }
}

function writeUserSettingFile(file: string, text: string) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text, "utf8");
}
