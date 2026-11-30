// The prefixes of the branches aihub makes in a team's repository (port, cherry-pick, story and fix branches, team PRs):
// only those of team.yaml `branches.allowedPrefixes`, by default feature/, hotfix/ and release/. Never port/, aihub/,
// chore/, cherry-pick/ or tmp/ (the user, 29-11: "we gebruiken alleen feature, hotfix of release").
import type { TeamConfig } from "./team.js";

export const DEFAULT_ALLOWED_PREFIXES: readonly string[] = ["feature/", "hotfix/", "release/"];

const short = (b: string) => b.trim().replace(/^refs\/heads\//, "").replace(/^origin\//, "");

/** team.yaml `branches.allowedPrefixes` with a trailing slash each; the default when it is missing or empty. */
export function allowedPrefixes(team?: TeamConfig): string[] {
  const v = (team?.branches as { allowedPrefixes?: unknown } | undefined)?.allowedPrefixes;
  const list = Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x.trim()).map((x) => `${x.trim().replace(/\/+$/, "")}/`) : [];
  return list.length ? list : [...DEFAULT_ALLOWED_PREFIXES];
}

export function hasAllowedPrefix(team: TeamConfig | undefined, branch: string): boolean {
  const b = short(branch);
  return allowedPrefixes(team).some((p) => b.startsWith(p));
}

/**
 * The prefix of a branch aihub makes for work that came from `source` (the branch of the pull request or commit it carries
 * over): the same type when that is allowed (a hotfix stays a hotfix), except release/, which is for releases; otherwise
 * feature/ (or the first allowed prefix when a team does not allow feature/).
 */
export function prefixFor(team: TeamConfig | undefined, source?: string): string {
  const allowed = allowedPrefixes(team);
  if (source) {
    const own = allowed.find((p) => short(source).startsWith(p));
    if (own && own !== "release/") return own;
  }
  return allowed.find((p) => p === "feature/") ?? allowed[0];
}

/**
 * `name` when its prefix is allowed; otherwise the same name with an allowed prefix instead of its own first segment
 * (`chore/aihub-team-pack` -> `feature/aihub-team-pack`, `bugfix/12-x` -> `feature/12-x`).
 */
export function allowedBranch(team: TeamConfig | undefined, name: string, source?: string): string {
  const b = short(name);
  if (hasAllowedPrefix(team, b)) return b;
  const rest = b.includes("/") ? b.slice(b.indexOf("/") + 1) : b;
  return `${prefixFor(team, source)}${rest}`;
}

/** The branch patterns aihub fills in itself (team.yaml or its defaults) whose prefix is not allowed: for aihub doctor. */
export function disallowedPatterns(team: TeamConfig | undefined): { key: string; pattern: string }[] {
  const br = (team?.branches ?? {}) as { feature?: string; bugfix?: string };
  const out: { key: string; pattern: string }[] = [];
  for (const [key, pattern] of [
    ["branches.feature", br.feature],
    ["branches.bugfix", br.bugfix],
  ] as const) {
    if (pattern && !hasAllowedPrefix(team, pattern)) out.push({ key, pattern });
  }
  return out;
}
