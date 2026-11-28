import { AihubError } from "./errors.js";

/**
 * Two deletions aihub never does, not with --yes, --dry-run or an override: work items (stories, bugs, tasks) and variable
 * libraries (a Fabric item of type VariableLibrary, an Azure DevOps Library variable group). The user decided this (2026-11-29):
 * they are done by hand in Azure DevOps or Fabric. Every other delete keeps its own rule (--yes, ACC/PRD guard).
 */
export type RefusedDelete = "work items" | "variable libraries";

export const refusedDeleteText = (what: RefusedDelete): string => `Refused: deleting ${what} is not allowed in aihub; do it in Azure DevOps/Fabric yourself if you really need to.`;

export function refuseDelete(what: RefusedDelete): never {
  throw new AihubError(refusedDeleteText(what));
}

/** A Fabric item that is a variable library (type VariableLibrary). */
export const isVariableLibrary = (type: string | undefined): boolean => (type ?? "").toLowerCase() === "variablelibrary";
