import { parse } from "../lib/args.js";
import { branchUpdate } from "../lib/branch.js";
import { branchCleanup, countBranchCleanup, formatBranchCleanup } from "../lib/branchCleanup.js";
import { list, repoList } from "../lib/cliargs.js";
import type { Ctx } from "../lib/context.js";
import { AihubError } from "../lib/errors.js";
import { againOf, branchSwitch, formatOpenSet, type OpenMode } from "../lib/repoSet.js";
import { existingFlag, orChoice } from "../lib/existingWorktree.js";

export const USAGE = "usage: aihub branch update [--branch B] [--target T] [--rebase] [--no-push | --push] | branch switch [--repo r[,s]] --branch X [--from T] [--mode worktree] [--existing move|reuse|recreate [--discard-local-work]] [--json] | branch cleanup [--repos a,b|--all-repos] [--abandoned] [--list-all] [--dry-run] [--offline] [--json] (a branch whose PR is completed is deleted at once, local and on origin; abandoned only with --abandoned; never one without a PR)";

export async function run(argv: string[], ctx: Ctx): Promise<void> {
  const [sub, ...rest] = argv;
  if (sub === "switch") return switchBranch(rest, ctx);
  if (sub === "cleanup") return cleanup(rest, ctx);
  if (sub !== "update") throw new AihubError(USAGE);
  const v = parse(rest, { branch: { type: "string" }, target: { type: "string" }, rebase: { type: "boolean" }, "no-push": { type: "boolean" }, push: { type: "boolean" }, json: { type: "boolean" } }).values;
  ctx.out(await branchUpdate(ctx, { branch: v.branch, target: v.target, rebase: v.rebase, noPush: v["no-push"], push: v.push, json: v.json }));
}

/** One repository (of the set you are in) on another branch; the window stays. */
function switchBranch(argv: string[], ctx: Ctx): void {
  const v = parse(argv, { repo: { type: "string" }, repos: { type: "string" }, branch: { type: "string" }, from: { type: "string" }, base: { type: "string" }, mode: { type: "string" }, existing: { type: "string" }, "discard-local-work": { type: "boolean" }, json: { type: "boolean" } }).values;
  if (v.mode !== undefined && v.mode !== "worktree" && v.mode !== "switch") throw new AihubError("--mode must be worktree or switch");
  const r = orChoice(!!v.json, ctx.out, () =>
    branchSwitch(ctx, { repos: [...list(v.repo), ...repoList(v.repos)], branch: v.branch ?? "", from: v.from ?? v.base, mode: v.mode as OpenMode | undefined, existing: existingFlag(v.existing), discardLocalWork: !!v["discard-local-work"], again: againOf(["branch", "switch", ...argv]) }),
  );
  if (!r) return;
  ctx.out(v.json ? JSON.stringify(r) : formatOpenSet(r));
  const bad = r.repos.filter((x) => !x.ok).length;
  if (bad && !v.json) throw new AihubError(`${bad} of ${r.repos.length} repositories were not switched`);
}

/** Branches whose work is done: a completed pull request deletes at once, the rest is listed (lib/branchCleanup.ts). */
async function cleanup(argv: string[], ctx: Ctx): Promise<void> {
  const v = parse(argv, { repos: { type: "string" }, "all-repos": { type: "boolean" }, abandoned: { type: "boolean" }, "list-all": { type: "boolean" }, offline: { type: "boolean" }, json: { type: "boolean" } }).values;
  const rows = await branchCleanup(ctx, { repos: repoList(v.repos), allRepos: !!v["all-repos"], abandoned: !!v.abandoned, offline: !!v.offline });
  ctx.out(v.json ? JSON.stringify({ branches: rows, ...countBranchCleanup(rows) }) : formatBranchCleanup(rows, { listAll: !!v["list-all"] }));
}
