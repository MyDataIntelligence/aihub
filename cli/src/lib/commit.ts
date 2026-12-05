import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync, withoutShell } from "./proc.js";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import type { Ctx } from "./context.js";
import { AihubError } from "./errors.js";
import { currentBranch, git, originDefaultBranch, originSha, repoRoot, workItemFromBranch } from "./git.js";
import { gitFolders } from "./gitFiles.js";
import { gitAsync, gitRawAsync } from "./parallel.js";
import { digestHookOutput, filesNamedBy, formatHookFailure } from "./hookDigest.js";
import { ARTIFACT_EXCLUDES, diffWithStatus, excludeAihubFiles } from "./gitx.js";
import { branchTargetFor, defaultTargetFor, isProtected, loadTeam } from "./team.js";

export interface CommitOpts {
  type?: string;
  scope?: string;
  subject?: string;
  story?: number;
  push?: boolean;
  noAdd?: boolean;
  /** Skip the repository's git hooks. Only when the user explicitly asked for it; the CLI never decides this. */
  noVerify?: boolean;
  /** Skip only these hook ids (the pre-commit framework reads them from SKIP). Only at the user's request. */
  skipHooks?: string[];
  json?: boolean;
  /** the call is aihub commit --pr: the command to run again says --pr */
  asPr?: boolean;
  /** run the tests of the changed files before the commit, with or without a test hook (aihub commit --pr) */
  testsFirst?: boolean;
}

/** Names of the git hooks that exist for these stages (respects core.hooksPath); `.sample` files do not count. */
export function activeHooks(root: string, stages: string[]): string[] {
  const dir = resolve(root, git(root, ["rev-parse", "--git-path", "hooks"], { allowFail: true }).trim() || ".git/hooks");
  if (!existsSync(dir)) return [];
  const have = new Set(readdirSync(dir).filter((f) => !f.endsWith(".sample")));
  return stages.filter((s) => have.has(s));
}

export const COMMIT_HOOKS = ["pre-commit", "prepare-commit-msg", "commit-msg", "post-commit"];
export const PUSH_HOOKS = ["pre-push"];
const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

export const DEFAULT_COMMIT_FORMAT = "{type}({scope}): {subject} (AB#{storyId})";

