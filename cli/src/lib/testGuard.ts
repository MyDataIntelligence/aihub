import { diffWithStatus } from "./gitx.js";

/**
 * A failing test is fixed in the code, never switched off. This reads a change (a unified diff) and names what switches tests
 * off: a skip, xfail or ignore marker, a `--deselect`/`-k`/`--ignore` in the test configuration, a removed test or a removed
 * assert. It is a fact the agent and the user see; it stops nothing.
 */
export interface SwitchedOff {
  file: string;
  what: string;
}

const TEST_FILE = /(^|\/)(tests?\/|test_[^/]*$|[^/]*_test\.[a-z]+$|[^/]*\.(test|spec)\.[a-z]+$|conftest\.py$)/i;
const CONFIG_FILE = /(^|\/)(pytest\.ini|pyproject\.toml|setup\.cfg|tox\.ini|conftest\.py|jest\.config\.[a-z]+|vitest\.config\.[a-z]+|package\.json)$/i;

/** Added lines that skip or expect a failure, in any test file. */
const SKIP_MARK: [RegExp, string][] = [
  [/@pytest\.mark\.(skip|skipif)\b/, "skip marker"],
  [/@pytest\.mark\.xfail\b/, "xfail marker"],
  [/\bpytest\.(skip|xfail)\(/, "pytest.skip/xfail call"],
  [/@unittest\.(skip|skipIf|skipUnless|expectedFailure)\b|\.skipTest\(/, "unittest skip"],
  [/\b(it|test|describe)\.skip\(|\b(xit|xdescribe|xtest)\(/, ".skip test"],
  [/@(Disabled|Ignore)\b|\[Ignore\]/, "ignore attribute"],
];
/** Added lines in a test configuration that leave tests out of the run. */
const CONFIG_OUT = /--deselect\b|(^|\s)-k\s|--ignore(-glob)?\b|\bcollect_ignore\b|\btestPathIgnorePatterns\b|\bexclude\s*[:=]/;

export function switchedOff(diff: string): SwitchedOff[] {
  const out: SwitchedOff[] = [];
  let file = "";
  let removedAsserts = 0;
  const flush = () => {
    if (file && removedAsserts) out.push({ file, what: `${removedAsserts} assert(s) removed` });
    removedAsserts = 0;
  };
  for (const line of diff.split(/\r?\n/)) {
    const head = /^\+\+\+ b\/(.+)$/.exec(line);
    if (head) {
      flush();
      file = head[1];
      continue;
    }
    if (line.startsWith("--- ") || line.startsWith("+++ ")) {
      if (line === "+++ /dev/null") file = file || "";
      continue;
    }
    const gone = /^--- a\/(.+)$/.exec(line);
    if (gone) continue;
    if (!file) continue;
    const isTest = TEST_FILE.test(file);
    if (line.startsWith("+")) {
      const t = line.slice(1);
      if (isTest) for (const [re, what] of SKIP_MARK) if (re.test(t)) out.push({ file, what: `${what}: ${t.trim().slice(0, 80)}` });
      if (CONFIG_FILE.test(file) && CONFIG_OUT.test(t)) out.push({ file, what: `left out of the run: ${t.trim().slice(0, 80)}` });
    } else if (line.startsWith("-") && isTest) {
      const t = line.slice(1);
      const def = /^\s*(?:async\s+)?def\s+(test_\w+)|^\s*(?:it|test)\(\s*["'`]([^"'`]+)/.exec(t);
      if (def) out.push({ file, what: `test removed: ${def[1] ?? def[2]}` });
      else if (/^\s*(assert\b|self\.assert\w*\(|expect\()/.test(t)) removedAsserts++;
    }
  }
  flush();
  return out;
}

/** A deleted test file counts too: `git diff --name-status` says D. */
export function deletedTestFiles(nameStatus: string): SwitchedOff[] {
  return nameStatus
    .split(/\r?\n/)
    .map((l) => /^D\s+(.+)$/.exec(l)?.[1])
    .filter((f): f is string => !!f && TEST_FILE.test(f))
    .map((f) => ({ file: f, what: "test file deleted" }));
}

/** What a change switches off: the staged change (`staged`), else the working tree against `base` (or HEAD). One git process. */
export function switchedOffIn(root: string, o: { staged?: boolean; base?: string } = {}): SwitchedOff[] {
  return switchedOffInDiff(diffWithStatus(root, o.staged ? ["--cached"] : o.base ? [o.base] : ["HEAD"]));
}

/** The same from a diff the caller already read (guidelines check). */
export function switchedOffInDiff(d: { patch: string; nameStatus: string }): SwitchedOff[] {
  return [...switchedOff(d.patch), ...deletedTestFiles(d.nameStatus)];
}

/** The one line the CLI prints: a fact, with the rule. */
export function switchedOffNote(list: SwitchedOff[]): string | undefined {
  if (!list.length) return undefined;
  const shown = list.slice(0, 5).map((x) => `${x.file}: ${x.what}`).join("; ");
  return `note: ${list.length} test change(s) that switch tests off: ${shown}${list.length > 5 ? "; …" : ""}. A failing test is fixed in the code, never skipped, deselected, removed or weakened to get green; behaviour that changes on purpose (or the user asks) is an updated test, said in the PR; a test that must go entirely: ask the user.`;
}
