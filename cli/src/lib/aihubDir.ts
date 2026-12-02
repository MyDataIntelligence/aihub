import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { git } from "./git.js";
import { gitFolders } from "./gitFiles.js";

/** `<git common dir>/aihub`: local state that is never committed (notes, watches, event log). Shared by all worktrees. */
const knownCommon = new Map<string, string>();

/** A caller that already asked git for the common dir (aihub status) saves the extra git call. */
export function rememberCommonDir(root: string, commonDir: string): void {
  knownCommon.set(root, commonDir);
}

export function aihubDir(root: string, ...parts: string[]): string {
  let common = knownCommon.get(root);
  if (common === undefined) {
    common = resolve(root, gitFolders(root)?.commonDir ?? git(root, ["rev-parse", "--git-common-dir"]).trim());
    knownCommon.set(root, common);
  }
  return join(common, "aihub", ...parts);
}

export { gitFolders, headBranch, type GitFolders } from "./gitFiles.js";

export function ensureDir(dir: string): string {
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Above this many characters a command's answer is a summary plus the file that holds all of it (it stays in the agent's context otherwise). */
export const LONG_OUTPUT = 4000;

/**
 * The whole text of a long answer in `<git common dir>/aihub/output/<name>` (outside a repository: the temp folder), so the
 * agent reads or searches only the part it needs. Returns the path, or "" when nothing could be written.
 */
export function saveOutput(cwd: string, name: string, text: string): string {
  let dir: string;
  try {
    dir = aihubDir(cwd, "output");
  } catch {
    dir = join(tmpdir(), "aihub-output");
  }
  try {
    const file = join(ensureDir(dir), name);
    writeFileSync(file, text, "utf8");
    return file;
  } catch {
    return "";
  }
}
