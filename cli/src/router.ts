import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Ctx } from "./lib/context.js";
import { findSet } from "./lib/setInfo.js";
import { AihubError, WAIT_AGAIN_EXIT } from "./lib/errors.js";
import { cliVersion } from "./lib/pack.js";
import { agentOf, setTrace } from "./lib/trace.js";
import { setAdoCacheMode } from "./lib/adoCache.js";
import { runAllRepos, wantsAllRepos } from "./lib/allRepos.js";
import { isInside } from "./lib/gitx.js";
import { appendJournal, isJournaled } from "./lib/journal.js";

export type CommandFn = (argv: string[], ctx: Ctx) => Promise<void>;

/** A command whose module is loaded when it runs: a call loads only what it needs (start-up ~0.15 s faster). */
const lazy =
  (load: () => Promise<{ run: CommandFn }>): CommandFn =>
  async (argv, ctx) =>
    (await load()).run(argv, ctx);

/**
 * Command registry. To add a command: create src/commands/<name>.ts exporting
 * `run(argv, ctx)` and add one line here. Commands print through ctx.out and
 * throw AihubError for user-facing failures.
 */
export const commands: Record<string, CommandFn> = {
  pr: async (argv, ctx) => {
    const sub = argv[0];
    const prAdmin = await import("./commands/pr-admin.js");
    if (prAdmin.PR_ADMIN_SUBS.includes(sub)) return prAdmin.run(argv, ctx);
    const prList = await import("./commands/pr-list.js");
    if (prList.PR_LIST_SUBS.includes(sub)) return prList.run(argv, ctx);
    const prPolicy = await import("./commands/pr-policy.js");
    if (prPolicy.PR_POLICY_SUBS.includes(sub)) return prPolicy.run(argv, ctx);
    const review = await import("./commands/review.js");
    if (review.PR_EXTRA_SUBS.includes(sub)) return review.runPrExtra(argv, ctx);
    return (await import("./commands/pr.js")).run(argv, ctx);
  },
  comments: lazy(() => import("./commands/comments.js")),
  init: lazy(() => import("./commands/init.js")),
  skills: lazy(() => import("./commands/skills.js")),
  doctor: lazy(() => import("./commands/doctor.js")),
  speed: lazy(() => import("./commands/speed.js")),
  fabric: lazy(() => import("./commands/fabric.js")),
  dbt: lazy(() => import("./commands/dbt.js")),
  robot: lazy(() => import("./commands/robot.js")),
  "cherry-pick": lazy(() => import("./commands/cherry-pick.js")),
  branch: lazy(() => import("./commands/branch.js")),
  pipeline: lazy(() => import("./commands/pipeline.js")),
  batch: lazy(() => import("./commands/batch.js")),
  work: lazy(() => import("./commands/work.js")),
  story: async (argv, ctx) => {
    const sub = argv[0];
    const storyContext = await import("./commands/story-context.js");
    if (storyContext.STORY_CONTEXT_SUBS.includes(sub)) return storyContext.run(argv, ctx);
    const storyMemory = await import("./commands/story-memory.js");
    if (storyMemory.STORY_MEMORY_SUBS.includes(sub)) return storyMemory.run(argv, ctx);
    const storyBranches = await import("./commands/story-branches.js");
    if (storyBranches.STORY_BRANCHES_SUBS.includes(sub)) return storyBranches.run(argv, ctx);
    const storyE2e = await import("./commands/e2e.js");
    if (storyE2e.STORY_E2E_SUBS.includes(sub)) return storyE2e.runStoryE2e(argv, ctx);
    const storyFlow = await import("./commands/story-flow.js");
    if (storyFlow.STORY_FLOW_SUBS.includes(sub)) return storyFlow.run(argv, ctx);
    return (await import("./commands/story.js")).run(argv, ctx);
  },
  worktree: lazy(() => import("./commands/worktree.js")),
  recent: lazy(() => import("./commands/recent.js")),
  review: lazy(() => import("./commands/review.js")),
  wiki: lazy(() => import("./commands/wiki.js")),
  release: lazy(() => import("./commands/release.js")),
  workitem: lazy(() => import("./commands/workitem.js")),
  evidence: lazy(() => import("./commands/evidence.js")),
  port: lazy(() => import("./commands/port.js")),
  crossrepo: lazy(() => import("./commands/crossrepo.js")),
  note: lazy(() => import("./commands/note.js")),
  guidelines: lazy(() => import("./commands/guidelines.js")),
  status: lazy(() => import("./commands/status.js")),
  bar: lazy(() => import("./commands/bar.js")),
  token: lazy(() => import("./commands/token.js")),
  goal: lazy(() => import("./commands/goal.js")),
  wait: lazy(() => import("./commands/wait.js")),
  session: lazy(() => import("./commands/session.js")),
  task: lazy(() => import("./commands/task.js")),
  watch: lazy(() => import("./commands/watch.js")),
  update: lazy(() => import("./commands/update.js")),
  explain: lazy(() => import("./commands/explain.js")),
  repos: lazy(() => import("./commands/repos.js")),
  browse: lazy(() => import("./commands/browse.js")),
  stories: lazy(() => import("./commands/stories.js")),
  prompt: async (argv, ctx) => (await import("./commands/e2e.js")).runPrompt(argv, ctx),
  criteria: async (argv, ctx) => (await import("./commands/e2e.js")).runCriteria(argv, ctx),
  open: lazy(() => import("./commands/open.js")),
  commit: lazy(() => import("./commands/commit.js")),
  boards: lazy(() => import("./commands/boards.js")),
  testplan: lazy(() => import("./commands/testplan.js")),
  artifacts: lazy(() => import("./commands/artifacts.js")),
  devops: lazy(() => import("./commands/devops.js")),
  search: lazy(() => import("./commands/search.js")),
  repo: lazy(() => import("./commands/repo.js")),
  policy: lazy(() => import("./commands/policy.js")),
  library: lazy(() => import("./commands/library.js")),
  test: lazy(() => import("./commands/test.js")),
  preflight: lazy(() => import("./commands/preflight.js")),
  legacy: lazy(() => import("./commands/legacy.js")),
  fix: lazy(() => import("./commands/fix.js")),
  errors: lazy(() => import("./commands/errors.js")),
  team: lazy(() => import("./commands/team.js")),
  probe: lazy(() => import("./commands/probe.js")),
  research: lazy(() => import("./commands/research.js")),
  learn: lazy(() => import("./commands/learn.js")),
  standup: lazy(() => import("./commands/standup.js")),
  handoff: lazy(() => import("./commands/handoff.js")),
  resume: lazy(() => import("./commands/resume.js")),
  budget: lazy(() => import("./commands/budget.js")),
  jobs: lazy(() => import("./commands/jobs.js")),
  chat: lazy(() => import("./commands/chat.js")),
  chats: lazy(() => import("./commands/chats.js")),
  todo: lazy(() => import("./commands/todo.js")),
  insights: lazy(() => import("./commands/insights.js")),
  prefs: lazy(() => import("./commands/prefs.js")),
  sonar: lazy(() => import("./commands/sonar.js")),
  refine: lazy(() => import("./commands/refine.js")),
};

