import { loadTeam, type TeamConfig } from "./team.js";
import { repoRoot } from "./git.js";

const loadTeamAt = (cwd: string): TeamConfig => loadTeam(repoRoot(cwd));

const NL = /\b(beschrijving|wijzigingen|testen|getest|resultaat|acceptatiecriteria|criteria|waarom|wat|hoe|bewijs|toelichting|gebruiker|context|risico'?s|niet van toepassing|uitgevoerd|functionele)\b/gi;
const EN = /\b(description|changes|tests|testing|tested|result|acceptance|why|what|how|evidence|notes|user|risks|summary|functional)\b/gi;

/** The language of a template or description, from its headings: "nl", "en", or undefined when it does not say. */
export function guessLanguage(text: string | undefined): "nl" | "en" | undefined {
  const heads = String(text ?? "")
    .split(/\r?\n/)
    .filter((l) => /^#{1,6}\s/.test(l))
    .join("\n");
  const nl = (heads.match(NL) ?? []).length;
  const en = (heads.match(EN) ?? []).length;
  return nl > en ? "nl" : en > nl ? "en" : undefined;
}

/** team.yaml `language`; without it the language of the team's template (a Dutch template gets Dutch table headings). */
export function teamLanguage(team: TeamConfig, ...texts: (string | undefined)[]): string | undefined {
  const set = (team as { language?: string }).language;
  if (set) return String(set);
  for (const t of texts) {
    const g = guessLanguage(t);
    if (g) return g;
  }
  return undefined;
}

/**
 * The agent's first line in the team's language (the agent does not read team.yaml): printed by `aihub status` and
 * `aihub story context`, which it runs anyway. English needs no hint.
 */
export function approachHint(cwd: string): string | undefined {
  try {
    return approachFor(cwd);
  } catch {
    return undefined;
  }
}

function approachFor(cwd: string): string | undefined {
  const lang = String(teamLanguage(loadTeamAt(cwd)) ?? "").toLowerCase();
  if (!lang.startsWith("nl")) return undefined;
  return "first line (team language nl), with the real reason, then go on: e.g. `Aanpak: alleen - 1 repo, 2 bestanden` or `Aanpak: 3 subagents (orders, service, fabric) - elk 8+ bestanden`; changed: `Aanpak gewijzigd: alleen -> 1 subagent (PR-tekst) - de Fabric-run duurt 6 min`";
}
