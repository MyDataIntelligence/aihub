import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "../lib/args.js";
import type { Ctx } from "../lib/context.js";
import { AihubError } from "../lib/errors.js";
import { setFolderOf } from "../lib/e2e/state.js";
import { readSetFile, TASK_FILE } from "../lib/setFile.js";

/**
 * aihub task show [--folder <set>] [--json]: the free task of a set (a set without a story): its id, title and instructions
 * (`.aihub-task.md` in the set folder). The agent carries it out as its task; the board of the task is `--board <task id>`.
 */
export async function run(argv: string[], ctx: Ctx): Promise<void> {
  const [sub, ...rest] = argv;
  if (sub !== "show") throw new AihubError("usage: aihub task show [--folder <set>] [--json]");
  const v = parse(rest, { folder: { type: "string" }, json: { type: "boolean" } }).values;
  const folder = setFolderOf(v.folder ?? ctx.cwd);
  const top = folder ? readSetFile(folder)?.top : undefined;
  if (!folder || !top?.task) throw new AihubError("this is not the folder of a free task's set (open one with aihub worktree open --new-set --title \"...\")");
  let text = "";
  try {
    text = readFileSync(join(folder, TASK_FILE), "utf8").replace(/^\uFEFF/, "").trim();
  } catch {
    text = `# ${top.task.title}`;
  }
  const board = top.task.id;
  if (v.json) return void ctx.out(JSON.stringify({ id: top.task.id, title: top.task.title, folder, board, instructions: text, repos: top.repos.map((r) => ({ name: r.name, path: r.path })) }));
  ctx.out(`${text}\n\nset: ${folder}\nrepositories: ${top.repos.map((r) => `${r.name} (${r.path})`).join(", ")}\nboard (subagents): aihub jobs add --board ${board} ...; wait: aihub wait --board ${board}`);
}