/** Fill a commit format; optional parts vanish cleanly when their value is unknown ("(scope)" and " (AB#id)"). */
export function formatCommit(format: string, v: { type?: string; scope?: string; subject: string; storyId?: number }): string {
  let out = format;
  out = v.scope ? out.replace(/\{scope\}/g, v.scope) : out.replace(/\(\{scope\}\)/g, "").replace(/\{scope\}/g, "");
  out = v.storyId ? out.replace(/\{storyId\}/g, String(v.storyId)) : out.replace(/\s*\(AB#\{storyId\}\)/g, "").replace(/\s*AB#\{storyId\}/g, "").replace(/\{storyId\}/g, "");
  out = out.replace(/\{type\}/g, v.type ?? "").replace(/\{subject\}/g, v.subject);
  return out.replace(/^:\s*/, "").replace(/\s+/g, " ").trim();
}

/** The most common top-level folder of the staged files (the scope), or undefined for root files. */
export function inferScope(files: string[]): string | undefined {
  const counts = new Map<string, number>();
  for (const f of files) {
    const i = f.indexOf("/");
    // aihub's own folders (a board `.aihub-jobs-<id>/`) never name the change
    if (i > 0 && !f.startsWith(".aihub")) counts.set(f.slice(0, i), (counts.get(f.slice(0, i)) ?? 0) + 1);
  }
  let best: string | undefined;
  let n = 0;
  for (const [k, c] of counts) if (c > n) (best = k), (n = c);
  return best?.toLowerCase().replace(/[^a-z0-9_-]+/g, "-");
}

/** The command to run again after a hook failure: the same call, without hook flags. */
function againCommand(o: CommitOpts): string {
  const q = (s: string) => `"${s.replace(/"/g, '\\"')}"`;
  return ["aihub commit", o.type ? `--type ${o.type}` : "", o.scope ? `--scope ${o.scope}` : "", `--subject ${q((o.subject ?? "").trim())}`, o.story ? `--story ${o.story}` : "", o.asPr ? "--pr" : o.push ? "--push" : "", o.noAdd ? "--no-add" : ""]
    .filter(Boolean)
    .join(" ");
}

/** Keeps the whole hook output next to the journal (never committed) and returns the path, or "" when it cannot be written. */
function saveHookOutput(root: string, text: string): string {
  try {
    const dir = resolve(root, git(root, ["rev-parse", "--git-common-dir"], { allowFail: true }).trim() || ".git", "aihub");
    mkdirSync(dir, { recursive: true });
    const file = resolve(dir, "last-hook-output.txt");
    writeFileSync(file, text, "utf8");
    return file;
  } catch {
    return "";
  }
}

const firstLines = (text: string, n = 3) =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, n)
    .join(" | ");
/** A hook failed in a linked worktree with git errors in its output: git's GIT_DIR / GIT_INDEX_FILE leaked into the hook's tests. */
export function worktreeGitEnv(root: string, output: string): boolean {
  if (!/GIT_DIR|GIT_INDEX_FILE|not a git repository|index\.lock|fatal: (bad object|ambiguous argument|unable to|could not)|worktree/i.test(output)) return false;
  const dir = git(root, ["rev-parse", "--absolute-git-dir"], { allowFail: true }).trim();
  const common = git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"], { allowFail: true }).trim();
  return !!dir && !!common && resolve(dir) !== resolve(common);
}

/** A push the remote refused (not a hook): behind, no rights, no network. */
export const REMOTE_REFUSAL = /\[rejected\]|\[remote rejected\]|non-fast-forward|fetch first|Authentication failed|could not read (from remote|Username|Password)|terminal prompts disabled|Cannot prompt because|Could not resolve host|TF\d{6}/i;

/**
 * One call: stage everything (unless --no-add), build the commit message from the team's `commits.format` (story id from the branch name,
 * scope from the changed folder), commit, optionally push. The team decides the format in team.yaml; this code knows no team.
 * A hook that stops the commit or the push is reported in plain words (which check, its first lines, what the hook changed itself)
 * with the choices: fix and run again, skip that check, or skip all hooks. Hooks that only reformatted files get one second try.
 */
export async function commitChanges(ctx: Ctx, o: CommitOpts): Promise<string> {
  const root = repoRoot(ctx.cwd);
  const branch = currentBranch(root);
  const team = loadTeam(root);
  if (isProtected(team, branch)) throw new AihubError(`'${branch}' is a protected branch; commit on a feature branch`);
  if (!o.subject?.trim()) throw new AihubError('--subject "<what changed>" is required');
  const format = team.commits?.format || (o.type ? DEFAULT_COMMIT_FORMAT : "{subject} (AB#{storyId})");
  const types = team.commits?.types ?? [];
  if (o.type && types.length && !types.includes(o.type)) throw new AihubError(`--type must be one of: ${types.join(", ")}`);
  if (/\{type\}/.test(format) && !o.type) throw new AihubError(`--type is required (${types.length ? types.join(", ") : "for example feat, fix"})`);
  // pre-commit (the framework) skips the hook ids in SKIP; other hook runners ignore it
  const skip = (o.skipHooks ?? []).filter(Boolean);
  const env = hookEnv(root, skip.length ? { SKIP: skip.join(",") } : {});
  // the CLI cannot know who asked: it says what was skipped and that the user must hear it (an agent once skipped ruff on
  // its own three times, and the line then said "at the user's request")
  const skipNote = o.noVerify ? " (all hooks skipped with --no-verify: tell the user; only theirs to ask for)" : skip.length ? ` (skipped: ${skip.join(", ")}: tell the user; only theirs to ask for)` : "";

  if (!o.noAdd) {
    // a set made before aihub wrote info/exclude still has its workspace file untracked in the worktree
    excludeAihubFiles(root);
    git(root, ["add", "-A", "--", ".", ...ARTIFACT_EXCLUDES]);
  }
  // the staged names and the lines the test check reads come from one diff (one git process instead of two)
  let stagedDiff = diffWithStatus(root, ["--cached"]);
  // Ruff on only the changed Python files (where the repository uses Ruff): formatted and fixed, staged again in this round
  let ruff: ReturnType<typeof ruffBeforeCommit>;
  if (stagedDiff.files.length && !o.noVerify && !skip.includes("ruff")) {
    ruff = ruffBeforeCommit(root, stagedDiff.files.filter((f) => "ACMR".includes(f.status)).map((f) => f.path), env);
    if (ruff && !o.json) ctx.out(ruff.line);
    if (ruff?.problems.length) {
      const again = againCommand(o);
      throw new AihubError([`not committed: ruff found ${ruff.problems.length} problem(s) it cannot fix in the changed Python files (the pipeline would stop on them):`, ...ruff.problems.slice(0, 20).map((l) => `- ${l}`), `Fix them and run the same command again: ${again}; to commit anyway (only when the user says so): ${again} --skip-hooks ruff`].join("\n"));
    }
    if (ruff?.restaged) stagedDiff = diffWithStatus(root, ["--cached"]);
  }
  const staged = stagedDiff.files.map((f) => f.path).filter(Boolean);
  const pushHooks = o.push && !o.noVerify ? activeHooks(root, PUSH_HOOKS) : [];
  // a test switched off to get green: said before the commit (a fact; the commit goes on)
  if (staged.length) {
    const { switchedOffInDiff, switchedOffNote } = await import("./testGuard.js");
    const off = switchedOffNote(switchedOffInDiff(stagedDiff));
    if (off) ctx.out(off);
    // the user's own rule against comments: the comment lines this commit adds, in one note (the commit goes on)
    const comments = (await import("./commentNote.js")).commentNote(ctx.env, stagedDiff);
    if (comments && !o.json) ctx.out(comments);
  }
  // the guidelines on the lines of this commit: the safety net after writing, so no separate guidelines check after every step
  if (staged.length && !o.noVerify && !skip.includes("guidelines")) {
    const { commitGuidelines } = await import("./guidelines.js");
    const g = commitGuidelines(root, team, stagedDiff);
    const item = (f: { source: string; file: string; line?: number; message: string }) => `- ${f.source}: ${f.file}${f.line ? `:${f.line}` : ""}: ${f.message}`;
    if (g.violations.length) {
      const again = againCommand(o);
      throw new AihubError(
        [`not committed: ${g.violations.length} guideline violation(s) on the lines of this commit:`, ...g.violations.map(item), `Fix them and run the same command again: ${again}; to commit anyway (only when the user says so): ${again} --skip-hooks guidelines`].join("\n"),
      );
    }
    if (!o.json) {
      if (g.notes.length) ctx.out([`${g.notes.length} guideline note(s) on this commit (it goes on): fix them in the next commit, or name them in your report:`, ...g.notes.map(item)].join("\n"));
      for (const s of g.skipped) ctx.out(`guidelines: skipped ${s.name}: ${s.why}`);
    }
  }

  /** Push when the remote branch is not at HEAD yet; a hook that stops it is reported with the choices. */
  const push = async (lead: string): Promise<{ pushed: boolean; ms: number }> => {
    // origin's branch as git last saw it (push or fetch): no network call before the push; a branch another chat moved
    // meanwhile makes the push say "fetch first"
    if (originSha(root, branch) === git(root, ["rev-parse", "HEAD"]).trim()) return { pushed: false, ms: 0 };
    // a push hook that runs the test suite: aihub runs only the tests of the changed files, then the push skips just those
    // test hooks (lint, secrets and format hooks still run); the whole suite runs in CI
    let tested: { ids: string[]; line: string } | undefined;
    if (pushHooks.length) {
      const tc = await import("./testChanged.js");
      try {
        tested = tc.testsBeforePush(ctx, root, branch);
      } catch (e) {
        const msg = (e as Error).message;
        if (!/^tests failed/.test(msg)) throw e;
        const again = againCommand({ ...o, push: true });
        throw new AihubError(`${lead}; not pushed: the tests of the changed files failed before the push (${msg}); the push hook was not started. Fix the code and run again: ${again}; to push anyway (only when the user says so): ${again} --no-verify`);
      }
      const script = tested ? undefined : tc.testsInPushScript(root);
      if (script && !o.json) ctx.out(`note: the pre-push hook (${script}) runs tests itself; to run only the tests of the changed files there, see "Tests on push" in the aihub docs (docs/team-yaml.md)`);
    }
    if (tested && !o.json) ctx.out(tested.line);
    const pushEnv = tested ? hookEnv(root, { SKIP: [...skip, ...tested.ids].join(",") }) : env;
    if (pushHooks.length && !o.json) ctx.out(`git hooks running on push: ${pushHooks.join(", ")}`);
    const t1 = Date.now();
    const r = await gitRawAsync(root, ["push", ...(o.noVerify ? ["--no-verify"] : []), "--set-upstream", "origin", `HEAD:refs/heads/${branch}`], pushEnv);
    const ms = Date.now() - t1;
    if (r.status === 0) return { pushed: true, ms };
    const output = [r.stdout, r.stderr].filter(Boolean).join("\n");
    // no sign-in for the remote is no hook failure: say so, with the same command to run after signing in
    const signIn = /could not read (Username|Password)|terminal prompts disabled|Cannot prompt because|Authentication failed/i.test(output) ? `; git has no sign-in for origin here: sign in once (a git push in a terminal, or az login), then run again: ${againCommand({ ...o, push: true })}` : "";
    if (!pushHooks.length || REMOTE_REFUSAL.test(output)) throw new AihubError(`${lead}; not pushed: ${firstLines(output) || "git push failed"}${signIn}`);
    const digest = digestHookOutput(output);
    throw new AihubError(
      formatHookFailure({ what: "push", stages: pushHooks, digest, changedByHooks: [], seconds: secs(ms), again: againCommand({ ...o, push: true }), fullOutputFile: saveHookOutput(root, output), lead, worktreeGitEnv: worktreeGitEnv(root, output), inherited: inheritedFailure(root, digest) }),
    );
  };

  if (staged.length === 0) {
    // the commit is already there and only the push is left (a pre-push hook stopped it last time)
    if (o.push) {
      const sha = git(root, ["rev-parse", "--short", "HEAD"]);
      const p = await push(`nothing new to commit, ${sha} on ${branch}`);
      if (p.pushed) {
        return o.json
          ? JSON.stringify({ sha, branch, pushed: true, files: 0, pushHooks, pushMs: p.ms, noVerify: !!o.noVerify })
          : `pushed ${sha} on ${branch} (nothing new to commit)${skipNote}${pushHooks.length ? ` (push hooks took ${secs(p.ms)})` : ""}`;
      }
    }
    throw new AihubError("nothing to commit: no staged or changed files");
  }

  const storyId = o.story ?? workItemFromBranch(branch);
  const scope = o.scope ?? team.commits?.scope ?? inferScope(staged);
  const message = formatCommit(format, { type: o.type, scope, subject: o.subject.trim(), storyId });
  // The repository's hooks may run a long test suite: say so before, and how long it took after, instead of leaving a silent wait.
  const hooks = o.noVerify ? [] : activeHooks(root, COMMIT_HOOKS);
  // a commit hook that runs the test suite (pre-commit framework): only the tests of the changed files run first, then the
  // commit skips just that hook (SKIP), like the push does; the whole suite runs in CI
  let commitEnv = env;
  let tested: { ids: string[]; line: string; what: string } | undefined;
  if (hooks.includes("pre-commit") || (o.testsFirst && !o.noVerify)) {
    const tc = await import("./testChanged.js");
    try {
      tested = tc.testsBeforePush(ctx, root, branch, undefined, "commit", o.testsFirst);
    } catch (e) {
      const msg = (e as Error).message;
      if (!/^tests failed/.test(msg)) throw e;
      const again = againCommand(o);
      throw new AihubError(`not committed: the tests of the changed files failed before the commit (${msg}); the commit hook was not started. Fix the code and run again: ${again}; to commit anyway (only when the user says so): ${again} --no-verify`);
    }
    if (tested) {
      if (!o.json) ctx.out(tested.line);
      commitEnv = hookEnv(root, { SKIP: [...skip, ...tested.ids].join(",") });
    }
  }
  if (hooks.length && !o.json) ctx.out(`git hooks running: ${hooks.join(", ")} (this repository's own hooks; if they run the full test suite it can take minutes)`);
  // not -q: git's own summary line "[<branch> <short sha>] <subject>" names the commit, so no rev-parse --short afterwards
  const commitArgs = ["commit", ...(o.noVerify ? ["--no-verify"] : []), "-m", message];
  const t0 = Date.now();
  let r = await gitRawAsync(root, commitArgs, commitEnv);
  let secondTry = 0;
  if (r.status !== 0) {
    let output = [r.stdout, r.stderr].filter(Boolean).join("\n");
    if (!hooks.length) throw new AihubError(`git commit failed: ${firstLines(output) || "no message from git"}`);
    // what the hooks changed in the files that were being committed (a formatter rewrote them)
    const changedByHooks = () => {
      const dirty = new Set(git(root, ["diff", "--name-only"], { allowFail: true }).split("\n").filter(Boolean));
      return staged.filter((f) => dirty.has(f));
    };
    let changed = changedByHooks();
    let digest = digestHookOutput(output);
    if (digest.onlyFixers) {
      // the hooks only fixed files (format, line endings): take their version and try once more; git may not see a
      // line-ending fix as a change (autocrlf), so the staged files are staged again
      const again = changed.length ? changed : staged.filter((f) => existsSync(join(root, f)));
      if (again.length) git(root, ["add", "--", ...again]);
      secondTry = again.length;
      r = await gitRawAsync(root, commitArgs, commitEnv);
      if (r.status !== 0) {
        output = [r.stdout, r.stderr].filter(Boolean).join("\n");
        digest = digestHookOutput(output);
        changed = changedByHooks();
      }
    }
    if (r.status !== 0) {
      // keep what the hooks fixed, so the next attempt starts from it
      if (changed.length) git(root, ["add", "--", ...changed], { allowFail: true });
      throw new AihubError(formatHookFailure({ what: "commit", stages: hooks, digest, changedByHooks: changed, seconds: secs(Date.now() - t0), again: againCommand(o), fullOutputFile: saveHookOutput(root, output), worktreeGitEnv: worktreeGitEnv(root, output) }));
    }
  }
  const commitMs = Date.now() - t0;
  const sha = /^\[[^\]\n]*? ([0-9a-f]{4,64})\] /m.exec(r.stdout)?.[1] ?? git(root, ["rev-parse", "--short", "HEAD"]);
  let pushed = false;
  let pushMs = 0;
  if (o.push) {
    const p = await push(`committed ${sha} on ${branch}`);
    pushed = p.pushed;
    pushMs = p.ms;
  }
  const timing = [hooks.length ? `commit hooks took ${secs(commitMs)}` : "", pushHooks.length ? `push hooks took ${secs(pushMs)}` : ""].filter(Boolean).join(", ");
  const retried = secondTry ? ` (the hooks reformatted ${secondTry} file(s); committed on the second try)` : "";
  return o.json
    ? JSON.stringify({ sha, message, branch, pushed, files: staged.length, hooks, pushHooks, commitMs, pushMs, noVerify: !!o.noVerify, skippedHooks: skip, reformattedByHooks: secondTry, ...(tested ? { tested: tested.what } : {}), ...(ruff ? { ruff: ruff.line } : {}) })
    : `committed ${sha} on ${branch}${pushed ? " and pushed" : ""}: ${message}${skipNote}${retried}${timing ? ` (${timing})` : ""}`;
}

