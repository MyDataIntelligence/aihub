import { parse } from "../lib/args.js";
import type { Ctx } from "../lib/context.js";
import { AihubError } from "../lib/errors.js";
import { testChanged } from "../lib/testChanged.js";

export const TEST_USAGE =
  "aihub test changed [--base <branch>] [--run [--criterion <n>] [--all]] [--json]\n" +
  "    Lists the tests that belong to the files this branch changed (vs the merge base with the target) and with --run runs only those.\n" +
  "    A branch with another feature's commits: only this work's own changes count. Not run: a selection of more than half of the suite (--all only when the user asks), or the same work that passed already.\n" +
  "    The team sets tests.command (for example \"pytest {tests}\") and optional tests.map in team.yaml; never run the whole suite locally, the pipeline does.";

export async function run(argv: string[], ctx: Ctx): Promise<void> {
  const [sub, ...rest] = argv;
  if (!sub || sub === "--help" || sub === "help") return void ctx.out(TEST_USAGE);
  if (sub !== "changed") throw new AihubError(`usage: ${TEST_USAGE}`);
  const v = parse(rest, { base: { type: "string" }, run: { type: "boolean" }, criterion: { type: "string" }, all: { type: "boolean" }, json: { type: "boolean" } }).values;
  const criterion = v.criterion ? Number(v.criterion) : undefined;
  if (criterion !== undefined && (!Number.isInteger(criterion) || criterion < 1)) throw new AihubError("--criterion is the number of the acceptance criterion (1, 2, ...)");
  ctx.out(testChanged(ctx, { base: v.base, run: v.run, json: v.json, criterion, all: v.all }));
}
