// Tests that cannot run on this PC (a package that needs another Python version than the one here, fabric_cicd): the user
// names them once and aihub leaves them out of its local test runs, with one line that says so. Only on this PC (the user's
// settings file), never in team.yaml and never in the pipeline: the pipeline runs every test.
import { readUserSettings, writeUserSetting } from "./configHome.js";

export interface SkipHere {
  /** a module the test files import (fabric_cicd), or a path or glob of test files (tests/unit/test_deploy*.py) */
  pattern: string;
  reason: string;
}

const KEY = "testsSkipHere";

export function readSkipHere(env: NodeJS.ProcessEnv): SkipHere[] {
  const v = readUserSettings(env)[KEY];
  return Array.isArray(v) ? v.filter((x): x is SkipHere => !!x && typeof (x as SkipHere).pattern === "string").map((x) => ({ pattern: x.pattern, reason: String(x.reason ?? "") })) : [];
}

export function addSkipHere(env: NodeJS.ProcessEnv, s: SkipHere): SkipHere[] {
  const list = [...readSkipHere(env).filter((x) => x.pattern !== s.pattern), s];
  writeUserSetting(env, KEY, list);
  return list;
}

export function removeSkipHere(env: NodeJS.ProcessEnv, pattern: string): SkipHere[] {
  const list = readSkipHere(env).filter((x) => x.pattern !== pattern);
  writeUserSetting(env, KEY, list.length ? list : undefined);
  return list;
}

const isPath = (p: string) => /[/\\*?]|\.py$/.test(p);
const globRe = (g: string) => new RegExp(`(^|/)${g.replace(/\\/g, "/").replace(/[.+^${}()|[\]]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]").replace(/\u0000/g, ".*")}$`);

/**
 * The rule that leaves a test file out here: a path or glob that matches it, or a module it imports.
 * @example skipFor("tests/unit/test_deploy.py", "from fabric_cicd import publish_all_items", [{ pattern: "fabric_cicd", reason: "Python 3.9 here" }])
 * // { pattern: "fabric_cicd", reason: "Python 3.9 here" }
 */
export function skipFor(file: string, text: string, rules: SkipHere[]): SkipHere | undefined {
  const f = file.replace(/\\/g, "/");
  return rules.find((r) =>
    isPath(r.pattern) ? globRe(r.pattern).test(f) : new RegExp(`^\\s*(from|import)\\s+${r.pattern.replace(/[.]/g, "\\.")}(\\b|\\.)`, "m").test(text),
  );
}
