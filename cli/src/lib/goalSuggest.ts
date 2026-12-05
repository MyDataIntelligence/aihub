// `aihub goal suggest`: the goal an end-to-end run starts with, so the chat goes on until it is really reached. The team's
// usual "done": a PR to the target branch with the template filled, the integration test green for the branch and/or PR,
// every functional test with its result in the PR, the PR pipeline green and the threads answered.
import type { PendingTest } from "./prPendingTest.js";

export interface GoalSuggestion {
  text: string;
  criteria: string[];
  /** the line for the chat's own goal (opencode or Claude Code `/goal`) */
  slash: string;
  /** the same goal for aihub (its check and autopilot) */
  set: string;
}

const q = (s: string) => `"${s.replace(/"/g, "'")}"`;

/**
 * The default goal of a run.
 * @example suggestGoal({ story: 123, branch: "feature/123-x", target: "staging", nl: true }).text
 * // "Story #123 af: integratietest groen voor feature/123-x en de PR naar staging, functionele tests in de PR, template ingevuld."
 */
export function suggestGoal(o: { story?: number; branch: string; target: string; integration?: PendingTest; nl: boolean; /** the PR this branch has already (its link) */ pr?: string }): GoalSuggestion {
  const what = o.story ? `Story #${o.story}` : o.branch;
  // "pipeline X op deze branch": the branch is named once, in the criterion
  const test = (o.integration?.what ?? (o.nl ? "de integratietest" : "the integration test")).replace(/ (op|voor|on|for) (deze|this) branch$/, "");
  const start = o.integration?.command ? (o.nl ? ` (starten: ${o.integration.command})` : ` (start: ${o.integration.command})`) : "";
  const text = o.nl
    ? `${what} af: integratietest groen voor ${o.branch} en de PR naar ${o.target}, functionele tests in de PR, template ingevuld.`
    : `${what} done: integration test green for ${o.branch} and the PR to ${o.target}, functional tests in the PR, template filled.`;
  const criteria = o.nl
    ? [
        o.pr ? `De bestaande pull request ${o.pr} bijgewerkt, het teamtemplate volledig ingevuld (aihub pr update)` : `Pull request van ${o.branch} naar ${o.target}, het teamtemplate volledig ingevuld (aihub pr create / aihub pr update)`,
        `${test[0].toUpperCase()}${test.slice(1)} groen voor deze branch en/of de PR${start}; een rode run: eerst aihub pipeline since-green --run <id>, alle fouten in één keer`,
        "Elke functionele test met resultaat en bewijs in de PR (aihub pr tests add)",
        ...(o.story ? [`Elk acceptatiecriterium van story #${o.story} bewezen`] : []),
        "PR-pipeline groen en elke reviewthread beantwoord",
      ]
    : [
        o.pr ? `The existing pull request ${o.pr} updated, the team template filled in completely (aihub pr update)` : `Pull request from ${o.branch} to ${o.target}, the team template filled in completely (aihub pr create / aihub pr update)`,
        `${test[0].toUpperCase()}${test.slice(1)} green for this branch and/or the PR${start}; a red run: first aihub pipeline since-green --run <id>, every error at once`,
        "Every functional test with its result and evidence in the PR (aihub pr tests add)",
        ...(o.story ? [`Every acceptance criterion of story #${o.story} proven`] : []),
        "PR pipeline green and every review thread answered",
      ];
  // short, so it is pasted whole: the full criteria live in the aihub goal (aihub goal check)
  const short = o.nl
    ? [o.pr ? "de bestaande PR bijgewerkt, template ingevuld" : `PR naar ${o.target}, template ingevuld`, "integratietest groen", "functionele tests in de PR", ...(o.story ? ["criteria bewezen"] : []), "PR-pipeline groen, threads beantwoord"]
    : [o.pr ? "the existing PR updated, template filled" : `PR to ${o.target}, template filled`, "integration test green", "functional tests in the PR", ...(o.story ? ["criteria proven"] : []), "PR pipeline green, threads answered"];
  const slash = `/goal ${what} ${o.nl ? "af" : "done"} (${o.branch}). ${o.nl ? "Klaar als" : "Done when"}: ${short.map((c, i) => `${i + 1}) ${c}`).join("; ")}; check: aihub goal check`;
  const set = `aihub goal set${o.story ? ` --id ${o.story}` : ""} --text ${q(text)} ${criteria.map((c) => `--criterion ${q(c)}`).join(" ")}`;
  return { text, criteria, slash, set };
}

