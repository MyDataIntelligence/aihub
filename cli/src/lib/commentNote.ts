import { readPrefs } from "./prefs.js";

/**
 * The user's own rule against comments in code ("aub geen comments in de code", said in three chats on one day) and the
 * comment lines a commit adds against it. A fact before the commit, in one note: the commit goes on, nothing is refused.
 */

const ABOUT_COMMENTS = /\b(comments?|commentaar|commentaren|opmerkingen in de code)\b/i;
const NEGATIVE = /\b(geen|niet|nooit|never|no|don'?t|do not|without|zonder)\b/i;

/** The user's latest rule against comments (prefs.json, any chat), unless rejected or taken back by a newer one. */
export function noCommentsRule(env: NodeJS.ProcessEnv): string | undefined {
  const rules = readPrefs(env).rules.filter((r) => r.status !== "rejected" && !r.contradictedBy);
  return rules.reverse().find((r) => ABOUT_COMMENTS.test(r.text) && NEGATIVE.test(r.text))?.text;
}

/** The comment marker of a whole-line comment per file type; undefined: a type this does not read. */
function markerOf(file: string): RegExp | undefined {
  const ext = /\.([a-z0-9]+)$/i.exec(file)?.[1]?.toLowerCase() ?? "";
  if (["py", "pyi", "yaml", "yml", "sh", "bash", "ps1", "psm1", "toml", "tf", "r", "rb"].includes(ext)) return /^\s*#(?!!)/;
  if (["ts", "tsx", "js", "jsx", "mjs", "cjs", "java", "kt", "cs", "go", "scala", "c", "cpp", "h", "hpp", "swift", "rs"].includes(ext)) return /^\s*(\/\/|\/\*|\*(?!\*?\/)\s)/;
  if (ext === "sql") return /^\s*--/;
  return undefined;
}

/** Lines that are comments by form but tell a tool something: never counted. */
const DIRECTIVE = /^\s*(#\s*(noqa|type:|pragma|-\*-|region|endregion|fmt:|pylint:|mypy:)|\/\/\s*(eslint|@ts-|prettier-ignore|#region|#endregion|nolint)|\/\/\/\s*<reference)/i;

export interface AddedComment {
  file: string;
  line: number;
  text: string;
}

/** The whole-line comments a unified diff adds, with their line in the new file. */
export function addedComments(patch: string): AddedComment[] {
  const out: AddedComment[] = [];
  let file = "";
  let marker: RegExp | undefined;
  let at = 0;
  for (const line of patch.split(/\r?\n/)) {
    const head = /^\+\+\+ b\/(.+)$/.exec(line);
    if (head) {
      file = head[1];
      marker = markerOf(file);
      continue;
    }
    if (line.startsWith("+++ ") || line.startsWith("--- ")) continue;
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      at = Number(hunk[1]);
      continue;
    }
    if (!file) continue;
    if (line.startsWith("+")) {
      const t = line.slice(1);
      if (marker && marker.test(t) && !DIRECTIVE.test(t)) out.push({ file, line: at, text: t.trim().slice(0, 80) });
      at++;
    } else if (!line.startsWith("-")) at++;
  }
  return out;
}

/** The one note before a commit: only with the user's rule and added comment lines. */
export function commentNote(env: NodeJS.ProcessEnv, d: { patch: string }): string | undefined {
  const rule = noCommentsRule(env);
  if (!rule) return undefined;
  const added = addedComments(d.patch);
  if (!added.length) return undefined;
  const shown = added.slice(0, 5).map((c) => `${c.file}:${c.line}`).join(", ");
  return `note: this commit adds ${added.length} comment line(s) (${shown}${added.length > 5 ? ", ..." : ""}); your rule: "${rule}". Take them out, or keep one that is needed and say why (the commit goes on).`;
}
