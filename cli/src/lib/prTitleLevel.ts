import { globMatch } from "./glob.js";
import { isNothing } from "./prActions.js";
import { classOfValue, rulesIn, suggest, type Facts, type Suggestion } from "./prFill.js";
import type { TeamConfig } from "./team.js";
import { parseSections } from "./templates.js";

/**
 * team.yaml `pullRequest.titleReleaseLevel`: the release level in the PR title ("[Release minor] Daily export"). aihub pr
 * create, update and fill add it when it is missing, derived from the change type (feature -> minor, a fix or technical change
 * -> patch, major only on a clear sign of a breaking change). A level already in the title is never overwritten silently.
 * Nothing team-specific in here: the format, the levels and the branches come from team.yaml.
 */

export interface TitleLevelConfig {
  /** "[Release {level}] {title}" */
  format: string;
  /** ["major", "minor", "patch"] (the validation's list wins when it has one) */
  levels: string[];
  /** globs of target branches; empty: every PR whose template has a required section */
  targetBranches: string[];
  /** change type (lower case) -> level, over the default */
  levelPerChangeType: Record<string, string>;
  /** where the levels come from when a validation file names them */
  source?: string;
}

export const LEVEL_FIELD = "Release level";
export const DEFAULT_FORMAT = "[Release {level}] {title}";
export const DEFAULT_LEVELS = ["major", "minor", "patch"];

/** The configuration: on by default (the user: "moet gewoon standaard aan"), off only with `enabled: false`. */
export function titleLevelConfig(team: TeamConfig): TitleLevelConfig | undefined {
  const c = team.pullRequest?.titleReleaseLevel ?? {};
  if (c.enabled === false) return undefined;
  const format = typeof c.format === "string" && c.format.includes("{level}") ? c.format : DEFAULT_FORMAT;
  const levels = Array.isArray(c.levels) && c.levels.length ? c.levels.map(String) : DEFAULT_LEVELS;
  const per: Record<string, string> = {};
  for (const [k, v] of Object.entries(c.levelPerChangeType ?? {})) per[k.toLowerCase()] = String(v);
  return { format, levels, targetBranches: Array.isArray(c.targetBranches) ? c.targetBranches.map(String) : [], levelPerChangeType: per };
}

/** Does it apply to a PR to this branch: a listed branch, or (no list) a template with a required section (release metadata). */
export function appliesTo(cfg: TitleLevelConfig, target: string, templateHasRequired: boolean): boolean {
  return cfg.targetBranches.length ? cfg.targetBranches.some((g) => g === target || globMatch(g, target)) : templateHasRequired;
}

/** The text before {level} ("[Release"): what a validation script searches for. */
export const levelMarker = (cfg: TitleLevelConfig): string => cfg.format.split("{level}")[0].replace(/\{title\}/g, "").trim();

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The level part of the format as a regex: "[Release minor]" (any word as level, so a wrong level is seen too). */
function levelRe(cfg: TitleLevelConfig): RegExp {
  const [before, after = ""] = cfg.format.replace(/\{title\}/g, "\u0000").split("{level}");
  const pre = before.split("\u0000").join("").trim();
  const post = after.split("\u0000")[0].trim();
  return new RegExp(`${esc(pre).replace(/\\? /g, "\\s*")}\\s*([A-Za-z][\\w-]*)\\s*${esc(post)}`, "i");
}

/** The level in a title, as written ("minor"); undefined when the title has none. */
export function levelInTitle(title: string, cfg: TitleLevelConfig): string | undefined {
  return levelRe(cfg).exec(title)?.[1];
}

/** The title without its level part ("[Release minor] x" -> "x"). */
export function withoutLevel(title: string, cfg: TitleLevelConfig): string {
  return title.replace(levelRe(cfg), "").replace(/\s{2,}/g, " ").replace(/^[\s:\-–]+|[\s:\-–]+$/g, "").trim();
}

/** The title with this level, in the team's format; a level already there is replaced (only when the user set it). */
export function withLevel(title: string, level: string, cfg: TitleLevelConfig): string {
  const bare = withoutLevel(title, cfg);
  const filled = cfg.format.replace(/\{level\}/g, level);
  return (filled.includes("{title}") ? filled.replace(/\{title\}/g, bare) : `${filled} ${bare}`).replace(/\s{2,}/g, " ").trim();
}

/** The validation's levels win (a script that checks `[Release (major|minor|patch)]`). */
export function withLevelRules(cfg: TitleLevelConfig, files: { path: string; text: string }[]): TitleLevelConfig {
  const marker = levelMarker(cfg);
  if (!marker) return cfg;
  for (const f of files) {
    const vals = rulesIn(f.text, marker);
    if (vals?.length) return { ...cfg, levels: vals, source: f.path };
  }
  return cfg;
}

