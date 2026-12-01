import type { AdoClient } from "./ado.js";
import type { Facts } from "./prFill.js";
import { titleWithLevel, withLevel, withoutLevel, type TitleLevelConfig } from "./prTitleLevel.js";

/**
 * The PR title follows what the PR does: on every pr create, update and fill aihub writes the title again from its rule
 * (the team pattern, the story, the PR summary) with the right release level. A title someone wrote by hand is never
 * overwritten: only its release level is added (a wrong one is said), and aihub shows the title it would give.
 * Which title is aihub's: the one it wrote last (the PR property `aihub.title`), or, on a PR from before that property,
 * a title aihub's own rule gives (story, summary, first commit, branch).
 */

export const TITLE_PROPERTY = "aihub.title";
const PREVIEW = { "api-version": "7.1-preview.1" };

/** The title aihub wrote last on this PR, or undefined (none yet, or the properties cannot be read). */
export async function aihubTitleOf(client: AdoClient, id: number): Promise<string | undefined> {
  try {
    const r = await client.get<{ value?: Record<string, { $value?: unknown }> }>(`${client.repoPath()}/pullRequests/${id}/properties`, PREVIEW);
    const v = r.value?.[TITLE_PROPERTY]?.$value;
    return typeof v === "string" ? v : undefined;
  } catch {
    return undefined;
  }
}

/** Remembers the title aihub wrote (a failure is no reason to fail the command: the next run falls back on the rule). */
export async function rememberTitle(client: AdoClient, id: number, title: string): Promise<void> {
  try {
    await client.jsonPatch("PATCH", `${client.repoPath()}/pullRequests/${id}/properties`, [{ op: "add", path: `/${TITLE_PROPERTY}`, value: title }], PREVIEW);
  } catch {
    /* best effort */
  }
}

const norm = (t: string) => t.replace(/\s+/g, " ").trim().toLowerCase();

/** Is the current title aihub's: the stored one, else one of the titles aihub's rule gives (level ignored). */
export function ownedByAihub(current: string, stored: string | undefined, candidates: string[], rule?: TitleLevelConfig): boolean {
  const bare = (t: string) => norm(rule ? withoutLevel(t, rule) : t);
  if (stored !== undefined) return bare(current) === bare(stored);
  return candidates.filter(Boolean).some((c) => bare(c) === bare(current));
}

export interface TitlePlan {
  before: string;
  title: string;
  changed: boolean;
  /** aihub's own title (it may write it next time too) */
  owned: boolean;
  /** one line for the answer: old -> new, or why a hand-written title stayed and what aihub would give */
  note?: string;
}

/** The title after this run. `functional` is the title aihub's rule gives now (without a level). */
export function planTitle(o: {
  current: string;
  stored?: string;
  candidates: string[];
  functional: string;
  rule?: TitleLevelConfig;
  facts: Facts;
  changeType?: string;
  labels?: string[];
  set?: string;
  prRef?: number;
}): TitlePlan {
  const owned = ownedByAihub(o.current, o.stored, [...o.candidates, o.functional], o.rule);
  const level = (t: string) => (o.rule ? titleWithLevel(t, o.rule, o.facts, { changeType: o.changeType, labels: o.labels, set: o.set, prRef: o.prRef }) : undefined);
  if (owned) {
    const r = level(o.functional);
    const next = r?.after ?? o.functional;
    const why = r?.why ? ` (${o.rule ? `level: ${r.why}${r.alternatives?.length ? `; or: ${r.alternatives.join(", ")}` : ""}` : ""})` : "";
    if (next === o.current) return { before: o.current, title: next, changed: false, owned };
    return { before: o.current, title: next, changed: true, owned, note: `title: "${o.current}" -> "${next}"${why}` };
  }
  // written by hand: only the level (added when missing, or the one the user set); a proposal when aihub's title differs
  const r = level(o.current);
  const next = r?.after ?? o.current;
  const lvl = r?.level;
  const proposal = o.rule && lvl ? withLevel(o.functional, lvl, o.rule) : o.functional;
  const parts: string[] = [];
  if (next !== o.current) parts.push(`title: "${o.current}" -> "${next}" (level only: ${r?.why}${r?.alternatives?.length ? `; or: ${r.alternatives.join(", ")}` : ""})`);
  if (r?.mismatch) parts.push(`title: ${r.mismatch}`);
  const bare = (t: string) => norm(o.rule ? withoutLevel(t, o.rule) : t);
  if (bare(proposal) !== bare(next)) parts.push(`title written by hand, kept; aihub would give "${proposal}" (take it: aihub pr update${o.prRef ? ` --pr ${o.prRef}` : ""} --title "${proposal.replace(/"/g, "'")}")`);
  return { before: o.current, title: next, changed: next !== o.current, owned, ...(parts.length ? { note: parts.join("; ") } : {}) };
}
