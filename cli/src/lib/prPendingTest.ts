import { git } from "./git.js";
import { robotConfig, robotNeeded } from "./robot.js";
import type { TeamConfig } from "./team.js";

/** The functional test this branch still needs, named for the honest "not run yet" line, with the command that starts it. */
export interface PendingTest {
  what: string;
  command?: string;
}

const FUNCTIONAL = /integrat|functional|functione|e2e|end-to-end|robot|acceptan|regressi/i;

/**
 * Which functional test the PR waits for: the Robot suites whose flow files this branch changed (team.yaml robot), else a
 * pipeline whose purpose or name says it is a functional/integration test (team.yaml pipelines), else the story's criteria.
 * Read only: one `git diff --name-only` when Robot suites are configured, nothing otherwise.
 */
export function pendingFunctionalTest(root: string, team: TeamConfig, o: { base?: string; branch: string; storyId?: number; nl: boolean }): PendingTest | undefined {
  const robot = robotConfig(team);
  if (robot.pipeline) {
    if (!robot.suites.length) return { what: o.nl ? `de Robot-integratietest (pipeline ${robot.pipeline}) voor deze branch` : `the Robot integration test (pipeline ${robot.pipeline}) for this branch`, command: "aihub robot run" };
    const files = o.base ? git(root, ["diff", "--name-only", o.base, "HEAD"], { allowFail: true }).split("\n").map((s) => s.trim()).filter(Boolean) : [];
    const needs = robotNeeded(files, robot);
    if (needs.length) {
      const suites = needs.map((n) => n.suite).join(", ");
      return {
        what: o.nl ? `de Robot-integratietest ${suites} (pipeline ${robot.pipeline}) voor deze branch` : `the Robot integration test ${suites} (pipeline ${robot.pipeline}) for this branch`,
        command: `aihub robot run${needs.length === 1 ? ` --suite ${needs[0].suite}` : ""}`,
      };
    }
  }
  const p = (team.pipelines ?? []).find((x) => x.name && FUNCTIONAL.test(`${x.purpose ?? ""} ${x.name}`));
  if (p?.name) return { what: o.nl ? `pipeline ${p.name} op deze branch` : `pipeline ${p.name} on this branch`, command: `aihub pipeline run --name ${p.name} --branch ${o.branch}` };
  if (o.storyId) return { what: o.nl ? `de functionele test van de acceptatiecriteria van story #${o.storyId}` : `the functional test of the acceptance criteria of story #${o.storyId}` };
  return undefined;
}

/** The honest line for an empty test section: what is not run yet, when it is known. */
export function notRunLine(nl: boolean, pending?: PendingTest): string {
  if (!pending) return nl ? "Nog niet uitgevoerd." : "Not run yet.";
  return nl ? `Nog niet uitgevoerd: ${pending.what}.` : `Not run yet: ${pending.what}.`;
}

/** The one output line that tells the agent which functional test to run before the PR is ready, and how its result goes in. */
export function pendingHint(pending: PendingTest): string {
  return `tests: not run yet: ${pending.what}${pending.command ? `; start it: ${pending.command}` : ""}; then put its result in: aihub pr tests add --from-run <id> --checked "<what>" --actual "<result>"`;
}