/** A clear sign of a breaking change: a `feat!:` commit, BREAKING CHANGE, a breaking/major label, or the story/PR says so. */
export function breakingSign(o: { commits: string[]; labels?: string[]; storyTitle?: string; prTitle?: string; description?: string; changeType?: string }): string | undefined {
  if (o.changeType && /^(breaking|major|breaking change)$/i.test(o.changeType.trim())) return `Change type ${o.changeType}`;
  const c = o.commits.find((x) => /^\w+(\([^)]*\))?!:/.test(x) || /BREAKING[ -]CHANGE/.test(x));
  if (c) return `commit "${c.length > 50 ? c.slice(0, 47) + "..." : c}"`;
  const l = (o.labels ?? []).find((x) => /\b(breaking|major)\b/i.test(x));
  if (l) return `label ${l}`;
  for (const [what, t] of [["story", o.storyTitle], ["PR title", o.prTitle]] as const) if (t && /\bbreaking\b|\bBREAKING\b/i.test(t)) return `the ${what} says breaking`;
  // a "Breaking changes" section (or a "Breaking change: yes" line) with real content
  for (const s of parseSections(o.description ?? "").sections) {
    const body = s.body.replace(/<!--[\s\S]*?-->/g, "").trim();
    if (/\bbreaking\b/i.test(s.heading) && body && !isNothing(body) && !/^(no|nee|none|geen)\b/i.test(body)) return `the PR's ${s.heading} section`;
    const m = /^\s*(?:[-*+]\s+)?breaking(?:\s+change)?s?\s*:\s*(yes|ja|true)\b/im.exec(body);
    if (m) return "the PR says Breaking change: yes";
  }
  return undefined;
}

/** The level for this PR: the most likely one, why, and the other levels. */
export function suggestLevel(cfg: TitleLevelConfig, facts: Facts, changeType?: string, labels?: string[]): Suggestion | undefined {
  const others = (v: string) => cfg.levels.filter((l) => l.toLowerCase() !== v.toLowerCase());
  const pick = (want: string) => cfg.levels.find((l) => l.toLowerCase() === want.toLowerCase());
  const breaking = breakingSign({ commits: facts.commits, labels, storyTitle: facts.storyTitle, prTitle: facts.prTitle, description: facts.description, changeType });
  if (breaking && pick("major")) return { value: pick("major")!, why: breaking, alternatives: others(pick("major")!) };
  let type = changeType?.trim();
  let typeWhy = type ? `Change type ${type}` : "";
  if (!type) {
    const s = suggest({ name: "Change type", allowed: [], free: true, key: "" }, facts);
    if (s) (type = s.value), (typeWhy = s.why);
  }
  if (!type) {
    const v = pick("patch") ?? cfg.levels.at(-1);
    return v ? { value: v, why: "no sign of a feature or a breaking change", alternatives: others(v) } : undefined;
  }
  const own = cfg.levelPerChangeType[type.toLowerCase()];
  const cls = classOfValue(type);
  const want = own ?? (cls === "feature" ? "minor" : cls ? "patch" : /new|nieuw|feature|enhancement/i.test(type) ? "minor" : "patch");
  const v = pick(want);
  if (!v) return undefined;
  return { value: v, why: `${typeWhy} -> ${v}${own ? " (team.yaml levelPerChangeType)" : ""}`, alternatives: others(v) };
}

export interface TitleResult {
  before: string;
  after?: string;
  /** the level in the title, or the one set */
  level?: string;
  why?: string;
  alternatives?: string[];
  /** one line when the title's level does not match the change type */
  mismatch?: string;
}

/**
 * The title after this rule: a missing level is added (the suggestion, or the value set with --set "Release level=...");
 * a level already there stays unless the user set one; a level outside the list is refused; a mismatch is one line.
 */
export function titleWithLevel(title: string, cfg: TitleLevelConfig, facts: Facts, o: { changeType?: string; labels?: string[]; set?: string; prRef?: string | number } = {}): TitleResult {
  const now = levelInTitle(title, cfg);
  if (o.set !== undefined) {
    const v = cfg.levels.find((l) => l.toLowerCase() === o.set!.trim().toLowerCase());
    if (!v) throw new Error(`"${o.set}" is not allowed for ${LEVEL_FIELD}; allowed: ${cfg.levels.join(", ")}`);
    const after = withLevel(title, v, cfg);
    return after === title ? { before: title, level: v } : { before: title, after, level: v, why: "set by you" };
  }
  const s = suggestLevel(cfg, facts, o.changeType, o.labels);
  if (now) {
    const known = cfg.levels.find((l) => l.toLowerCase() === now.toLowerCase());
    const fix = `aihub pr fill${o.prRef ? ` --pr ${o.prRef}` : ""} --set "${LEVEL_FIELD}=${s?.value ?? cfg.levels[0]}"`;
    if (!known) return { before: title, level: now, mismatch: `the title's level "${now}" is not one of ${cfg.levels.join(", ")}; change it: ${fix}` };
    if (s && s.value.toLowerCase() !== now.toLowerCase()) return { before: title, level: now, mismatch: `the title says ${now}, but ${s.why}; left as it is (change it: ${fix})` };
    return { before: title, level: now };
  }
  if (!s) return { before: title };
  return { before: title, after: withLevel(title, s.value, cfg), level: s.value, why: s.why, alternatives: s.alternatives };
}

/** "Title: "x" -> "[Release minor] x" (why; or: patch, major)" for the answer. */
export function titleLine(r: TitleResult): string | undefined {
  if (r.after) return `  Title: "${r.before}" -> "${r.after}" (${r.why}${r.alternatives?.length ? `; or: ${r.alternatives.join(", ")}` : ""})`;
  if (r.mismatch) return `  Title: ${r.mismatch}`;
  return undefined;
}
