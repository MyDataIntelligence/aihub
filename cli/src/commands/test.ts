import { parse } from "../lib/args.js";
import type { Ctx } from "../lib/context.js";
import { AihubError } from "../lib/errors.js";
import { repoRoot } from "../lib/git.js";
import { gitFolders } from "../lib/aihubDir.js";
import { testChanged } from "../lib/testChanged.js";

export const TEST_USAGE =
  "aihub test changed [--base <branch>] [--branch] [--wide] [--run [--criterion <n>] [--all] [--foreground]] [--json] | status [--json]\n" +
  "    Lists the tests that belong to the files this branch changed (vs the merge base with the target) and with --run runs only those. Python with pytest: only the test functions that touch the changed functions (file::test); a change at module level keeps the whole file. Only what changed since the last green run here; the whole branch: --branch. Whole test files: --wide. Ruff (check, format check) on the changed Python files where the repository uses Ruff.\n" +
  "    A branch with another feature's commits: only this work's own changes count. Not run: a selection of more than half of the suite (--all only when the user asks), or the same work that passed already.\n" +
  "    A run that took longer than 90 s here last time starts in the background (output in a file, a job on the board) and answers at once; the outcome: aihub wait --tests or aihub test status (on a failure only the failing tests and the end of the stack trace). --foreground waits for it. A long run uses the runner's own workers (pytest -n with pytest-xdist in the project's .venv, vitest/jest --maxWorkers), at most cores - 1, fewer on a busy machine.\n" +
  "    The team sets tests.command (for example \"pytest {tests}\") and optional tests.map in team.yaml; never run the whole suite locally, the pipeline does.";

export async function run(argv: string[], ctx: Ctx): Promise<void> {
  const [sub, ...rest] = argv;
  if (!sub || sub === "--help" || sub === "help") return void ctx.out(TEST_USAGE);
  if (sub === "background-run") {
    // the detached process a long run starts (aihub test changed --run); never typed by hand
    const state = parse(rest, { state: { type: "string" } }).values.state;
    if (!state) throw new AihubError("aihub test background-run --state <file> is started by aihub test changed --run");
    return void (await import("../lib/testBackground.js")).runBackground(ctx, state);
  }
  if (sub === "status") {
    const json = parse(rest, { json: { type: "boolean" } }).values.json;
    const root = gitFolders(ctx.cwd)?.root ?? repoRoot(ctx.cwd);
    const st = (await import("../lib/testBackground.js")).backgroundStatus(root, (ctx.now ?? Date.now)());
    if (json) return void ctx.out(JSON.stringify(st ? { state: st.state, text: st.text, outcome: st.run.outcome, exit: st.run.exit, log: st.run.log, run: st.run.run } : { state: "none" }));
    return void ctx.out(st?.text ?? "no background test run in this folder (aihub test changed --run starts one when a run takes long)");
  }
  if (sub !== "changed") throw new AihubError(`usage: ${TEST_USAGE}`);
  const v = parse(rest, { base: { type: "string" }, run: { type: "boolean" }, criterion: { type: "string" }, all: { type: "boolean" }, foreground: { type: "boolean" }, json: { type: "boolean" }, branch: { type: "boolean" }, wide: { type: "boolean" } }).values;
  const criterion = v.criterion ? Number(v.criterion) : undefined;
  if (criterion !== undefined && (!Number.isInteger(criterion) || criterion < 1)) throw new AihubError("--criterion is the number of the acceptance criterion (1, 2, ...)");
  ctx.out(testChanged(ctx, { base: v.base, run: v.run, json: v.json, criterion, all: v.all, background: !v.foreground, branch: v.branch, wide: v.wide }));
  // Ruff on the changed Python files, where the repository uses it: check and format check, a report (aihub commit fixes)
  if (!v.json) {
    const { ruffReport } = await import("../lib/commit.js");
    const line = ruffReport(ctx.cwd);
    if (line) ctx.out(line);
  }
}
