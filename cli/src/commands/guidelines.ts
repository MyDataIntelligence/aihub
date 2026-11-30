import { parse } from "../lib/args.js";
import type { Ctx } from "../lib/context.js";
import { AihubError } from "../lib/errors.js";
import { guidelinesCheck, guidelinesLint, guidelinesShow } from "../lib/guidelines.js";
import { reportInit, runGuidelinesInit } from "../lib/init.js";
import { importGuidelines, personalSettings, savePersonalDir } from "../lib/personalGuidelines.js";

export const USAGE = "usage: aihub guidelines show --paths <file>[,<file>...] [--json] | guidelines check [--base <branch>] [--json] | guidelines lint [--json] | guidelines init [--only python,logging,...] [--language nl|en] [--no-pr] | guidelines import <folder|zip> [--to <personal folder>] [--force]";

/** Exit code 1 after the findings were printed: the check found violations on the changed lines. */
class Violations extends AihubError {
  readonly exitCode = 1;
}

/**
 * aihub guidelines show: the rules for the files you are about to change (AGENTS.md nearest first, CLAUDE.md, copilot
 * instructions, .instructions.md with applyTo, team.yaml guidelines). aihub guidelines check: the changed files and lines of
 * the branch against its target, the team's linters on them, and the rules for those files; exit 1 on violations.
 */
export async function run(argv: string[], ctx: Ctx): Promise<void> {
  const [sub, ...rest] = argv;
  const p = parse(rest, { paths: { type: "string", multiple: true }, base: { type: "string" }, json: { type: "boolean" }, only: { type: "string" }, language: { type: "string" }, "no-pr": { type: "boolean" }, repo: { type: "string" }, to: { type: "string" }, force: { type: "boolean" } }, true);
  if (sub === "show") {
    const paths = [...(p.values.paths ?? []), ...p.positionals].flatMap((s) => String(s).split(",")).map((s) => s.trim()).filter(Boolean);
    return void ctx.out(guidelinesShow(ctx, { paths, json: p.values.json }));
  }
  if (sub === "check") {
    const r = await guidelinesCheck(ctx, { base: p.values.base, json: p.values.json });
    ctx.out(r.text);
    // a test switched off to get green: one fact line next to the findings (it does not change the exit code)
    if (!p.values.json) {
      try {
        const { repoRoot, originDefaultBranch } = await import("../lib/git.js");
        const root = repoRoot(ctx.cwd);
        const { switchedOffIn, switchedOffNote } = await import("../lib/testGuard.js");
        // against the merge base, so the newer commits of the target do not count as this change
        const { tryGit } = await import("../lib/gitx.js");
        const target = p.values.base ?? `origin/${originDefaultBranch(root)}`;
        const base = tryGit(root, ["merge-base", "HEAD", target]).out.trim();
        const note = base ? switchedOffNote(switchedOffIn(root, { base })) : undefined;
        if (note) ctx.out(note);
      } catch {
        // no repository or no base: nothing to compare
      }
    }
    if (r.code !== 0 && !p.values.json) throw new Violations("guideline violations on the changed lines: fix them, then run aihub guidelines check again");
    return;
  }
  if (sub === "init") {
    const only = String(p.values.only ?? "").split(",").map((x) => x.trim()).filter(Boolean);
    const r = await runGuidelinesInit(ctx, { repo: p.values.repo as string | undefined, noPr: !!p.values["no-pr"], language: p.values.language as string | undefined, only: only.length ? only : undefined });
    for (const l of reportInit(r)) ctx.out(l);
    return;
  }
  if (sub === "import") {
    const source = p.positionals[0];
    if (!source) throw new AihubError("usage: aihub guidelines import <folder|zip> [--to <personal folder>] [--force]");
    const current = personalSettings(ctx.env)?.dir;
    const to = (p.values.to as string | undefined) ?? current;
    if (!to) throw new AihubError("no personal guidelines folder yet: pass --to <folder> (for example --to ~/guidelines); aihub remembers it in its settings");
    const r = importGuidelines(source, to, { force: !!p.values.force });
    const lines = [`imported ${r.written.length} file(s) into ${r.dir}${r.repos.length ? ` (per repository: ${r.repos.join(", ")})` : ""}`];
    for (const w of r.written) lines.push(`  ${w}`);
    for (const k of r.skipped) lines.push(`skipped  ${k.path} (${k.reason})`);
    if (!current || p.values.to) lines.push(`personal guidelines folder set in ${savePersonalDir(ctx.env, r.dir)}`);
    lines.push("these rules now come with aihub guidelines show/check in those repositories, beside the repository's own (the repository wins on the same file name); check them: aihub guidelines lint");
    for (const l of lines) ctx.out(l);
    return;
  }
  if (sub === "lint") {
    const r = guidelinesLint(ctx, { json: p.values.json });
    ctx.out(r.text);
    if (r.code !== 0 && !p.values.json) throw new Violations("fix the guidance files so their rules reach the agent, then run aihub guidelines lint again");
    return;
  }
  throw new AihubError(USAGE);
}
