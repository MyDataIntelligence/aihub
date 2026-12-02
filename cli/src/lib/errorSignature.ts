/**
 * What makes two error lines "the same error": the line without what changes per run (times, ids, paths, numbers). Pure and
 * small on purpose: the fix memory (knownFixes.ts) and the work error log (workErrors.ts) both read it on a failure path.
 */

/** Generic lines that only say a step ended badly; the line before them names the cause. */
export const GENERIC_ERROR = /exited with code|Process completed with exit code|exit code \d+ returned|The process '.*' failed|Error: The operation was canceled/i;

export interface KnownFix {
  /** The error line as it was remembered. */
  error: string;
  fix: string;
  added?: string;
}

/** What an error line looks like without what changes per run: numbers, ids, paths, quotes. */
export function normalizeError(s: string): string {
  return s
    .toLowerCase()
    .replace(/\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(\.\d+)?z?/g, " ")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, " ")
    .replace(/\b[0-9a-f]{7,40}\b/g, " ")
    .replace(/(?:[a-z]:)?[\\/][^\s:'"]+/g, " ")
    .replace(/\d+/g, "#")
    .replace(/[^a-z#_ ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export interface Match {
  fix: KnownFix;
  score: number;
}

/** An entry matches when its normalised error line is inside the text, or at least 80% of its words are. */
export function matchFixes(fixes: KnownFix[], text: string): Match[] {
  const hay = normalizeError(text);
  const words = new Set(hay.split(" "));
  const out: Match[] = [];
  for (const f of fixes) {
    const sig = normalizeError(f.error);
    if (!sig) continue;
    if (hay.includes(sig)) {
      out.push({ fix: f, score: 1 });
      continue;
    }
    const w = sig.split(" ").filter((x) => x.length > 1);
    if (w.length < 3) continue;
    const share = w.filter((x) => words.has(x)).length / w.length;
    if (share >= 0.8) out.push({ fix: f, score: Math.round(share * 100) / 100 });
  }
  return out.sort((a, b) => b.score - a.score);
}
