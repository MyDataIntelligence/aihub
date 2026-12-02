import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gitFolders } from "./aihubDir.js";
import { spawnSync } from "./proc.js";
import { loadTeam } from "./team.js";

/**
 * Lighter clones: a new clone aihub makes (`repos clone`, a clone outside a repository, the clones of a set or story, the
 * temporary clone of a cross-repo step) is a partial clone, `git clone --filter=blob:none`: all commits and folders, but only
 * the file contents of the version that is checked out. An older version of a file comes from the server the first time a
 * command needs it. Existing clones are never changed.
 *
 * Off for a team with `clones.fetchOldFileVersionsOnlyWhenNeeded: false` in team.yaml.
 *
 * Git fetches a missing file version one at a time in some commands (`git blame`, `git show <rev>:<file>` in a loop): measured on a
 * file with 80 versions, `git blame` started 73 fetches and 376 git processes (and on Azure DevOps each fetch also starts the
 * credential manager). Where aihub reads old versions itself it first fetches all missing ones in ONE fetch
 * (`fetchMissingFileVersions`).
 */
export const PARTIAL_CLONE_KEY = "clones.fetchOldFileVersionsOnlyWhenNeeded";

/** The clone options for a new clone made from `dir` (a folder in or outside a repository): the filter, unless the team switched it off. */
export function newCloneOptions(dir: string): string[] {
  const root = gitFolders(dir)?.root ?? dir;
  const on = (loadTeam(root).clones as { fetchOldFileVersionsOnlyWhenNeeded?: unknown } | undefined)?.fetchOldFileVersionsOnlyWhenNeeded;
  return on === false ? [] : ["--filter=blob:none"];
}

/** True when `dir` is in a partial clone (its config has a promisor remote); read from the file, no git process. */
export function isPartialClone(dir: string): boolean {
  const where = gitFolders(dir);
  if (!where) return false;
  try {
    return /^\s*(promisor\s*=\s*true|partialclonefilter\s*=)/im.test(readFileSync(join(where.commonDir, "config"), "utf8"));
  } catch {
    return false;
  }
}

const run = (dir: string, args: string[], input?: string) => spawnSync("git", args, { cwd: dir, encoding: "utf8", input, maxBuffer: 64 * 1024 * 1024 });

/**
 * Fetches the missing file versions among `objects` (object ids or `<rev>:<path>`) in ONE fetch, so the command after it does
 * not fetch them one by one. Does nothing outside a partial clone or when nothing is missing; a failure is left to git (the
 * command then fetches as before). Returns how many were fetched.
 */
export function fetchMissingFileVersions(dir: string, objects: string[]): number {
  if (!objects.length || !isPartialClone(dir)) return 0;
  // --missing=print lists a missing object as "?<id>" and never fetches it
  const list = run(dir, ["rev-list", "--objects", "--no-object-names", "--no-walk", "--missing=print", "--stdin"], `${objects.join("\n")}\n`);
  if (list.status !== 0) return 0;
  const missing = [...new Set(String(list.stdout).split(/\r?\n/).filter((l) => l.startsWith("?")).map((l) => l.slice(1)))];
  if (!missing.length) return 0;
  // the same fetch git itself runs for a missing object, with all of them at once
  const f = run(dir, ["-c", "fetch.negotiationAlgorithm=noop", "fetch", "origin", "--no-tags", "--no-write-fetch-head", "--recurse-submodules=no", "--filter=blob:none", "--stdin"], `${missing.join("\n")}\n`);
  return f.status === 0 ? missing.length : 0;
}

/** Before `git blame <rev> -- <path>`: every version of the file in the history of `rev`, fetched in one go. */
export function fetchFileHistory(dir: string, rev: string, path: string): number {
  if (!isPartialClone(dir)) return 0;
  const raw = run(dir, ["log", "--format=", "--raw", "--no-abbrev", "--no-renames", rev, "--", path]);
  if (raw.status !== 0) return 0;
  const ids = String(raw.stdout)
    .split(/\r?\n/)
    .flatMap((l) => (l.startsWith(":") ? l.split(/\s+/).slice(2, 4) : []))
    .filter((id) => /^[0-9a-f]{40,64}$/.test(id) && !/^0+$/.test(id));
  return fetchMissingFileVersions(dir, ids);
}
