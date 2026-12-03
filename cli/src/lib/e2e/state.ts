import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { configHome } from "../configHome.js";
import type { Ctx } from "../context.js";
import { AihubError } from "../errors.js";
import { renameInPlace, withFileLock } from "../fileLock.js";
import { gitCommonDir } from "../storyWorktrees.js";
import { readSetFile } from "../setFile.js";
import { scanThisPc } from "../machineFolders.js";

/**
 * Where the test status of the criteria and the progress of a run are kept for one story: in the story's set folder
 * (next to the set file) when the work runs in a set, else in the repository's `.git/aihub/` (shared by its worktrees,
 * never committed), else in the user's config folder. Plain JSON files, so the bar can watch one of them.
 */

const SET_FILES = [".aihub-set.json", ".worktree-set.json"];

/** The set folder that holds `dir` (the folder itself or a parent), if any. No git process. */
export function setFolderOf(dir: string): string | undefined {
  let d = resolve(dir);
  for (let i = 0; i < 6; i++) {
    if (SET_FILES.some((f) => existsSync(join(d, f)))) return d;
    const up = dirname(d);
    if (up === d) break;
    d = up;
  }
  return undefined;
}

export type StateKind = "criteria" | "run";

/** A miss in the cached scan walks again only when that scan is older than this (a set made a moment ago is not in it yet). */
const MISS_RESCAN_MS = 30_000;
/** Answers of this process, valid while the scan cache file is unchanged (a walk or forgetScan rewrites it). */
const storySets = new Map<string, { stamp: number; folder: string | undefined }>();
const cacheStamp = (env: NodeJS.ProcessEnv): number => {
  try {
    return statSync(join(configHome(env), "scan-cache.json")).mtimeMs;
  } catch {
    return -1;
  }
};

/** The set of this story: the set this runs in when it is the story's, else the story's set on this PC (cached scan). */
export function storySetFolder(ctx: Ctx, id: number): string | undefined {
  const here = setFolderOf(ctx.cwd);
  if (here && readSetFile(here)?.top.story === id) return here;
  const key = `${configHome(ctx.env)}|${resolve(ctx.cwd)}|${id}`;
  const memo = storySets.get(key);
  if (memo && memo.stamp === cacheStamp(ctx.env)) return memo.folder;
  const now = (ctx.now ?? Date.now)();
  let folders: string[] = [];
  const find = (ttlMs?: number) => {
    const scan = scanThisPc(ctx.env, ctx.cwd, { now, ...(ttlMs !== undefined ? { ttlMs } : {}) });
    folders = scan.folders;
    return scan.sets.find((x) => x.story === id && x.repos.some((r) => r.exists))?.folder;
  };
  let folder: string | undefined;
  try {
    // the cached scan first; on a miss walk again, but only when that scan is older than MISS_RESCAN_MS: a story worked in a
    // plain clone is always a miss, and the jobs, heartbeat and goal commands ask this often. A set made since (by another
    // window, without forgetScan) is found by its folder name: a look at the top two levels, no walk
    folder = find() ?? find(MISS_RESCAN_MS) ?? newSetByName(folders, id);
  } catch {
    return undefined;
  }
  // a miss is not remembered: the set may appear any moment
  if (folder) storySets.set(key, { stamp: cacheStamp(ctx.env), folder });
  return folder;
}

/** A set folder of story `id` (`<id>-<slug>` or `story-<id>`) at most two levels below one of `folders`. Directory listings only. */
function newSetByName(folders: string[], id: number): string | undefined {
  const named = new RegExp(`^(?:story-)?${id}(?:-|$)`);
  const isSet = (d: string) => {
    const f = readSetFile(d);
    return !!f && [f.top, ...(f.top.others ?? [])].some((m) => m.story === id && m.repos.some((r) => existsSync(r.path)));
  };
  const dirs = (d: string) => {
    try {
      return readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules").map((e) => e.name);
    } catch {
      return [];
    }
  };
  for (const root of folders) {
    for (const a of dirs(root)) {
      if (named.test(a) && isSet(join(root, a))) return join(root, a);
      // one level deeper: <root>/worktrees/<id>-<slug> (one listing per child of a root, never a walk)
      if (named.test(a)) continue;
      for (const b of dirs(join(root, a))) if (named.test(b) && isSet(join(root, a, b))) return join(root, a, b);
    }
  }
  return undefined;
}

