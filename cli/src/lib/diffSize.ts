import { git } from "./git.js";

/** The size of a PR's diff, and per file the changed lines that are only whitespace or blank lines (noise for the reviewer). */
export interface DiffSize {
  files: number;
  added: number;
  deleted: number;
  noise: { file: string; lines: number }[];
}

const numstat = (out: string): Map<string, number> => {
  const m = new Map<string, number>();
  for (const l of out.split("\n")) {
    const [a, d, file] = l.split("\t");
    // a binary file has "-": no lines to count
    if (file && a !== "-") m.set(file, Number(a) + Number(d));
  }
  return m;
};

/**
 * `base`..HEAD in two git processes: `--numstat`, and the same with `-w --ignore-blank-lines`; the difference per file is
 * what only changes whitespace (indentation, trailing spaces, blank lines). Example: `diffSize(root, mergeBase(root, "staging"))`.
 */
export function diffSize(root: string, base: string): DiffSize {
  const all = git(root, ["diff", "--numstat", base, "HEAD"], { allowFail: true });
  const real = numstat(git(root, ["diff", "--numstat", "-w", "--ignore-blank-lines", base, "HEAD"], { allowFail: true }));
  let added = 0;
  let deleted = 0;
  let files = 0;
  const noise: DiffSize["noise"] = [];
  for (const l of all.split("\n")) {
    const [a, d, file] = l.split("\t");
    if (!file) continue;
    files++;
    if (a === "-") continue;
    added += Number(a);
    deleted += Number(d);
    const extra = Number(a) + Number(d) - (real.get(file) ?? 0);
    if (extra > 0) noise.push({ file, lines: extra });
  }
  return { files, added, deleted, noise: noise.sort((x, y) => y.lines - x.lines) };
}

/** One line for the answer of a PR: its size, and the whitespace-only lines to take out first. */
export function diffSizeLine(s: DiffSize): string {
  const size = `diff: +${s.added}/-${s.deleted} in ${s.files} file(s)`;
  const total = s.noise.reduce((n, x) => n + x.lines, 0);
  if (!total) return size;
  const where = s.noise.slice(0, 5).map((x) => `${x.file} ${x.lines}`).join(", ");
  return `${size}; ${total} line(s) only whitespace or blank lines (${where}${s.noise.length > 5 ? ", ..." : ""}): put them back as they were, the PR gets smaller`;
}
