import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parse } from "yaml";
import { gitFolders } from "./aihubDir.js";
import { findSet } from "./setInfo.js";
import { hasTeamSources, readCopy, teamRepoFor } from "./teamSource.js";
import { refuseNeverTouchPipeline, registerNeverTouch } from "./never-touch.js";
import { trace } from "./trace.js";

export interface TeamConfig {
  repositories?: { name?: string; defaultTarget?: string }[];
  /** new clones aihub makes; `fetchOldFileVersionsOnlyWhenNeeded` (default true): partial clones, see partialClone.ts */
  clones?: { fetchOldFileVersionsOnlyWhenNeeded?: boolean };
  pullRequest?: {
    template?: string;
    /** title pattern: {storyId} {storyTitle} {branch}; used by aihub pr create (a pattern naming the story only when the story is known) */
    title?: string;
    emptySection?: string;
    optionalSections?: string[];
    /** headings of template sections that list what readers must do themselves after the merge; the CLI refuses vague text there (--as-is overrides) */
    actionSections?: string[];
    /** who the action sections are for, the platform contract (globs; a change there touches users) and where users keep their files (globs per repository); `aihub pr impact` reads it */
    userImpact?: { audience?: string; contractPaths?: string[]; userFiles?: { repository?: string; paths?: string[] }[] };
    /** done by `aihub pr create` right after a new PR exists: story state, auto-complete (only when the target branch has a blocking policy) */
    afterCreate?: { storyState?: string; autoComplete?: boolean };
    /** the release level in the PR title ("[Release minor] ..."), set by pr create/update/fill when missing (lib/prTitleLevel.ts) */
    titleReleaseLevel?: { enabled?: boolean; format?: string; levels?: string[]; targetBranches?: string[]; levelPerChangeType?: Record<string, string> };
  };
  workItems?: {
    storyType?: string;
    /** the Azure DevOps project of the team's stories when it is not the repository's (same organisation) */
    project?: string;
    storyTemplate?: string;
    /** template path per work item type, e.g. Bug and Task (aihub workitem create) */
    templates?: Record<string, string>;
    emptySection?: string;
    /** heading -> ADO field reference name, merged over the defaults */
    sectionFields?: Record<string, string>;
    areaPath?: string;
    iterationPath?: string;
    tags?: string[];
  };
  /**
   * `allowedPrefixes`: the only prefixes of branches aihub makes (default feature/, hotfix/, release/; lib/branchPrefix.ts).
   * `targets`: branch-name pattern -> the branch it goes to (branchTargetFor).
   */
  branches?: { feature?: string; bugfix?: string; allowedPrefixes?: string[]; protected?: string[]; targets?: Record<string, string> };
  commits?: { format?: string; types?: string[]; scope?: string };
  tests?: { command?: string; /** run once in the temporary copy of `browse change verify` before the tests (a venv, pip install -r requirements.txt) */ setup?: string; map?: { source: string | string[]; tests: string | string[] }[]; /** the whole suite, once per commit, only before a PR to these branches */ wholeSuite?: { command: string; beforePrTo?: string[] } };
  cherryPick?: { groups?: Record<string, string[]> };
  /** wiki updates (aihub wiki update): `pageTemplate` is the path of the markdown template a NEW wiki page follows */
  wiki?: { pageTemplate?: string };
  pipelines?: { repository?: string; name?: string; required?: boolean; purpose?: string; yaml?: string; validates?: string[]; requiredTemplates?: string[] }[];
  [k: string]: unknown;
}

export const TEAM_FILE = ".agents/skills/_shared/references/team.yaml";

/** Read a UTF-8 file, dropping a BOM and normalising CRLF. */
/** A text file without BOM and with \n line ends; UTF-16 files (Windows PowerShell `>` and Out-File) are decoded too. */
export function readUtf8(path: string): string {
  const b = readFileSync(path);
  const utf16 = b[0] === 0xff && b[1] === 0xfe ? b.subarray(2) : b[0] === 0xfe && b[1] === 0xff ? Buffer.from(b.subarray(2)).swap16() : undefined;
  return (utf16 ? utf16.toString("utf16le") : b.toString("utf8")).replace(/^﻿/, "").replace(/\r\n/g, "\n");
}

export function loadTeam(repoRoot: string): TeamConfig {
  const team = readTeam(repoRoot);
  // the workspaces aihub never touches (fabric.neverTouchWorkspaces) hold for the rest of this command, whatever reads Fabric
  registerNeverTouch(team);
  return team;
}

