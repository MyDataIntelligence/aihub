/**
 * The pull request title from team.yaml `pullRequest.title`: {storyId} {storyTitle} {branch} {summary} {type}.
 * {summary} is the first sentence of the PR summary (what the PR does), {type} the conventional type (feat, fix, docs, chore).
 */
export const fillTitle = (pattern: string, v: { storyId?: number; storyTitle?: string; branch: string; summary?: string; type?: string }): string =>
  pattern
    .replace(/\{storyId\}/g, v.storyId ? String(v.storyId) : "")
    .replace(/\{storyTitle\}/g, v.storyTitle ?? "")
    .replace(/\{branch\}/g, v.branch)
    .replace(/\{summary\}/g, v.summary ?? "")
    .replace(/\{type\}/g, v.type ?? "")
    .replace(/^[\s:\-–]+/, "")
    .trim();

/** A summary sentence as a title: no end stop, at most 80 characters (cut at a word). */
export function shortTitle(sentence: string): string {
  const t = sentence.replace(/\s+/g, " ").trim().replace(/[.!]+$/, "");
  if (t.length <= 80) return t;
  // a long sentence: its first clause ("X now handles Y: such a day ..." -> "X now handles Y") when that says enough
  const clause = /^(.{20,80}?)\s*(?:[:;]| - | – |, (?:so|zodat|waardoor|because|omdat)\b)/.exec(t)?.[1];
  if (clause) return clause.replace(/[\s,;:]+$/, "");
  const cut = t.slice(0, 80);
  return (cut.lastIndexOf(" ") > 40 ? cut.slice(0, cut.lastIndexOf(" ")) : cut).replace(/[\s,;:]+$/, "");
}

const TYPE_OF: Record<string, string> = { feat: "feat", feature: "feat", fix: "fix", bugfix: "fix", hotfix: "fix", docs: "docs", doc: "docs", chore: "chore", refactor: "refactor", ci: "ci", build: "build", test: "test", perf: "perf" };

/** The conventional type: given, else the first commit's ("feat: ..."), else the branch prefix ("bugfix/..."), else feat. */
export function conventionalType(o: { type?: string; firstCommit?: string; branch: string }): string {
  if (o.type) return o.type;
  const c = /^(\w+)(\([^)]*\))?!?:/.exec(o.firstCommit ?? "")?.[1]?.toLowerCase();
  if (c && TYPE_OF[c]) return TYPE_OF[c];
  const b = /^([a-z]+)\//i.exec(o.branch)?.[1]?.toLowerCase();
  return (b && TYPE_OF[b]) || "feat";
}

/**
 * The title aihub gives a pull request (pr create, and pr update/fill while the title is aihub's): --title, else the team
 * pattern, else "<id> <story title>", else the PR summary's first sentence, else the first commit, else the branch. A pattern
 * that names the story (or the summary) is only used when that is known, so a title is never ": ".
 */
export function prTitle(o: { given?: string; pattern?: string; storyId?: number; storyTitle?: string; branch: string; firstCommit?: string; summary?: string; type?: string }): string {
  if (o.given) return o.given;
  const firstSubject = o.firstCommit?.replace(/^\w+(\([^)]*\))?!?:\s*/, "").replace(/\s*\(AB#\d+\)$/, "").trim();
  const longCut = !!o.summary && o.summary.replace(/\s+/g, " ").trim().replace(/[.!]+$/, "").length > 80 && !/^(.{20,80}?)\s*(?:[:;]| - | – |, (?:so|zodat|waardoor|because|omdat)\b)/.test(o.summary.replace(/\s+/g, " ").trim());
  const summary = o.summary?.trim() ? (longCut && firstSubject ? firstSubject : shortTitle(o.summary)) : undefined;
  const plain = o.storyId && o.storyTitle ? `${o.storyId} ${o.storyTitle}` : (summary ?? o.firstCommit ?? o.branch);
  if (!o.pattern?.trim()) return plain;
  if (/\{story(Id|Title)\}/.test(o.pattern) && !(o.storyId && o.storyTitle)) return plain;
  if (/\{summary\}/.test(o.pattern) && !summary) return plain;
  const type = /\{type\}/.test(o.pattern) ? conventionalType({ type: o.type, firstCommit: o.firstCommit, branch: o.branch }) : undefined;
  return fillTitle(o.pattern, { storyId: o.storyId, storyTitle: o.storyTitle, branch: o.branch, summary, type }) || plain;
}
