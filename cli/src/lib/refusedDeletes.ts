import { AihubError } from "./errors.js";

/**
 * Two deletions that never happen on their own: work items (stories, bugs, tasks) and variable libraries (a Fabric item of
 * type VariableLibrary, an Azure DevOps Library variable group). The user decided (2026-11-30): every block can be overridden
 * except ACC/PRD, a force push and a push to a protected branch. So aihub stops with the facts and the way on; after the
 * user's "ga door"/"override" for this one delete the agent runs it again with --override (also with --yes where asked).
 */
export type RefusedDelete = "work items" | "variable libraries";

export const refusedDeleteText = (what: RefusedDelete): string =>
  `Blocked: deleting ${what} needs the user's go for this one delete. Tell the user what it deletes; after their "ga door"/"override" run the same command again with --override.`;

/** Throws the block unless the user's override for this one delete was passed (--override). */
export function refuseDelete(what: RefusedDelete, override: unknown = false): void {
  if (!override) throw new AihubError(refusedDeleteText(what));
}

/** A Fabric item that is a variable library (type VariableLibrary). */
export const isVariableLibrary = (type: string | undefined): boolean => (type ?? "").toLowerCase() === "variablelibrary";
