import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { configHome } from "./configHome.js";
import { headBranchOf, remoteOfFolder } from "./machineScan.js";

/**
 * Another chat on the same branch of the same repository (another clone or worktree of it on this PC, or another chat in this
 * folder): read from the agent status files the opencode plugin keeps per folder (`<config home>/sessions/<key>.agent.json`) and
 * from the git files of those folders. No git process, no network. For one line in `aihub status` and before `aihub commit`, so
 * two chats do not commit to one PR branch from two copies without knowing it (analysis 1-12: three chats on one PR branch).
 */
export interface OtherChat {
  directory: string;
  session?: string;
  state: string;
  minutes: number;
}

/** A chat counts as active this long after its last change, and while it works or waits up to ACTIVE_WORKING_MS. */
export const ACTIVE_MS = 60 * 60_000;
export const ACTIVE_WORKING_MS = 12 * 60 * 60_000;
/** A chat status file this old belongs to a chat nobody uses any more: it is removed. */
export const STALE_STATUS_MS = 30 * 24 * 60 * 60_000;

/** The folder holding `.git` (a clone or a linked worktree) at or above `dir`, at most 8 levels up. */
export function repoRootOf(dir: string): string | undefined {
  let d = resolve(dir);
  for (let i = 0; i < 8; i++) {
    if (existsSync(join(d, ".git"))) return d;
    const up = dirname(d);
    if (up === d) return undefined;
    d = up;
  }
  return undefined;
}

const key = (p: string) => resolve(p).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
const sameRemote = (a: string, b: string) => a.replace(/\.git$/i, "").replace(/\/+$/, "").toLowerCase() === b.replace(/\.git$/i, "").replace(/\/+$/, "").toLowerCase();

interface StatusFile {
  directory?: string;
  session?: string;
  state?: string;
  updatedAt?: string;
  children?: { state?: string; session?: string }[];
}

/** The other active chats on the branch checked out in `cwd`; [] outside a repository, on a detached HEAD or without status files. */
export function otherChatsOnBranch(env: NodeJS.ProcessEnv, cwd: string, nowMs: number): OtherChat[] {
  const root = repoRootOf(cwd);
  if (!root) return [];
  const branch = headBranchOf(root);
  const remote = remoteOfFolder(root);
  if (!branch || !remote) return [];
  const dir = join(configHome(env), "sessions");
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".agent.json"));
  } catch {
    return [];
  }
  const own = env.OPENCODE_SESSION_ID || "";
  const out: OtherChat[] = [];
  for (const n of names) {
    // the opencode plugin leaves one file per folder ever used: an old one is not opened (and after STALE_STATUS_MS removed)
    try {
      const age = nowMs - statSync(join(dir, n)).mtimeMs;
      if (age > STALE_STATUS_MS) rmSync(join(dir, n), { force: true });
      if (age > ACTIVE_WORKING_MS) continue;
    } catch {
      continue;
    }
    let s: StatusFile;
    try {
      s = JSON.parse(readFileSync(join(dir, n), "utf8").replace(/^﻿/, "")) as StatusFile;
    } catch {
      continue;
    }
    if (!s.directory || !s.state) continue;
    const at = Date.parse(s.updatedAt ?? "");
    if (!Number.isFinite(at)) continue;
    const busy = s.state === "working" || s.state === "waiting" || (s.children ?? []).some((k) => k.state === "running" || k.state === "waiting");
    if (nowMs - at > (busy ? ACTIVE_WORKING_MS : ACTIVE_MS)) continue;
    if (own && s.session === own) continue; // this chat itself
    // the orchestrator of this subagent (and so its other subagents): one piece of work, not another chat
    if (own && (s.children ?? []).some((k) => k.session === own)) continue;
    const other = repoRootOf(s.directory);
    if (!other) continue;
    // the same folder is this chat, unless opencode told us which chat we are and it is another one
    if (key(other) === key(root) && (!own || !s.session)) continue;
    if (headBranchOf(other) !== branch) continue;
    const r = remoteOfFolder(other);
    if (!r || !sameRemote(r, remote)) continue;
    out.push({ directory: other, ...(s.session ? { session: s.session } : {}), state: s.state, minutes: Math.max(0, Math.round((nowMs - at) / 60_000)) });
  }
  return out.sort((a, b) => a.minutes - b.minutes);
}

/** One line for the agent and the user, or "" when no other chat works on this branch. */
export function otherChatsLine(env: NodeJS.ProcessEnv, cwd: string, nowMs: number): string {
  const list = otherChatsOnBranch(env, cwd, nowMs);
  if (!list.length) return "";
  const root = repoRootOf(cwd)!;
  const branch = headBranchOf(root);
  const where = list.slice(0, 3).map((c) => `${key(c.directory) === key(root) ? "this folder" : c.directory} (${c.state}, ${c.minutes} min ago)`).join("; ");
  return `note: another chat works on ${branch} too: ${where}. Fetch and look at its commits before you commit or push; two copies on one branch make "ahead 1, behind 1".`;
}