function readTeam(repoRoot: string): TeamConfig {
  const p = join(repoRoot, TEAM_FILE);
  if (!existsSync(p)) return teamRepoTeam(repoRoot);
  try {
    return (parse(readUtf8(p)) as TeamConfig) ?? {};
  } catch {
    return {};
  }
}

/**
 * The team file for a folder without starting git: the nearest parent with .git, else the team repository's copy. For the
 * never-touch list in commands that may run outside a repository (no team file: {}).
 */
export function loadTeamNear(cwd: string): TeamConfig {
  for (let d = resolve(cwd), i = 0; i < 40; i++) {
    if (existsSync(join(d, ".git"))) return loadTeam(d);
    const up = dirname(d);
    if (up === d) break;
    d = up;
  }
  const team = teamRepoTeam(cwd);
  registerNeverTouch(team);
  return team;
}

/**
 * A repository without its own team.yaml uses the team repository set with `aihub team init --team-repo` (for its set,
 * else for every repository): the copy kept in the config folder, read without a call. Nothing set: {} (the defaults).
 */
function teamRepoTeam(repoRoot: string, env: NodeJS.ProcessEnv = process.env): TeamConfig {
  if (!hasTeamSources(env)) return {}; // the usual case: one file check, no folder walk
  try {
    const r = teamRepoFor(env, findSet(repoRoot)?.folder);
    const copy = r ? readCopy(env, r) : undefined;
    return copy ? ((parse(copy.content) as TeamConfig) ?? {}) : {};
  } catch {
    return {};
  }
}

/**
 * An agent never starts, retries or approves a pipeline that deploys a workspace in team.yaml fabric.neverTouchWorkspaces
 * (as far as fabric.environments.<ENV>.deployedBy says). Only under an agent; reads the team file of the folder, no process.
 */
export function refuseNeverTouchPipelineAt(cwd: string, what: string, ...refs: (string | number | undefined)[]): void {
  if (!trace.agent) return;
  loadTeamNear(cwd);
  refuseNeverTouchPipeline(what, ...refs);
}

export function defaultTargetFor(team: TeamConfig, repoName: string): string | undefined {
  const repos = team.repositories ?? [];
  const r = repos.find((x) => x.name?.toLowerCase() === repoName.toLowerCase()) ?? (repos.length === 1 && !repos[0].name ? repos[0] : undefined);
  return r?.defaultTarget;
}

/**
 * team.yaml `branches.targets`: the first pattern, in file order, that fits the whole branch name, with its target. In a
 * pattern `*` is any text (also across `/`); everything else is literal.
 * @example branchTargetFor({ branches: { targets: { "feature/*": "staging", "hotfix/*": "main" } } }, "hotfix/7-x") // { pattern: "hotfix/*", target: "main" }
 */
export function branchTargetFor(team: TeamConfig, branch: string | undefined): { pattern: string; target: string } | undefined {
  const rules = team.branches?.targets;
  if (!branch || !rules || typeof rules !== "object" || Array.isArray(rules)) return undefined;
  for (const [pattern, target] of Object.entries(rules)) {
    if (typeof target !== "string" || !target.trim()) continue;
    const literal = pattern.split(/\*+/).map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
    if (new RegExp(`^${literal.join(".*")}$`).test(branch)) return { pattern, target: target.trim() };
  }
  return undefined;
}

/** Where `branch` goes by team.yaml: its `branches.targets` rule, else the repository's `defaultTarget`. */
export function teamTargetFor(team: TeamConfig, repoName: string, branch?: string): string | undefined {
  return branchTargetFor(team, branch)?.target ?? defaultTargetFor(team, repoName);
}

/** The options of a new clone made from `dir` (in or outside a repository): a partial clone (partialClone.ts) unless the team switched it off. */
export function newCloneOptions(dir: string): string[] {
  return loadTeam(gitFolders(dir)?.root ?? dir).clones?.fetchOldFileVersionsOnlyWhenNeeded === false ? [] : ["--filter=blob:none"];
}

export function globToRegExp(glob: string): RegExp {
  const esc = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "@@")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/@@/g, ".*");
  return new RegExp(`^${esc}$`);
}

export const globMatch = (glob: string, name: string): boolean => globToRegExp(glob).test(name);

export function isProtected(team: TeamConfig, branch: string): boolean {
  return (team.branches?.protected ?? []).some((g) => globMatch(g, branch));
}
