import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { git, hasRef, originDefaultBranch } from "./git.js";
import { branchTargetFor, defaultTargetFor, type TeamConfig } from "./team.js";
import { missingSetting } from "./team-guide.js";

/**
 * The branch a feature branch was cut from, when team.yaml does not name the target: local git only (no fetch).
 * Candidates: origin/HEAD, the protected branches of team.yaml, the upstream (branch.<b>.merge) and what the reflogs
 * say ("branch: Created from X", "checkout: moving from X to <b>"). The winner is the candidate whose merge-base with
 * HEAD is closest to HEAD (fewest commits of HEAD after it). Among those that are equally close: what the branch itself says
 * (its upstream or reflog) wins, then staging (the integration branch), and only then the tip that moved on least. Without
 * that order a branch cut from staging while staging and main were on the same commit came out as main: main moves on
 * less, so it looked "closer".
 * A tie, or no merge-base at all, is not guessed: MissingTeamSetting (exit 3) before anything is created.
 */
export interface DerivedTarget {
  target: string;
  /** "default branch" when only origin/HEAD was a candidate, else "branch point" */
  how: "branch point" | "default branch";
}

const KEY = "repositories[0].defaultTarget";
const HINT = " (or pass --target <branch> for this one call)";
const cacheFile = (env: NodeJS.ProcessEnv) => join(env.AIHUB_HOME || join(homedir(), ".aihub"), "base-branch.json");

function readCache(env: NodeJS.ProcessEnv): Record<string, DerivedTarget> {
  try {
    return JSON.parse(readFileSync(cacheFile(env), "utf8")) as Record<string, DerivedTarget>;
  } catch {
    return {};
  }
}

function lastMatch(text: string, re: RegExp): string | undefined {
  let found: string | undefined;
  for (const l of text.split("\n")) {
    const m = re.exec(l.trim());
    if (m) found = m[1];
  }
  return found;
}

