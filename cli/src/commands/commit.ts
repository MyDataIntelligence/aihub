import { parse } from "../lib/args.js";
import { commitChanges } from "../lib/commit.js";
import type { Ctx } from "../lib/context.js";
import { AihubError } from "../lib/errors.js";
import { setHint } from "../lib/allRepos.js";
import { otherChatsLine } from "../lib/otherChats.js";

export const COMMIT_USAGE =
  'aihub commit --type <type> --subject "<what changed>" [--scope s] [--story id] [--push] [--no-add] [--skip-hooks id,id] [--no-verify]\n' +
  "    One call: stages everything, builds the message from the team's commits.format in team.yaml (story id from the branch name, scope from the changed folder), commits, optionally pushes. Prints a line before the repository's git hooks run and how long they took; A hook that stops the commit or the push is reported with the failed check, its first lines and the choices: fix and run again (a run with nothing new to commit only pushes), --skip-hooks <ids> (pre-commit hook ids) or --no-verify (all hooks); the last two only when the user says so. Hooks that only reformatted files get one automatic second try. Before the commit it checks the guidelines on the lines of this commit (the team's linters and the rules with a check): a violation stops it with the lines to fix (--skip-hooks guidelines only when the user says so); so no separate aihub guidelines check after every step. A commit or push hook that runs the test suite (pre-commit framework; also one named like unit-tests with its own script): aihub first runs only the tests of the changed files and then skips just that hook (SKIP); the other hooks run, the whole suite runs in CI.";

export async function run(argv: string[], ctx: Ctx): Promise<void> {
  if (argv.includes("--help") || argv[0] === "help") {
    ctx.out(COMMIT_USAGE);
    return;
  }
  const v = parse(argv, {
    type: { type: "string" },
    scope: { type: "string" },
    subject: { type: "string" },
    story: { type: "string" },
    push: { type: "boolean" },
    "no-add": { type: "boolean" },
    "no-verify": { type: "boolean" },
    "skip-hooks": { type: "string" },
    json: { type: "boolean" },
  }).values;
  const story = v.story === undefined ? undefined : Number(String(v.story).replace(/^AB#/i, ""));
  if (story !== undefined && (!Number.isInteger(story) || story <= 0)) throw new AihubError("--story must be a number");
  // another chat commits to this branch from another copy: say so before this commit (stderr, the --json answer stays clean)
  const others = otherChatsLine(ctx.env, ctx.cwd, (ctx.now ?? Date.now)());
  if (others) ctx.err(others);
  const text = await commitChanges(ctx, { type: v.type, scope: v.scope, subject: v.subject, story, push: v.push, noAdd: v["no-add"], noVerify: v["no-verify"], skipHooks: v["skip-hooks"] ? String(v["skip-hooks"]).split(",").map((x) => x.trim()).filter(Boolean) : undefined, json: v.json });
  ctx.out(text);
  const hint = v.json ? "" : setHint(ctx.cwd, "commit");
  if (hint) ctx.out(hint);
}
