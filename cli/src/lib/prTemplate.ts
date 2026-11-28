import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { packRoot } from "./pack.js";
import { findTemplate, headingsMatch, parseSections, TEMPLATE_DIRS, type ResolvedTemplate, type TemplateSource } from "./templates.js";
import type { TeamConfig } from "./team.js";

/**
 * The pull request template of a target branch, one rule for pr create, pr update, a PR made without a clone, the preview and
 * the Team settings page:
 *  1. a branch template (`pull_request_template/branches/<target>.md`) that has its own sections wins, as in Azure DevOps;
 *  2. a branch template that only adds a block (none of the sections of the default template) is put AFTER the default
 *     template: the repository's default (team.yaml `pullRequest.template`, else `pull_request_template.md`), else aihub's own;
 *  3. no branch template: the repository's default;
 *  4. nothing in the repository and no team: aihub's own default template (the team pack's), named as such.
 */

export interface PrTemplate extends ResolvedTemplate {
  /** where each part came from, in the order of the text */
  parts: { path: string; from: ResolvedTemplate["from"] | "aihub" }[];
  /** "branches/staging.md + pull_request_template.md", "pull_request_template.md", "aihub default" */
  source: string;
  /** the headings of the branch template's block: they stay the last part of the description (templates.ts LAST_MARK) */
  blockHeadings?: string[];
}

export const AIHUB_DEFAULT = "aihub default";

/** aihub's own default PR template: the team pack's, in the team's language (nl, else en). */
export function aihubDefaultTemplate(language: unknown): string | undefined {
  try {
    const dir = join(packRoot(), "team-pack", ".azuredevops");
    const en = String(language ?? "").toLowerCase() !== "nl";
    const file = join(dir, en && existsSync(join(dir, "pull_request_template.en.md")) ? "pull_request_template.en.md" : "pull_request_template.md");
    return readFileSync(file, "utf8").replace(/^﻿/, "").replace(/\r\n/g, "\n");
  } catch {
    return undefined;
  }
}

/** "branches/staging.md", "pull_request_template.md"; a path of the team's own choice stays whole */
const short = (p: string) => p.replace(/^((\.azuredevops|\.vsts|docs)\/)?(pull_request_template\/)?(?=pull_request_template\.md$|branches\/)/, "");
const headingsOf = (text: string) => parseSections(text).sections.map((s) => s.heading);
const hasTeam = (team: TeamConfig) => Object.keys(team ?? {}).length > 0;

export function resolvePrTemplate(target: string, src: TemplateSource, team: TeamConfig, o: { aihubDefault?: () => string | undefined } = {}): PrTemplate | undefined {
  const branchCands = TEMPLATE_DIRS.map((d) => (d ? `${d}/` : "") + `pull_request_template/branches/${target}.md`);
  const configured = typeof team?.pullRequest?.template === "string" && team.pullRequest.template.trim() ? [team.pullRequest.template.trim().replace(/^\/+/, "")] : [];
  const defaultCands = [...configured, ...TEMPLATE_DIRS.map((d) => (d ? `${d}/` : "") + "pull_request_template.md")];
  const branch = findTemplate(branchCands, target, src);
  const repoDefault = findTemplate(defaultCands, target, src);
  const aihub = () => {
    const text = (o.aihubDefault ?? (() => aihubDefaultTemplate(team?.language)))();
    return text ? { path: AIHUB_DEFAULT, content: text, from: "aihub" as const } : undefined;
  };
  const one = (t: { path: string; content: string; from: PrTemplate["parts"][number]["from"] }): PrTemplate => ({
    path: t.path,
    content: t.content,
    from: t.from === "aihub" ? "local" : t.from,
    parts: [{ path: t.path, from: t.from }],
    source: t.from === "aihub" ? AIHUB_DEFAULT : short(t.path),
  });
  if (branch) {
    const base = repoDefault ? { ...repoDefault } : aihub();
    const own = headingsOf(branch.content);
    const baseHeads = base ? headingsOf(base.content) : [];
    // the branch template has none of the default's sections: it only adds a block, so the default comes first
    if (base && !own.some((h) => baseHeads.some((b) => headingsMatch(b, h)))) {
      return {
        path: branch.path,
        content: `${base.content.trimEnd()}\n\n${branch.content.trim()}\n`,
        from: branch.from,
        parts: [
          { path: base.path, from: base.from },
          { path: branch.path, from: branch.from },
        ],
        source: `${short(branch.path)} + ${base.from === "aihub" ? AIHUB_DEFAULT : short(base.path)}`,
        blockHeadings: own,
      };
    }
    return one(branch);
  }
  if (repoDefault) return one(repoDefault);
  if (!hasTeam(team)) {
    const d = aihub();
    if (d) return one(d);
  }
  return undefined;
}
