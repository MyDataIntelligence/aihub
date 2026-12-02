import type { Ctx } from "../lib/context.js";
import { AihubError } from "../lib/errors.js";
import { optInt, parseFlags } from "../lib/cliargs.js";

export const SONAR_USAGE =
  "aihub sonar issues [--pr <n>] [--json]   (the Sonar findings of the PR: its threads; with AIHUB_SONAR_TOKEN also the SonarCloud API)\naihub sonar learn [--prs 30] [--json]   (the Sonar rules of earlier PRs; the frequent ones go into aihub guidelines show)";

/** aihub sonar issues|learn (lib/sonar.ts). The to-do points of Sonar threads come with aihub status, pr update and wait --pr. */
export async function run(argv: string[], ctx: Ctx): Promise<void> {
  const [sub, ...rest] = argv;
  const v = parseFlags(rest, { pr: { type: "string" }, prs: { type: "string" }, json: { type: "boolean" } });
  const sonar = await import("../lib/sonar.js");
  if (sub === "issues") return void ctx.out(await sonar.sonarIssues(ctx, { pr: v.pr as string | undefined, json: !!v.json }));
  if (sub === "learn") return void ctx.out(await sonar.sonarLearn(ctx, { prs: optInt(v.prs, "--prs"), json: !!v.json }));
  throw new AihubError(`usage: ${SONAR_USAGE}`);
}