export const VERSION = cliVersion();

/**
 * "--append-text - a bullet" is a value, not an option: Node's parser refuses a value that starts with a dash, but markdown bullets do.
 * A token that starts with "- " (dash and space) after a long option is joined as --option=value.
 */
export function mergeDashValues(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const next = args[i + 1];
    if (a.startsWith("--") && !a.includes("=") && next !== undefined && /^- /.test(next)) {
      out.push(`${a}=${next}`);
      i++;
    } else out.push(a);
  }
  return out;
}

/**
 * Autopilot (an active goal or AIHUB_AUTOPILOT=1): a stop that asks the user and has a reversible default is answered with that
 * default, once, with a `chose:` line. Each of these stops comes before anything was written, so the second call is safe.
 * Criteria not all proven on `pr create`: a draft PR. An existing worktree: reuse it where it is (nothing moves or is removed).
 * No clear base branch: the repository's default branch. A missing team setting, sign-in or a conflict still stops.
 */
async function runWithAutopilot(name: string, args: string[], ctx: Ctx, fn: CommandFn): Promise<void> {
  let current = args;
  for (let round = 0; ; round++) {
    try {
      return await fn(current, ctx);
    } catch (e) {
      if (round >= 2 || !(e instanceof AihubError)) throw e;
      const { autopilotOn } = await import("./lib/goal.js");
      const next = await autopilotChoice(name, current, e, ctx);
      if (!next || !autopilotOn(ctx)) throw e;
      ctx.out(`chose: ${next.what}`);
      current = next.args;
    }
  }
}