/**
 * The message the agent sends before it changes anything: filled in, word for word, with the /goal line in it. Every task
 * that is more than a question or one small change starts with it (a story, "rond af", "ga door tot", a fix).
 * @example formatGoalSuggestion(suggestGoal({ branch: "feature/x", target: "staging", nl: true }), true)
 * // "intake: lees eerst zelf ... ---\n**Wat er gaat gebeuren**\n- Probleem: <...> ... /goal feature/x af: ... ---\nna \"ja\": aihub goal set ..."
 */
export function formatGoalSuggestion(g: GoalSuggestion, nl: boolean, pr?: string): string {
  const prLine = nl ? (pr ? `${pr} bestaat al en wordt bijgewerkt` : "<van welke branch naar welk doel; wat er in het template komt>") : pr ? `${pr} exists already and is updated` : "<from which branch to which target; what goes in its template>";
  return (
    nl
      ? [
          "intake: lees eerst zelf de bestanden die je gaat raken (en de story, een rode run: aihub pipeline since-green). Wijzig nog niets. Stuur dan alleen het bericht tussen BERICHT en EINDE, ingevuld met echte bestandsnamen; de /goal-regel heel. Het doel hieronder is het volle doel van een story; vraagt de gebruiker minder (alleen fixen en pushen, geen PR), maak het doel en de /goal-regel kleiner, in zijn woorden, en zeg dat. Geen tekst voor of na het bericht:",
          "BERICHT",
          "**Wat er gaat gebeuren**",
          "- Probleem: <1-2 regels; de foutregel als die er is>",
          "- Wijziging: <per repository: bestand of object -> wat er verandert>",
          "- Niet: <wat blijft liggen>",
          "- Testen: <welke tests waar draaien; wat het bewijs is>",
          `- PR: ${prLine}`,
          "<hooguit 3 vragen over echte keuzes, elk met je voorstel; geen echte keuze: laat dit weg>",
          "",
          "Doel, zet dit in de chat:",
          g.slash,
          "",
          'Zeg "ja" om te starten, of verbeter wat niet klopt.',
          "EINDE",
          `na "ja" (of "direct", dan zonder op antwoord te wachten): ${g.set}`,
          "en werk door tot het doel bereikt is, zonder te vragen.",
        ]
      : [
          "intake: first read the files you will touch yourself (and the story, a red run: aihub pipeline since-green). Change nothing yet. Then send only the message between MESSAGE and END, filled in with real file names; the /goal line whole. The goal below is the full goal of a story; when the user asks for less (only fix and push, no PR), make the goal and the /goal line smaller, in their words, and say so. No text before or after the message:",
          "MESSAGE",
          "**What will happen**",
          "- Problem: <1-2 lines; the error line when there is one>",
          "- Change: <per repository: file or object -> what changes>",
          "- Not: <what is left alone>",
          "- Tests: <which tests run where; what the proof is>",
          `- PR: ${prLine}`,
          "<at most 3 questions about real choices, each with your proposal; no real choice: leave this out>",
          "",
          "Goal, set this in the chat:",
          g.slash,
          "",
          'Say "yes" to start, or correct what is wrong.',
          "END",
          `after "yes" (or "direct", then without waiting for an answer): ${g.set}`,
          "and work on until the goal is reached, without asking.",
        ]
  ).join("\n");
}