export function stateFile(ctx: Ctx, id: number, kind: StateKind, setFolder?: string): string {
  // the same file from every window: the story's set folder first, so the bar of another window reads what the agent wrote
  const set = setFolder ?? storySetFolder(ctx, id);
  if (set) return join(set, `.aihub-${kind}-${id}.json`);
  const common = gitCommonDir(ctx.cwd);
  if (common) return join(common, "aihub", `${kind}-${id}.json`);
  return join(configHome(ctx.env), "stories", `${kind}-${id}.json`);
}

export function readState<T>(file: string, empty: T): T {
  try {
    return { ...empty, ...(JSON.parse(readFileSync(file, "utf8").replace(/^﻿/, "")) as T) };
  } catch {
    return empty;
  }
}

/**
 * One read-change-write of a state file at a time, across processes (the CLI of every agent and the opencode plugin, which
 * takes the same `<file>.lock`): read the file inside `fn`, so what is written starts from the newest version.
 */
export function withStateLock<T>(file: string, fn: () => T): T {
  return withFileLock(`${file}.lock`, basename(file), fn);
}

function revOnDisk(file: string): number {
  try {
    return Number((JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as { rev?: unknown }).rev ?? 0) || 0;
  } catch {
    return 0;
  }
}

/**
 * Writes a state file with the next `rev`. `data.rev` is the rev it was read at: when the file has another rev now, another
 * writer came in between and nothing is written (no "the last one wins"); read it again, inside withStateLock. Returns the new rev.
 */
export function writeState(file: string, data: unknown): number {
  return withStateLock(file, () => {
    const disk = revOnDisk(file);
    const read = Number((data as { rev?: unknown }).rev ?? 0) || 0;
    if (read !== disk) throw new AihubError(`${basename(file)} changed since it was read (rev ${read}, now rev ${disk}); nothing was written: run the same command again`);
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ ...(data as object), rev: disk + 1 }, null, 2) + "\n", "utf8");
    renameInPlace(tmp, file);
    return disk + 1;
  });
}

// ---- test status per criterion ---------------------------------------------------------------------------------------

export type Result = "pass" | "fail" | "notrun";

export interface Record_ {
  n: number;
  text: string;
  result: Result;
  evidence?: string;
  reason?: string;
  at: string;
}

export interface CriteriaState {
  schema: 1;
  id: number;
  /** raised by every write (writeState) */
  rev?: number;
  /** criterion key (criterionKey of its text) -> the last recorded result */
  records: Record<string, Record_>;
}

// ---- progress of a run -----------------------------------------------------------------------------------------------

export interface RunState {
  schema: 1;
  id: number;
  /** raised by every write, by the CLI (writeState) and the opencode plugin alike */
  rev?: number;
  running: boolean;
  step: number;
  total: number;
  label: string;
  steps: string[];
  updatedAt: string;
  action?: string;
  /** the options of the run (planFirst, fabric, setActive; draft/anyway for story-pr), read by `prompt render` */
  options?: Record<string, boolean>;
  /** the user pressed Stop */
  stopped?: boolean;
  /** the agent waits for the user (set by the agent at a plan stop or before a question; cleared when the run goes on) */
  waiting?: boolean;
  /** what it waits for: the plan to approve, an answer, or an approval of an action */
  waitingFor?: "plan" | "input" | "approval";
  /** the plan file the agent wrote, when it waits for the plan */
  planFile?: string;
  /** who set the waiting: "opencode" (a permission prompt or question) or "idle" (the turn ended); absent when the agent wrote it */
  waitingBy?: string;
  /** the agent's session stopped on an error (a TLS or network error of the model, ...): a short reason */
  error?: string;
  /** the opencode session of the run, so the bar can answer in it (`aihub story answer`) */
  session?: string;
  /** when each step started, and how long the run waited for the user inside it: where the time of a story goes */
  times?: { step: number; label: string; startedAt: string; waitedMs?: number }[];
  /** when the run ended (--done) */
  endedAt?: string;
  /** what the agent asks while it waits for input: the bar shows it and answers with `aihub story answer` */
  question?: { text: string; choices?: { label: string; description?: string }[]; kind: "question" | "permission" | "chat" };
}
