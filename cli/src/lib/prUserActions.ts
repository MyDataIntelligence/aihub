import { isNothing } from "./prActions.js";
import { parseSections } from "./templates.js";

/**
 * User actions (and communication to users) are for the users of the product: what they must do or know after the merge.
 * A change that only developers notice (CI/CD, tests, tooling) has none; developer steps belong in the result or a detail
 * comment. This module finds the user-actions value of a description and says when it is filled for such a change.
 */

/** Paths only developers notice: pipelines, tests, tooling and editor/lint configuration. */
const DEV_ONLY = [
  /^(?:\.github|\.azuredevops|\.devcontainer|\.vscode|\.idea|\.agents|\.claude|ci|cicd|pipelines?|build|scripts|tools|tests?|robot|e2e)\//i,
  /(?:^|\/)(?:tests?|__tests__|robot|e2e|testdata|fixtures)\//i,
  /(?:^|\/)(?:test_[^/]+|[^/]+_tests?\.\w+|[^/]+\.(?:test|spec)\.\w+|conftest\.py|[^/]+\.robot)$/i,
  /(?:^|\/)(?:azure-pipelines|\.gitlab-ci)[^/]*\.ya?ml$/i,
  /(?:^|\/)(?:\.gitignore|\.gitattributes|\.editorconfig|\.pre-commit-config\.ya?ml|ruff\.toml|\.ruff\.toml|setup\.cfg|tox\.ini|pytest\.ini|Makefile|\.eslintrc[^/]*|\.prettierrc[^/]*|tsconfig[^/]*\.json|vitest\.config\.\w+|jest\.config\.\w+|package-lock\.json|requirements-dev\.txt)$/i,
];

export const isDevOnlyFile = (path: string): boolean => DEV_ONLY.some((re) => re.test(path.replace(/\\/g, "/")));

/** "Required user actions", "User actions", "Gebruikersacties", "Communicatie naar gebruikers" (a heading or a "Key: value" line). */
const KEY = /^(?:required\s+|vereiste\s+|benodigde\s+)?(?:user\s+actions?|gebruikers?\s*acties?|acties\s+(?:voor|van)\s+(?:de\s+)?gebruikers?|(?:user\s+)?communication(?:\s+to\s+users)?|communicatie(?:\s+(?:naar|voor|aan)\s+(?:de\s+)?gebruikers?)?)$/i;

const clean = (s: string) => s.replace(/<!--[\s\S]*?-->/g, "").replace(/\*\*|__/g, "").trim();

/** Every user-actions value in the description: a section with such a heading, or a "Key: value" line (with the lines under it). */
export function userActionValues(description: string): { key: string; value: string }[] {
  const out: { key: string; value: string }[] = [];
  for (const s of parseSections(description).sections) {
    if (KEY.test(clean(s.heading).replace(/\(.*?\)/g, "").trim())) {
      out.push({ key: s.heading, value: clean(s.body) });
      continue;
    }
    const lines = clean(s.body).split("\n");
    for (let i = 0; i < lines.length; i++) {
      const m = /^\s*(?:[-*+]\s+)?([^:\n]{3,60}):\s*(.*)$/.exec(lines[i]);
      if (!m || !KEY.test(m[1].trim())) continue;
      const value = [m[2]];
      // the value may go on in the lines under it (a list), until an empty line or the next "Key:" line
      for (let j = i + 1; j < lines.length && lines[j].trim() && !/^\s*(?:[-*+]\s+)?[A-Z][^:\n]{2,60}:\s/.test(lines[j]); j++) value.push(lines[j]);
      out.push({ key: m[1].trim(), value: value.join("\n").trim() });
    }
  }
  return out;
}

/**
 * The one warning (or nothing): user actions are filled while every changed file is one only developers notice.
 * Facts, no stop: the PR is made or updated; the agent fixes the field before it gives the link.
 */
export function devOnlyUserActions(description: string, files: string[], emptyText?: string): string | undefined {
  if (!files.length || !files.every(isDevOnlyFile)) return undefined;
  const filled = userActionValues(description).filter((v) => !isNothing(v.value, emptyText));
  if (!filled.length) return undefined;
  const f = filled[0];
  const shown = f.value.replace(/\s+/g, " ");
  return `user actions filled for a change only developers notice (every changed file is CI, tests or tooling): ${f.key}: "${shown.length > 60 ? shown.slice(0, 57) + "..." : shown}". User actions are for the users of the product; write "None" (or the template's empty value) and put developer steps in the result or a closed comment (aihub pr comment --closed), before you give the link`;
}