async function autopilotChoice(name: string, args: string[], e: AihubError, ctx: Ctx): Promise<{ args: string[]; what: string } | undefined> {
  const code = (e as { exitCode?: number }).exitCode;
  if (code === 5 && name === "pr" && args[0] === "create" && !args.includes("--draft") && !args.includes("--anyway")) {
    const m = /^(\d+) of (\d+) acceptance criteria/.exec(e.message);
    return { args: [...args, "--draft"], what: `--draft (a draft pull request${m ? `: ${Number(m[2]) - Number(m[1])} of ${m[2]} criteria proven` : ""}; the open criteria say "not yet run")` };
  }
  const reuse = (e as { choices?: { choice: string; command: string }[] }).choices?.find((c) => c.choice === "reuse");
  if (e.name === "WorktreeExists" && reuse?.command.startsWith(`aihub ${name} `) && !args.includes("--existing")) return { args: [...args, "--existing", "reuse"], what: "--existing reuse (the worktree stays where it is; nothing is moved or removed)" };
  if (e.name === "MissingTeamSetting" && (e as { key?: string }).key === "repositories[0].defaultTarget" && !args.includes("--target")) {
    try {
      const { originDefaultBranch, repoRoot } = await import("./lib/git.js");
      const target = originDefaultBranch(repoRoot(ctx.cwd));
      if (target) return { args: [...args, "--target", target], what: `--target ${target} (the repository's default branch)` };
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** After a finished step: one suggestion to go on in a new chat when this one is big (never a failure, never a stop). */
async function suggestNewChat(name: string, args: string[], ctx: Ctx): Promise<void> {
  // the to-do list is local only (no reading of the chat's budget, no suggestion): it is called often
  if (name === "budget" || name === "todo" || name === "chats" || args.includes("--help")) return;
  // after every finished step (a natural point, or any command that changes something): the budget of the chat; after a
  // natural point also the new-chat suggestion. A read only takes a chat budget's first reading (nothing when no budget is set).
  // Never extra lines after --json: a program reads that output.
  let natural = false;
  try {
    natural = ["commit", "pr", "comments", "story", "goal", "pipeline", "jobs"].includes(name) && (await import("./lib/newChat.js")).isNaturalPoint(name, args);
    const step = natural || (isJournaled(name, args) && !args.includes("--json"));
    const b = await import("./lib/budget.js");
    if (!step) return void (await b.budgetBaseline(ctx));
    for (const l of await b.budgetHint(ctx)) ctx.out(l);
  } catch {
    /* the budget is a convenience */
  }
  if (!natural) return;
  try {
    // the user switched aihub off for this chat: no suggestion
    if ((await import("./lib/chatMode.js")).callerMode(ctx)) return;
    const m = await import("./lib/newChat.js");
    for (const l of m.newChatHint(ctx)) ctx.out(l);
  } catch {
    /* the suggestion is a convenience */
  }
}

/** A correction the user gave in two chats: one line, once, to make it a standing rule (lib/prefs.ts). Never a failure. */
async function preferenceNotice(ctx: Ctx): Promise<void> {
  try {
    for (const l of (await import("./lib/prefs.js")).prefsNotice(ctx.env, (ctx.now ?? Date.now)())) ctx.out(l);
  } catch {
    /* a convenience */
  }
}

/** Returns the process exit code. */
export async function main(argv: string[], ctx: Ctx, registry: Record<string, CommandFn> = commands): Promise<number> {
  // one answer per git read while the command runs (gitMemo.ts): the parts of a command asked git the same things again
  const endMemo = (await import("./lib/gitMemo.js")).beginGitMemo();
  try {
    return await runCommand(argv, ctx, registry);
  } finally {
    endMemo();
  }
}

async function runCommand(argv: string[], ctx: Ctx, registry: Record<string, CommandFn>): Promise<number> {
  const [name, ...rest] = argv;
  if (!name || name === "--help" || name === "-h" || name === "help") {
    ctx.out(`aihub ${VERSION}: Azure DevOps team workflows in one call. Commands: ${Object.keys(registry).join(", ")}. Usage of one: aihub <command> --help.`);
    return 0;
  }
  if (name === "--version" || name === "-v") {
    ctx.out(VERSION);
    return 0;
  }
  // --help and -h work for every command and subcommand (fabric prints its own); short: the usage lines and one example
  if (name !== "fabric" && registry[name] && (rest.includes("--help") || rest.includes("-h") || rest[0] === "help")) {
    const text = await (await import("./lib/help.js")).helpFor(name, rest[0] === "help" ? rest[1] : rest[0]);
    if (text) {
      ctx.out(text);
      return 0;
    }
  }
  const fn = registry[name];
  if (!fn) {
    const near = (await import("./lib/help.js")).suggest(name, Object.keys(registry));
    ctx.err(`aihub: unknown command '${name}'${near.length ? `; did you mean: ${near.join(", ")}?` : ""} (aihub --help lists them all)`);
    return 2;
  }
  ctx = setFolderCtx(name, rest, ctx);
  // a bare clone, or a story link outside any repository: aihub finds (or makes) the work tree itself
  try {
    const rh = await import("./lib/repoHere.js");
    ctx = rh.readOutsideRepo(name, rest, ctx);
    // a bare number and clones in several projects: aihub looks up where the pull request or run is
    ctx = await rh.findOutsideRepo(name, rest, ctx);
    const here = await rh.repoHere(name, rest, ctx);
    ctx = here.ctx;
    rest.splice(0, rest.length, ...here.args);
  } catch (e) {
    if (!(e instanceof AihubError)) throw e;
    ctx.err(`aihub: ${e.message}`);
    return 1;
  }
  // global flags: --verbose logs the real git/REST calls; --dry-run prints the writes it would do and skips them
  // `chats close-idle --dry-run` ends no process itself: the global dry run only skips REST and git writes
  const ownDryRun = name === "fabric" || name === "dbt" || name === "preflight" || name === "legacy" || name === "doctor" || name === "speed" || name === "chats" || (name === "pr" && rest[0] === "create") || (name === "story" && (await import("./commands/story-flow.js")).STORY_FLOW_SUBS.includes(rest[0]));
  const verbose = rest.includes("--verbose");
  const dryRun = rest.includes("--dry-run");
  // --fresh: read Azure DevOps live, skip the short cache of repeated reads (adoCache.ts)
  const args = mergeDashValues(rest.filter((a) => a !== "--verbose" && a !== "--fresh" && (ownDryRun || a !== "--dry-run")));
  let planned = 0;
  setTrace({
    dryRun,
    verbose,
    agent: agentOf(ctx.env),
    log: (l) => ctx.err(l),
    plan: (l) => {
      planned++;
      ctx.out(`dry-run: ${l}`);
    },
  });
  const outLines: string[] = [];
  const base: Ctx = dryRun && !ownDryRun ? { ...ctx, out: (l) => ctx.out(`  (simulated) ${l}`) } : ctx;
  const run: Ctx = { ...base, out: (l) => (outLines.push(l), base.out(l)) };
  const journal = isJournaled(name, args) && !wantsAllRepos(name, args);
  setAdoCacheMode(rest.includes("--fresh") ? "off" : isJournaled(name, args) ? "stable" : "all");
  const keep = (ok: boolean, err = "") => {
    if (journal) appendJournal(ctx.cwd, name, args, ok, name === "pipeline" && args[0] === "follow" ? [...outLines].reverse() : outLines, err, (ctx.now ?? Date.now)());
  };
  try {
    if (wantsAllRepos(name, args)) await runAllRepos(name, args, run, registry);
    else await runWithAutopilot(name, args, run, fn);
    keep(true);
    if (!dryRun) await suggestNewChat(name, args, ctx);
    // "zonder aihub" in this chat: one line that this command should be one the user asked for, and no other notice
    const off = dryRun ? undefined : (await import("./lib/chatMode.js")).offNote(ctx, name, args);
    if (off) ctx.err(off);
    if (!dryRun && !off && name !== "prefs" && !args.includes("--json")) await preferenceNotice(ctx);
    if (dryRun && name !== "fabric" && name !== "dbt" && name !== "doctor" && name !== "speed" && name !== "preflight" && name !== "chats") ctx.out(`dry-run: ${planned} planned write(s), nothing was changed`);
    return 0;
  } catch (e) {
    if (dryRun && planned > 0) {
      ctx.out(`dry-run: stopped after the planned writes above, because the later steps need the real results (${(e as Error).message})`);
      return 0;
    }
    keep(false, (e as Error).message);
    // outside every repository a read that needs one says what to pass, not git's "not a git repository"
    if (/not a git repository/i.test((e as Error).message)) {
      const rh = await import("./lib/repoHere.js");
      if (rh.placeOf(ctx.cwd).kind === "none") (e as Error).message = rh.noRepoLine(name, args, ctx);
    }
    if (e instanceof AihubError) {
      const msg = name === "fabric" ? e.message : await (await import("./lib/help.js")).shortenUsageError(name, args, e.message);
      // "still running" (exit 6) is an answer the agent acts on by waiting again: never "the same answer, change the cause"
      const waiting = (e as { exitCode?: number }).exitCode === WAIT_AGAIN_EXIT;
      ctx.err(`aihub: ${waiting ? msg : (await import("./lib/errors.js")).repeatedError(ctx.cwd, [name, args[0] && !args[0].startsWith("-") ? args[0] : ""].join(" ").trim(), msg, (ctx.now ?? Date.now)(), ctx.env.AIHUB_REPEAT_FILE)}`);
    }
    else ctx.err(`aihub: unexpected error: ${(e as Error).message}`);
    // a failed command is a natural point too: the proposal does not wait for the next command that works
    if (!dryRun && name !== "prefs" && !args.includes("--json")) await preferenceNotice(ctx);
    // 3: one team setting is unclear (MissingTeamSetting); the agent asks the user and runs the `aihub team set` it names
    return (e as { exitCode?: number }).exitCode ?? 1;
  } finally {
    setTrace({});
    setAdoCacheMode("all");
  }
}

/** Reads that need one repository only for the organisation, the project or the story branch: in a set folder they run in a repository of the set. */
const SET_READS: Record<string, string[] | "all"> = {
  story: ["context", "recall", "search", "show", "refine", "template"],
  pipeline: ["logs", "status", "runs", "def", "trigger", "follow", "show", "log", "poll"],
  pr: ["explain"],
  repos: ["list"],
  robot: ["logs"],
  wait: "all",
};

/**
 * The folder of a worktree set is no repository ("not a git repository"): a read from SET_READS runs in the first repository
 * of the set and says so in one line. Only set files are read, no process; writes never move.
 */
function setFolderCtx(name: string, args: string[], ctx: Ctx): Ctx {
  const subs = SET_READS[name];
  if (!subs || (subs !== "all" && !subs.includes(args[0] ?? ""))) return ctx;
  // robot logs --file reads a file on this PC: no repository needed (the same rule as readsAFile in lib/repoHere.ts)
  if (name === "robot" && args.some((a) => a === "--file" || a.startsWith("--file="))) return ctx;
  if (existsSync(join(ctx.cwd, ".git"))) return ctx;
  const set = findSet(ctx.cwd);
  if (!set?.repos.length || set.repos.some((r) => isInside(ctx.cwd, r.path))) return ctx;
  const repo = set.repos[0];
  ctx.err(`note: set folder: ran in ${repo.name}${set.repos.length > 1 ? ` (of ${set.repos.map((r) => r.name).join(", ")}; another: cd into it)` : ""}`);
  return { ...ctx, cwd: repo.path };
}
