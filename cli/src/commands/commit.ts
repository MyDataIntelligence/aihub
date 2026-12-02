import { parse } from "../lib/args.js";
import { commitChanges, commitToPr } from "../lib/commit.js";
import type { Ctx } from "../lib/context.js";
import { AihubError } from "../lib/errors.js";
import { setHint } from "../lib/allRepos.js";
import { otherChatsLine } from "../lib/otherChats.js";

export const COMMIT_USAGE =
  'aihub commit --type <type> --subject "<what changed>" [--scope s] [--story id] [--push] [--no-add] [--skip-hooks id,id] [--no-verify]\n' +
  'aihub commit --pr --subject "<what changed>" [--summary-text "<1-2 sentences, functional>"] [--type t] [--target b]\n' +
  "    The fast path from a fix to a PR in one call: on a target or protected branch it first makes feature/<subject>; Ruff and only the tests of the changed files before the commit; commit, push; creates the PR (or updates the open one) with the team template filled and the release level in the title; one line back: PR link, tested, not tested.\n" +
  "    One call: stages everything, builds the message from the team's commits.format in team.yaml (story id from the branch name, scope from the changed folder), commits, optionally pushes. Prints a line before the repository's git hooks run and how long they took; A hook that stops the commit or the push is reported with the failed check, its first lines and the choices: fix and run again (a run with nothing new to commit only pushes), --skip-hooks <ids> (pre-commit hook ids) or --no-verify (all hooks); the last two only when the user says so. Hooks that only reformatted files get one automatic second try. Before the commit it checks the guidelines on the lines of this commit (the team's linters and the rules with a check): a violation stops it with the lines to fix (--skip-hooks guidelines only when the user says so); so no separate aihub guidelines check after every step. A commit or push hook that runs the test suite (pre-commit framework; also one named like unit-tests with its own script): aihub first runs only the tests of the changed files and then skips just that hook (SKIP); the other hooks run, the whole suite runs in CI.";

export async function run(argv: string[], ctx: Ctx): Promise<void> {
  if (argv.includes("--help") || argv[0] === "help") {
    ctx.out(COMMIT_USAGE);
    return;
  }
  const parsed = parse(argv, {
    type: { type: "string" },
    scope: { type: "string" },
    subject: { type: "string" },
    story: { type: "string" },
    push: { type: "boolean" },
    "no-add": { type: "boolean" },
    "no-verify": { type: "boolean" },
    "skip-hooks": { type: "string" },
    pr: { type: "boolean" },
    "summary-text": { type: "string" },
    target: { type: "string" },
    json: { type: "boolean" },
  }, true);
  const v = parsed.values;
  // aihub commit --pr "<what changed>": the subject may come without --subject
  const subject = v.subject ?? (v.pr && parsed.positionals.length ? parsed.positionals.join(" ") : undefined);
  if (parsed.positionals.length && !v.pr) throw new AihubError(`unexpected argument '${parsed.positionals[0]}': pass the message as --subject "<what changed>"`);
  const story = v.story === undefined ? undefined : Number(String(v.story).replace(/^AB#/i, ""));
  if (story !== undefined && (!Number.isInteger(story) || story <= 0)) throw new AihubError("--story must be a number");
  // another chat commits to this branch from another copy: say so before this commit (stderr, the --json answer stays clean)
  const others = otherChatsLine(ctx.env, ctx.cwd, (ctx.now ?? Date.now)());
  if (others) ctx.err(others);
  const skipHooks = v["skip-hooks"] ? String(v["skip-hooks"]).split(",").map((x) => x.trim()).filter(Boolean) : undefined;
  if (v.pr) return void ctx.out(await commitToPr(ctx, { type: v.type, scope: v.scope, subject, story, noAdd: v["no-add"], noVerify: v["no-verify"], skipHooks, json: v.json, summaryText: v["summary-text"], target: v.target }));
  if (v["summary-text"] || v.target) throw new AihubError("--summary-text and --target belong to aihub commit --pr");
  const text = await commitChanges(ctx, { type: v.type, scope: v.scope, subject: v.subject, story, push: v.push, noAdd: v["no-add"], noVerify: v["no-verify"], skipHooks, json: v.json });
  ctx.out(text);
  const hint = v.json ? "" : setHint(ctx.cwd, "commit");
  if (hint) ctx.out(hint);
}