/**
 * Does this repository lint (and format) Python with Ruff? Its own settings say so: pyproject.toml [tool.ruff], ruff.toml,
 * the pre-commit config, or a pipeline file at the top. Format only where the repository formats with Ruff, so a commit never
 * rewrites a whole file in a repository that does not.
 */
export function ruffUse(root: string): { check: boolean; format: boolean } {
  const read = (f: string) => {
    try {
      return readFileSync(join(root, f), "utf8");
    } catch {
      return "";
    }
  };
  let top: string[] = [];
  try {
    top = readdirSync(root).filter((f) => /\.ya?ml$/i.test(f));
  } catch {
    /* unreadable folder: only the known files */
  }
  const texts = ["pyproject.toml", "ruff.toml", ".ruff.toml", ".pre-commit-config.yaml", ...top].map(read).join("\n");
  const ownFile = [".ruff.toml", "ruff.toml"].find((f) => existsSync(join(root, f)));
  const check = !!ownFile || /\[tool\.ruff|\bruff\b/.test(texts);
  // the pipeline step "ruff on the changed files" checks the format too: a repository with Ruff settings gets both
  const format = check;
  return { check, format };
}

/**
 * Ruff on only the changed Python files, before the commit: format (where the repository formats with Ruff) and `check --fix`,
 * the fixed files staged again in the same round; what Ruff cannot fix stops the commit with its lines. The project's .venv
 * first on PATH. Ruff not installed: one line, the commit goes on (the pipeline lints).
 */
export function ruffBeforeCommit(root: string, files: string[], env: NodeJS.ProcessEnv | Record<string, string> | undefined): { line: string; problems: string[]; restaged: number } | undefined {
  const py = files.filter((f) => /\.py$/i.test(f) && existsSync(join(root, f)));
  if (!py.length) return undefined;
  const use = ruffUse(root);
  if (!use.check) return undefined;
  const before = new Map(py.map((f) => [f, readFileSync(join(root, f), "utf8")]));
  const opts = { cwd: root, env: { ...process.env, ...(env ?? {}) }, encoding: "utf8" as const, windowsHide: true, timeout: 120_000 };
  // ruff.exe (or bin/ruff) started directly; a ruff.cmd shim or an unsure path goes through the shell
  const exe = withoutShell("ruff", root, opts.env)?.cmd;
  const quote = (p: string) => (/[\s"']/.test(p) ? `"${p.replace(/"/g, '\\"')}"` : p);
  const run = (args: string[]) => (exe ? spawnSync(exe, [...args, ...py], opts) : spawnSync(["ruff", ...args, ...py.map(quote)].join(" "), { ...opts, shell: true }));
  const missing = (r: { error?: Error; status: number | null; stderr?: string }) => !!r.error || r.status === 127 || /not recognized as an internal or external command|command not found/i.test(r.stderr ?? "");
  const notRun = { line: `ruff: not installed in the project's .venv or on PATH; not run on ${py.length} changed Python file(s) (the pipeline lints them)`, problems: [], restaged: 0 };
  let formatted = 0;
  if (use.format) {
    const f = run(["format", "--no-cache"]);
    if (missing(f)) return notRun;
    formatted = Number(/(\d+) files? reformatted/.exec(`${f.stdout}\n${f.stderr}`)?.[1] ?? 0);
  }
  const c = run(["check", "--fix", "--no-cache", "--output-format=concise"]);
  if (missing(c)) return notRun;
  const changed = py.filter((f) => readFileSync(join(root, f), "utf8") !== before.get(f));
  if (changed.length) git(root, ["add", "--", ...changed]);
  const problems = `${c.stdout ?? ""}`
    .split("\n")
    .map((l) => l.trim().replace(/\\/g, "/"))
    .filter((l) => /^[^\s:]+\.py:\d+:\d+: /.test(l));
  const fixed = Number(/Fixed (\d+) error/.exec(`${c.stdout}\n${c.stderr}`)?.[1] ?? 0);
  const done = [use.format ? `${formatted} reformatted` : "", fixed ? `${fixed} fixed` : "", problems.length ? `${problems.length} problem(s) left` : "clean"].filter(Boolean).join(", ");
  return { line: `ruff on ${py.length} changed Python file(s)${use.format ? " (check and format)" : " (check)"}: ${done}${changed.length ? `; ${changed.length} file(s) staged again` : ""}`, problems, restaged: changed.length };
}

/**
 * aihub test changed: Ruff on the changed Python files (against origin's default branch and uncommitted), check and format check,
 * nothing changed; one line. "" when the repository does not use Ruff or nothing Python changed.
 */
export function ruffReport(cwd: string): string {
  let root: string;
  try {
    root = repoRoot(cwd);
  } catch {
    return "";
  }
  if (!ruffUse(root).check) return "";
  const files = git(root, ["status", "--porcelain", "--untracked-files=all"], { allowFail: true })
    .split("\n")
    .map((l) => l.slice(3).trim().replace(/^"|"$/g, ""))
    .filter((f) => /\.py$/i.test(f) && existsSync(join(root, f)));
  if (!files.length) return "";
  const env = { ...process.env, ...(hookEnv(root, {}) ?? {}) };
  const exe = withoutShell("ruff", root, env)?.cmd;
  const run = (args: string[]) => (exe ? spawnSync(exe, [...args, ...files], { cwd: root, env, encoding: "utf8", windowsHide: true, timeout: 120_000 }) : spawnSync(["ruff", ...args, ...files.map((f) => `"${f}"`)].join(" "), { cwd: root, env, encoding: "utf8", windowsHide: true, timeout: 120_000, shell: true }));
  const c = run(["check", "--no-cache", "--output-format=concise"]);
  if (c.error || c.status === 127 || /not recognized as an internal|command not found/i.test(c.stderr ?? "")) return `ruff: not installed in the project's .venv or on PATH; the pipeline lints the ${files.length} changed Python file(s)`;
  const f = run(["format", "--check", "--no-cache"]);
  const problems = `${c.stdout ?? ""}`.split("\n").filter((l) => /\.py:\d+:\d+: /.test(l)).length;
  const unformatted = `${f.stdout ?? ""}`.split("\n").filter((l) => /^Would reformat/.test(l)).length;
  return `ruff on ${files.length} uncommitted Python file(s): ${problems ? `${problems} problem(s)` : "check clean"}, ${unformatted ? `${unformatted} file(s) not formatted` : "format clean"}${problems || unformatted ? " (aihub commit fixes what Ruff can and stops on the rest)" : ""}`;
}

/** The files a failed pre-push hook names, when none of them changed in the commits being pushed: the failure is inherited. */
function inheritedFailure(root: string, digest: ReturnType<typeof digestHookOutput>): string[] | undefined {
  const named = filesNamedBy(digest);
  if (!named.length) return undefined;
  const own = new Set(git(root, ["log", "--name-only", "--format=", "HEAD", "--not", "--remotes=origin"], { allowFail: true }).split("\n").map((f) => f.trim()).filter(Boolean));
  return own.size && named.every((f) => !own.has(f)) ? named : undefined;
}

/**
 * The environment of the commit and push hooks: the project's own virtual environment (`.venv`, `venv`; uv makes `.venv`)
 * first on PATH, so a hook runs the project's Python, ruff or pre-commit and not whatever the shell found first.
 */
export function hookEnv(root: string, extra: Record<string, string>, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Record<string, string> | undefined {
  const bin = platform === "win32" ? "Scripts" : "bin";
  const venv = projectVenv(root, platform)?.venv;
  if (!venv) return Object.keys(extra).length ? extra : undefined;
  // Windows keeps "Path": set the key the process already has, never a second one
  const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  return { ...extra, VIRTUAL_ENV: venv, [key]: [join(venv, bin), env[key]].filter(Boolean).join(delimiter) };
}

/**
 * The project's virtual environment: the one in `root`, else, for a linked worktree, the one of the main checkout (a
 * worktree is made without one, and the shell's own Python seldom has the project's packages). Files only, no process.
 */
export function projectVenv(root: string, platform: NodeJS.Platform = process.platform): { venv: string; borrowedFrom?: string } | undefined {
  const bin = platform === "win32" ? "Scripts" : "bin";
  const venvIn = (dir: string) => [".venv", "venv"].map((v) => join(dir, v)).find((v) => existsSync(join(v, bin)));
  const own = venvIn(root);
  if (own) return { venv: own };
  const g = gitFolders(root, {});
  if (!g || g.commonDir === g.gitDir || basename(g.commonDir) !== ".git") return undefined;
  const main = dirname(g.commonDir);
  const theirs = resolve(main) === resolve(root) ? undefined : venvIn(main);
  return theirs ? { venv: theirs, borrowedFrom: main } : undefined;
}

/**
 * The environment of a test run: the project's virtual environment first on PATH, for every run. With a borrowed one
 * (projectVenv) this worktree's own code comes first on PYTHONPATH: the main checkout may be installed there as an
 * editable package, and the tests must import the code of this worktree, not that one. `note` says so in one line.
 */
export function testEnv(root: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): { env: Record<string, string>; note?: string } | undefined {
  const base = hookEnv(root, {}, env, platform);
  const from = base && projectVenv(root, platform)?.borrowedFrom;
  if (!base || !from) return base ? { env: base } : undefined;
  const own = [root, join(root, "src")].filter((d) => existsSync(d));
  return {
    env: { ...base, PYTHONPATH: [...own, env.PYTHONPATH].filter(Boolean).join(delimiter) },
    note: `python: the virtual environment of ${from} (this worktree has none); this worktree's code comes first`,
  };
}

export interface CommitToPrOpts extends CommitOpts {
  /** functional summary for the first template section (1-2 sentences); default: the subject */
  summaryText?: string;
  /** the PR's target; default: team.yaml, else the branch this one came from */
  target?: string;
}

/** Branches that are a target, never the place for a fix: protected ones, origin's default branch and the usual names. */
function isTargetBranch(root: string, team: ReturnType<typeof loadTeam>, branch: string): boolean {
  return isProtected(team, branch) || ["main", "master", "staging", "develop", "development", originDefaultBranch(root)].includes(branch);
}

/**
 * aihub commit --pr: the fast path from a fix to a pull request in one call. On a target or protected branch a feature/<subject>
 * branch is made first (the changes come along); Ruff and only the tests of the changed files run before the commit; commit
 * and push; the PR is created, or the open one updated, with the team template filled and the release level in the title.
 * Ends with one line: the PR link, what was tested and what not.
 */
export async function commitToPr(ctx: Ctx, o: CommitToPrOpts): Promise<string> {
  if (!o.subject?.trim()) throw new AihubError('what changed is required: aihub commit --pr --subject "<what changed>" [--summary-text "<functional, 1-2 sentences for the PR>"]');
  const root = repoRoot(ctx.cwd);
  const team = loadTeam(root);
  let branch = currentBranch(root);
  let target = o.target;
  const said: string[] = [];
  let note = "";
  if (isTargetBranch(root, team, branch)) {
    // nothing changed on the target: no branch is made for nothing
    if (!git(root, ["status", "--porcelain", "--untracked-files=normal"], { allowFail: true }).trim()) throw new AihubError(`nothing to commit on ${branch}: make the fix first, then aihub commit --pr`);
    // the fix starts on the target itself: a feature branch from here, the uncommitted changes come along
    const { repoNameOf } = await import("./branch.js");
    const { slugify } = await import("./slug.js");
    const base = `feature/${slugify(o.subject ?? "fix", 40)}`;
    let name = base;
    for (let i = 2; git(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`], { allowFail: true }).trim(); i++) name = `${base}-${i}`;
    // --target, else team.yaml (the branches.targets rule for the new branch, then defaultTarget), else the branch the fix was made on
    const rule = target ? undefined : branchTargetFor(team, name);
    target ??= rule?.target ?? defaultTargetFor(team, repoNameOf(root)) ?? branch;
    git(root, ["switch", "-q", "-c", name]);
    said.push(`on ${branch}: made ${name} for this fix (PR to ${target})`);
    // the rule sends the new branch somewhere else than where the fix was made: said once, the PR is made all the same
    if (rule && rule.target !== branch) {
      const { cutElsewhereText } = await import("./baseBranch.js");
      note = cutElsewhereText(name, branch, rule.pattern, rule.target);
      said.push(`note: ${note}`);
    }
    branch = name;
  }
  for (const l of said) if (!o.json) ctx.out(l);
  // a commit format with {type} and no --type: a fix (or the team's first type)
  const types = team.commits?.types ?? [];
  const type = o.type ?? (/\{type\}/.test(team.commits?.format || DEFAULT_COMMIT_FORMAT) ? (types.includes("fix") || !types.length ? "fix" : types[0]) : undefined);
  let committed: { sha?: string; tested?: string; ruff?: string; pushed?: boolean; files?: number } = {};
  try {
    committed = JSON.parse(await commitChanges(ctx, { ...o, type, push: true, asPr: true, testsFirst: true, json: true }));
  } catch (e) {
    // the commit is there already and pushed (commitChanges pushes an unpushed one itself): only the PR is left
    if (!/^nothing to commit/.test((e as Error).message)) throw e;
    committed = { tested: "nothing new since the last push" };
  }
  if (!o.json) {
    if (committed.ruff) ctx.out(committed.ruff);
    if (committed.tested) ctx.out(`tests before the commit: ${committed.tested}`);
    if (committed.sha) ctx.out(committed.files ? `committed ${committed.sha} on ${branch} and pushed` : `pushed ${committed.sha} on ${branch} (nothing new to commit)`);
  }
  const { createPr } = await import("./pr.js");
  const pr = JSON.parse(await createPr(ctx, { summaryText: o.summaryText ?? o.subject, target, anyway: true, json: true, ...(type ? { kind: type } : {}) })) as { id: number; url: string; action: string; requiredEmpty?: string[]; note?: string };
  // on a branch that was there already: createPr says when its branches.targets rule and its branch point differ
  if (pr.note && !note && !o.json) ctx.out(`note: ${pr.note}`);
  note ||= pr.note ?? "";
  const tested = committed.tested ?? "none: the tests were skipped (tell the user)";
  // the team's integration test for this branch (Robot or a functional pipeline in team.yaml): the agent offers it after the PR
  const { pendingFunctionalTest } = await import("./prPendingTest.js");
  // what the PR is compared with: the target of this call, else the branch's branches.targets rule, else the default branch
  const versus = target ?? branchTargetFor(team, branch)?.target ?? (originDefaultBranch(root) || "main");
  const files = git(root, ["diff", "--name-only", `origin/${versus}...HEAD`], { allowFail: true }).split("\n").filter(Boolean);
  // the size of the PR's diff and its whitespace-only lines: the agent takes those out, the reviewer reads less
  const { diffSize, diffSizeLine } = await import("./diffSize.js");
  const mb = git(root, ["merge-base", `origin/${versus}`, "HEAD"], { allowFail: true }).trim();
  const size = mb ? diffSize(root, mb) : undefined;
  const integration = pendingFunctionalTest(root, team, { files, branch, nl: team.language === "nl" });
  const notTested = ["the whole suite (CI runs it)", ...(integration ? [integration.what] : []), ...(pr.requiredEmpty?.length ? [`template still empty: ${pr.requiredEmpty.join(", ")} (aihub pr fill)`] : [])].join("; ");
  const integrationPart = integration?.command ? `integration test: ${integration.command}` : "integration test: none set for this repository (team.yaml robot or pipelines)";
  if (o.json) return JSON.stringify({ ...pr, ...(note ? { note } : {}), branch, sha: committed.sha, tested, ruff: committed.ruff, notTested, ...(integration ? { integration } : {}), ...(size ? { diff: size } : {}) });
  return `PR !${pr.id} ${pr.action}: ${pr.url} | tested: ${tested}${committed.ruff ? `; ${committed.ruff}` : ""} | not tested: ${notTested} | ${integrationPart}${size ? ` | ${diffSizeLine(size)}` : ""}`;
}
