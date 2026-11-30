/**
 * New Set… (the left menu) and Open as Set… (repositories ticked in the left menu): the questions — which repositories, which
 * branch, which story. The work is aihub.bar.openReposAsSet (clone what is not on this PC, one story is one set, the set in a
 * new window, Undo); this file builds its argument. No vscode.
 */
import type { OpenReposArg, OpenReposResult, SetRepoArg } from "./openReposAsSet";

/** A repository of the set as the questions know it: on this PC (its clone), or on Azure DevOps (to clone). */
export interface NewSetRepo {
  name: string;
  /** its clone folder; undefined when it is cloned first */
  path?: string;
  project?: string;
  remoteUrl?: string;
}

/** The branch of one repository in "a branch per repository": an existing one by name, or a new one typed in the picker (from its target). */
export type PerRepoBranch = string | { newBranch: string; from?: string };

/**
 * The argument of aihub.bar.openReposAsSet. `all`: one new branch for every repository (made from each one's target branch);
 * else a branch per repository (`branches`, by name): an existing one, or a new one typed in the picker. The set opens in a new window.
 */
export function openReposArgOf(repos: NewSetRepo[], choice: { all: string } | { branches: Record<string, PerRepoBranch> }, story?: number): OpenReposArg {
  const per = (b: PerRepoBranch): Partial<SetRepoArg> => (typeof b === "string" ? { branch: b } : { newBranch: b.newBranch, ...(b.from ? { from: b.from } : {}) });
  const one = (r: NewSetRepo): SetRepoArg => ({ name: r.name, ...(r.project ? { project: r.project } : {}), ...(r.remoteUrl && !r.path ? { remoteUrl: r.remoteUrl } : {}), ...("branches" in choice ? per(choice.branches[r.name]) : {}) });
  return { repos: repos.map(one), ...("all" in choice ? { newBranch: choice.all } : {}), ...(story ? { story } : {}), window: "new" };
}

/**
 * The row "New Branch <name>" of the branch picker when the typed text is a valid branch name that does not exist yet (any case),
 * else nothing: a typed name is never dropped or swapped for another branch (the set would open on that one).
 */
export function newBranchRow(typed: string, existing: readonly string[], from: string, valid: (name: string) => boolean): { label: string; description: string; newBranch: string } | undefined {
  const v = typed.trim();
  if (!v || v.endsWith("/") || !valid(v) || existing.some((e) => e.toLowerCase() === v.toLowerCase())) return undefined;
  return { label: `$(add) New Branch ${v}`, description: `from ${from}`, newBranch: v };
}

/** The Azure DevOps repositories that are not on this PC yet (by name), sorted, for "Clone from Azure DevOps…". */
export function notOnThisPc<T extends { name: string }>(remote: T[], local: { name: string }[]): T[] {
  const have = new Set(local.map((l) => l.name.toLowerCase()));
  return remote.filter((r) => !have.has(r.name.toLowerCase())).sort((a, b) => a.name.localeCompare(b.name));
}

/** The paths of `{ repos }` (Open as Set… from the left menu), as keys to tick. */
export function preTicked(arg: unknown): Set<string> {
  const repos = arg && typeof arg === "object" && Array.isArray((arg as { repos?: unknown }).repos) ? ((arg as { repos: unknown[] }).repos.filter((p) => typeof p === "string") as string[]) : [];
  return new Set(repos.map((p) => p.replace(/[\\/]+$/, "").toLowerCase()));
}

// ---- free task: a set without a story ---------------------------------------------------------------------------------

/** "orders export with a header" -> "orders-export-with-a-header" (lower case, letters and digits, at most 48 characters). */
export function slugOf(title: string): string {
  const s = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return s.slice(0, 48).replace(/-+$/, "") || "task";
}

/** The branch a free task proposes: <prefix><slug of the title> (feature/ by default). */
export const taskBranchName = (title: string, prefix = "feature/") => `${prefix}${slugOf(title)}`;

/**
 * The extra rows of the Open Story picker: "Start a free task: '<text>'" when what was typed is no story number and no story
 * matches it, and always "Free task… (no story)". `matches`: the labels of the stories the picker shows now.
 */
export function freeTaskRows(typed: string, matches: readonly string[]): { label: string; description: string; task: string }[] {
  const v = typed.trim();
  const rows: { label: string; description: string; task: string }[] = [];
  const isNumber = /^#?\d+$/.test(v);
  const words = v.toLowerCase().split(/\s+/).filter(Boolean);
  const storyMatch = matches.some((m) => words.every((w) => m.toLowerCase().includes(w)));
  if (v && !isNumber && !storyMatch) rows.push({ label: `$(add) Start a free task: '${v}'`, description: "a set of worktrees without a story", task: v });
  rows.push({ label: "$(edit) Free task… (no story)", description: "a set for your own task: a title, repositories, a branch, instructions", task: "" });
  return rows;
}

