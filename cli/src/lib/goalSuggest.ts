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
export function suggestGoal(o: { story?: number; branch: string; target: string; integration?: PendingTest; nl: boolean }): GoalSuggestion {
  const what = o.story ? `Story #${o.story}` : o.branch;
  // "pipeline X op deze branch": the branch is named once, in the criterion
  const test = (o.integration?.what ?? (o.nl ? "de integratietest" : "the integration test")).replace(/ (op|voor|on|for) (deze|this) branch$/, "");
  const start = o.integration?.command ? (o.nl ? ` (starten: ${o.integration.command})` : ` (start: ${o.integration.command})`) : "";
  const text = o.nl
    ? `${what} af: integratietest groen voor ${o.branch} en de PR naar ${o.target}, functionele tests in de PR, template ingevuld.`
    : `${what} done: integration test green for ${o.branch} and the PR to ${o.target}, functional tests in the PR, template filled.`;
  const criteria = o.nl
    ? [
        `Pull request van ${o.branch} naar ${o.target}, het teamtemplate volledig ingevuld (aihub pr create / aihub pr update)`,
        `${test[0].toUpperCase()}${test.slice(1)} groen voor deze branch en/of de PR${start}; een rode run: eerst aihub pipeline since-green --run <id>, alle fouten in één keer`,
        "Elke functionele test met resultaat en bewijs in de PR (aihub pr tests add)",
        ...(o.story ? [`Elk acceptatiecriterium van story #${o.story} bewezen`] : []),
        "PR-pipeline groen en elke reviewthread beantwoord",
      ]
    : [
        `Pull request from ${o.branch} to ${o.target}, the team template filled in completely (aihub pr create / aihub pr update)`,
        `${test[0].toUpperCase()}${test.slice(1)} green for this branch and/or the PR${start}; a red run: first aihub pipeline since-green --run <id>, every error at once`,
        "Every functional test with its result and evidence in the PR (aihub pr tests add)",
        ...(o.story ? [`Every acceptance criterion of story #${o.story} proven`] : []),
        "PR pipeline green and every review thread answered",
      ];
  const slash = `/goal ${text} ${o.nl ? "Klaar als" : "Done when"}: ${criteria.map((c, i) => `${i + 1}) ${c}`).join("; ")}`;
  const set = `aihub goal set${o.story ? ` --id ${o.story}` : ""} --text ${q(text)} ${criteria.map((c) => `--criterion ${q(c)}`).join(" ")}`;
  return { text, criteria, slash, set };
}

/** The text of `aihub goal suggest`. */
export function formatGoalSuggestion(g: GoalSuggestion, nl: boolean): string {
  return [
    `goal: ${g.text}`,
    ...g.criteria.map((c, i) => `${i + 1}. ${c}`),
    nl ? "zet het in de chat (opencode / Claude Code):" : "set it in the chat (opencode / Claude Code):",
    `  ${g.slash}`,
    nl ? "en voor aihub (check en autopilot):" : "and for aihub (check and autopilot):",
    `  ${g.set}`,
  ].join("\n");
}