/** Branch names (without origin/) that local knowledge says this branch came from. */
function localOrigins(root: string, branch: string): string[] {
  const out: string[] = [];
  const merge = git(root, ["config", "--get", `branch.${branch}.merge`], { allowFail: true }).trim().replace(/^refs\/heads\//, "");
  if (merge) out.push(merge);
  // oldest entry of the branch's own reflog: "branch: Created from origin/develop"
  const created = lastMatch(git(root, ["log", "-g", "--format=%gs", `refs/heads/${branch}`], { allowFail: true }), /^branch: Created from (\S+)$/);
  if (created && created !== "HEAD") out.push(created.replace(/^(refs\/remotes\/)?origin\//, "").replace(/^refs\/heads\//, ""));
  // the HEAD reflog when the branch was first checked out: "checkout: moving from develop to feature/1-x"
  const esc = branch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const moved = lastMatch(git(root, ["log", "-g", "--format=%gs", "-n", "500", "HEAD"], { allowFail: true }), new RegExp(`^checkout: moving from (\\S+) to ${esc}$`));
  // only when the branch's own reflog does not name its start: "moving from main" just says where HEAD was when a branch was
  // created from origin/staging, and would make main a second, equally close candidate
  if (moved && (!created || created === "HEAD")) out.push(moved);
  return [...new Set(out)].filter((b) => b !== branch && !/^[0-9a-f]{7,40}$/.test(b));
}

/** [commits of the candidate after the merge-base, commits of HEAD after it along its own first-parent line]; undefined without a merge-base. */
function distance(root: string, ref: string): [number, number] | undefined {
  const out = git(root, ["rev-list", "--left-right", "--count", `${ref}...HEAD`], { allowFail: true }).trim();
  const m = /^(\d+)\s+(\d+)$/.exec(out);
  if (!m) return undefined;
  // the branch's own line of work: a merge of another branch into it (main merged into a feature cut from staging) is not work after that branch
  const own = git(root, ["rev-list", "--first-parent", "--count", `${ref}..HEAD`], { allowFail: true }).trim();
  return [Number(m[1]), /^\d+$/.test(own) ? Number(own) : Number(m[2])];
}

/**
 * The target of `branch` (checked out in `root`): team.yaml when it names one (no git call), else derived. In team.yaml
 * the `branches.targets` rule for the branch name comes first (`rule` is its pattern), then the repository's defaultTarget.
 * undefined: no local candidate at all (the caller falls back to the remote default).
 */
export function targetFor(ctx: { env: NodeJS.ProcessEnv }, root: string, branch: string, team: TeamConfig, repo: string): DerivedTarget | { target: string; how: "team.yaml"; rule?: string } | undefined {
  const rule = branchTargetFor(team, branch);
  if (rule) return { target: rule.target, how: "team.yaml", rule: rule.pattern };
  const set = defaultTargetFor(team, repo);
  if (set) return { target: set, how: "team.yaml" };
  return deriveTarget(ctx, root, branch, team);
}

/**
 * `also`: one more candidate (the target a `branches.targets` rule names). Among equally close candidates it wins unless
 * the branch itself names another one, so only a branch that really started elsewhere is derived as cut from elsewhere.
 */
export function deriveTarget(ctx: { env: NodeJS.ProcessEnv }, root: string, branch: string, team: TeamConfig, also?: string): DerivedTarget | undefined {
  const head = git(root, ["rev-parse", "HEAD"], { allowFail: true }).trim();
  const id = `${root}#${branch}#${head}${also ? `#${also}` : ""}`;
  const cached = readCache(ctx.env)[id];
  if (cached) return cached;
  const def = originDefaultBranch(root);
  const local = localOrigins(root, branch);
  const names = [...new Set([def, ...(team.branches?.protected ?? []).filter((p) => !/[*?]/.test(p)), ...local, ...(also ? [also] : [])].filter((b) => b && b !== branch))];
  const refs = names.map((name) => ({ name, ref: hasRef(root, `origin/${name}`) ? `origin/${name}` : hasRef(root, name) ? name : undefined }));
  // one candidate: no distances to compare; the merge-base check below decides (two git processes less)
  const alone = refs.filter((r) => r.ref).length === 1;
  const scored = refs
    .map(({ name, ref }) => {
      const d = ref ? (alone ? ([0, 0] as [number, number]) : distance(root, ref)) : undefined;
      return d && ref ? { name, ref, behind: d[0], ahead: d[1], local: local.includes(name) } : undefined;
    })
    .filter((x): x is NonNullable<typeof x> => !!x);
  if (!scored.length) {
    if (def) throw missingSetting(KEY, names, HINT); // origin/HEAD exists but shares no history with this branch
    return undefined;
  }
  scored.sort((a, b) => a.ahead - b.ahead || a.behind - b.behind);
  const closest = scored.filter((s) => s.ahead === scored[0].ahead);
  const said = closest.filter((s) => s.local);
  const pool = said.length ? said : closest;
  const staging = said.length ? undefined : ((also && closest.find((s) => s.name === also)) || closest.find((s) => s.name === "staging"));
  const leastMoved = pool.filter((s) => s.behind === Math.min(...pool.map((p) => p.behind)));
  const win = said.length === 1 ? said[0] : staging ?? (leastMoved.length === 1 ? leastMoved[0] : undefined);
  if (!win) throw missingSetting(KEY, leastMoved.map((s) => s.name), HINT);
  // the closest candidate shares no history with HEAD: then none does (rev-list counts work without a merge-base)
  if (!git(root, ["merge-base", "HEAD", win.ref], { allowFail: true }).trim()) throw missingSetting(KEY, scored.map((s) => s.name), HINT);
  const result: DerivedTarget = { target: win.name, how: scored.length === 1 && win.name === def ? "default branch" : "branch point" };
  try {
    const all = readCache(ctx.env);
    const keep = Object.fromEntries(Object.entries(all).slice(-200));
    mkdirSync(join(cacheFile(ctx.env), ".."), { recursive: true });
    writeFileSync(cacheFile(ctx.env), JSON.stringify({ ...keep, [id]: result }), "utf8");
  } catch {
    /* only costs a later call */
  }
  return result;
}

/** The note on a result line, when the target was not given and not in team.yaml. */
export const derivedNote = (t: { target: string; how: string } | undefined): string => (t && t.how === "branch point" ? `target: ${t.target} (derived from the branch point)` : "");

/** The text of a `note:` line: a `branches.targets` rule chose the target while the branch was cut from another branch. */
export const cutElsewhereText = (branch: string, from: string, rule: string, target: string): string =>
  `${branch} was cut from ${from}, but team.yaml branches.targets sends "${rule}" to ${target}: the pull request goes to ${target} (another target for this one call: --target <branch>)`;

/**
 * The note for a pull request whose target a `branches.targets` rule chose while the branch was cut from another branch (a
 * feature/x made from main, feature/* goes to staging). Never a stop or a question: "" without a rule, when the branch
 * point is the rule's target, when the branch point is not clear, or when the rule's target is not in this clone.
 */
export function cutElsewhereNote(ctx: { env: NodeJS.ProcessEnv }, root: string, branch: string, team: TeamConfig, t: { target: string; rule?: string } | undefined): string {
  if (!t?.rule) return "";
  try {
    const from = deriveTarget(ctx, root, branch, team, t.target)?.target;
    if (!from || from === t.target) return "";
    // the rule's target is unknown here (not fetched): nothing to compare the branch point with
    if (!hasRef(root, `origin/${t.target}`) && !hasRef(root, t.target)) return "";
    return cutElsewhereText(branch, from, t.rule, t.target);
  } catch {
    return "";
  }
}