// ---- a new branch: its name and its base ---------------------------------------------------------------------------

const INTEGRATION = /^(main|master|staging|develop|dev|release)$/i;

/**
 * What the "New branch name" field starts with: the current branch (the cursor at its end, so "-2" is all there is to type), or
 * only the team's prefix when the current branch is main, staging and the like.
 */
export function prefilledBranch(current: string | undefined, prefix = "feature/"): string {
  const c = (current ?? "").trim();
  return !c || INTEGRATION.test(c) ? prefix : c;
}

/** The first free name: <name>-2, <name>-3, ... (any case), for "exists already, use <name>-2?". */
export function nextFreeName(name: string, existing: readonly string[]): string {
  const have = new Set(existing.map((e) => e.toLowerCase()));
  // "x-2" exists: the next one is "x-3", not "x-2-2"
  const m = /^(.*)-(\d+)$/.exec(name);
  const stem = m ? m[1] : name;
  for (let i = m ? Number(m[2]) + 1 : 2; i < 1000; i++) if (!have.has(`${stem}-${i}`.toLowerCase())) return `${stem}-${i}`;
  return `${stem}-${Date.now()}`;
}

/**
 * The bases a new branch can start from, in order: the last one chosen for this repository, the branch team.yaml names as its
 * target, staging when the remote has it, then main (or master), then the current branch. The first is the default.
 */
export function branchBases(o: { remote: readonly string[]; current?: string; teamTarget?: string; last?: string; derivedFromCurrent?: boolean }): string[] {
  const has = (b: string) => o.remote.some((r) => r.toLowerCase() === b.toLowerCase());
  const out: string[] = [];
  const add = (b: string | undefined) => {
    if (b && !out.some((x) => x.toLowerCase() === b.toLowerCase())) out.push(b);
  };
  // a name made from the current branch: "from <current>" first
  if (o.derivedFromCurrent) add(o.current);
  if (o.last && (has(o.last) || o.last === o.current)) add(o.last);
  add(o.teamTarget && has(o.teamTarget) ? o.teamTarget : undefined);
  if (has("staging")) add("staging");
  for (const d of ["main", "master"]) if (has(d)) add(d);
  add(o.current);
  return out;
}

/**
 * The rows of the branch picker for a typed name that does not exist yet: one "New Branch <name>" row per base (the first is the
 * default), then "from other branch…". An existing name (any case) gives one row that says so and proposes <name>-2.
 */
export function newBranchRows(typed: string, existing: readonly string[], bases: readonly string[], valid: (name: string) => boolean): { label: string; description: string; newBranch?: string; from?: string; other?: boolean; exists?: string }[] {
  const v = typed.trim();
  if (!v || v.endsWith("/") || !valid(v)) return [];
  const same = existing.find((e) => e.toLowerCase() === v.toLowerCase());
  if (same) {
    const free = nextFreeName(v, existing);
    return [{ label: `$(warning) ${same} exists already`, description: `New Branch ${free} instead?`, newBranch: free, from: bases[0], exists: same }];
  }
  return [
    ...bases.map((b, i) => ({ label: `$(add) New Branch ${v}`, description: `from ${b}${i === 0 ? " (default)" : ""}`, newBranch: v, from: b })),
    { label: `$(add) New Branch ${v}`, description: "from other branch…", newBranch: v, other: true },
  ];
}

// ---- after the set is made: what is in it --------------------------------------------------------------------------

/**
 * "Set: 3 repos" and a line per repository with its branch; every repository that was asked for but is not in the set, with
 * its reason (the CLI's, else "no answer for it"), so nothing is skipped without a word.
 */
export function setSummary(asked: readonly string[], res: { repos: { repo: string; ok: boolean; branch: string; state?: string; error?: string }[] }): { text: string; missing: { repo: string; why: string }[] } {
  const ok = res.repos.filter((r) => r.ok);
  const missing: { repo: string; why: string }[] = [];
  for (const name of asked) {
    const row = res.repos.find((r) => r.repo.toLowerCase() === name.toLowerCase());
    if (!row) missing.push({ repo: name, why: "aihub gave no answer for it, so it is not in the set" });
    // a failure aihub reported (it has a state) was already in the message before the window opened, with its fix: not twice
    else if (!row.ok && !row.state) missing.push({ repo: name, why: row.error || "it could not be added" });
  }
  const text = `Set: ${ok.length} ${ok.length === 1 ? "repo" : "repos"} — ${ok.map((r) => `${r.repo} (${r.branch})`).join(", ")}`;
  return { text, missing };
}
