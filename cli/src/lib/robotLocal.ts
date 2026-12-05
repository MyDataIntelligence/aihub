import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { AihubError } from "./errors.js";
import type { TeamConfig } from "./team.js";

/**
 * A local Robot Framework run (the "Run Robot Test" button): the team's runner script (team.yaml `robot.runner`, else
 * an `rf-run.py` in the repository; it handles sign-in, environment and the results folder itself) run from its own
 * folder with the repository's virtual environment, or `python -m robot` with an own output folder. Environments are
 * only those team.yaml names under `robot.environments` (environment variables per test environment); nothing else.
 */

export interface RobotTestCase {
  name: string;
  /** 1-based line of the test case name */
  line: number;
}

const SKIP_DIRS = new Set([".git", "node_modules", ".venv", "venv", "test_results", "results", "__pycache__", ".tox", "dist", "build"]);

/** The test cases of a .robot file (the `*** Test Cases ***` section): name and line; keywords and comments are not tests. */
export function parseRobotTests(text: string): RobotTestCase[] {
  const out: RobotTestCase[] = [];
  let inTests = false;
  text.split(/\r?\n/).forEach((l, i) => {
    const section = /^\*{3}\s*(.+?)\s*\*{3}/.exec(l);
    if (section) {
      inTests = /^(test cases?|tasks?)$/i.test(section[1]);
      return;
    }
    if (!inTests || !l.trim() || /^\s/.test(l) || l.startsWith("#") || l.startsWith("...")) return;
    out.push({ name: l.split(/\s{2,}|\t/)[0].trim(), line: i + 1 });
  });
  return out;
}

type RobotTeam = { runner?: string; environments?: Record<string, Record<string, string>> };
const robotOf = (team: TeamConfig) => ((team as { robot?: RobotTeam }).robot ?? {}) as RobotTeam;

function walk(dir: string, depth: number, match: (name: string) => boolean, out: string[] = []): string[] {
  if (depth < 0) return out;
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name) && !e.name.startsWith(".")) walk(join(dir, e.name), depth - 1, match, out);
    } else if (e.isFile() && match(e.name)) out.push(join(dir, e.name));
  }
  return out;
}

/** The team's runner script: team.yaml robot.runner, else the first rf-run.py in the repository (5 levels deep). */
export function findRunner(root: string, team: TeamConfig): { script: string; cwd: string } | undefined {
  const configured = robotOf(team).runner;
  if (configured) {
    const p = resolve(root, configured);
    if (!existsSync(p)) throw new AihubError(`team.yaml robot.runner ${configured} does not exist`);
    return { script: p, cwd: dirname(p) };
  }
  const found = walk(root, 5, (n) => n === "rf-run.py").sort((a, b) => a.length - b.length)[0];
  return found ? { script: found, cwd: dirname(found) } : undefined;
}

/** The .robot suites with their test cases. */
export function findSuites(root: string): { file: string; rel: string; tests: RobotTestCase[] }[] {
  return walk(root, 7, (n) => n.endsWith(".robot"))
    .sort()
    .map((file) => ({ file, rel: relative(root, file).replace(/\\/g, "/"), tests: parseRobotTests(readFileSync(file, "utf8")) }));
}

/** The repository's Python: a .venv/venv interpreter when there is one, else python (python3 outside Windows). */
export function pythonOf(root: string, platform: NodeJS.Platform = process.platform): string {
  for (const v of [".venv", "venv", "env"]) {
    const p = platform === "win32" ? join(root, v, "Scripts", "python.exe") : join(root, v, "bin", "python");
    if (existsSync(p)) return p;
  }
  return platform === "win32" ? "python" : "python3";
}

export interface LocalCommand {
  cwd: string;
  exe: string;
  args: string[];
  /** extra environment variables (the chosen test environment) */
  env: Record<string, string>;
  /** set when aihub chose the output folder (python -m robot) */
  outputDir?: string;
  runner?: string;
}

export function environmentsOf(team: TeamConfig): string[] {
  return Object.keys(robotOf(team).environments ?? {});
}

/** The command for one suite, one test or everything; `env` must be one of team.yaml robot.environments. */
export function localCommand(root: string, team: TeamConfig, o: { file?: string; test?: string; env?: string }, platform: NodeJS.Platform = process.platform, now = Date.now()): LocalCommand {
  const envs = robotOf(team).environments ?? {};
  const names = Object.keys(envs);
  if (o.env && !envs[o.env]) throw new AihubError(`${o.env} is not a test environment of this repository; team.yaml robot.environments: ${names.join(", ") || "none"}`);
  const env = { ...(o.env ? envs[o.env] : names.length ? envs[names[0]] : {}) };
  const runner = findRunner(root, team);
  const python = pythonOf(root, platform);
  const cwd = runner?.cwd ?? root;
  const select = [...(o.test ? ["--test", o.test] : []), ...(o.file ? [relative(cwd, resolve(o.file))] : runner ? [] : ["."])];
  if (runner) return { cwd, exe: python, args: [relative(cwd, runner.script), ...select], env, runner: runner.script };
  const stamp = new Date(now).toISOString().replace(/[-:]/g, "").replace(/\..*$/, "");
  const outputDir = join(root, "test_results", stamp);
  return { cwd, exe: python, args: ["-m", "robot", "--outputdir", outputDir, ...select], env, outputDir };
}

export interface RobotResult {
  status: "PASS" | "FAIL";
  pass: number;
  fail: number;
  skip: number;
  failed: { name: string; message: string }[];
  output: string;
  log?: string;
  report?: string;
}

/** A keyword or control structure (FOR, one iteration, an IF branch, TRY) of a test, as output.xml records it. */
export interface RobotStep {
  /** kw, setup, teardown, for, while, iter, if, branch, try, group, ... */
  kind: string;
  /** `Keyword  arg  arg`, or the header of a structure (`FOR ${x} IN a b`, `${x} = a`), shortened */
  text: string;
  status: string;
  /** the steps inside it, at most LIST_DEPTH levels below the test */
  steps: RobotStep[];
}

/** One failing keyword of a test: how the test got there, what it said and what was logged just before. */
export interface RobotFailure {
  test: string;
  /** the failing keywords from the test down to the deepest one */
  path: string[];
  /** the FAIL message(s) of the deepest failing keyword */
  messages: string[];
  /** the last log messages before it */
  before: string[];
}

export interface RobotTest {
  name: string;
  status: string;
  message: string;
  steps: RobotStep[];
  failures: RobotFailure[];
}

/** How deep below a test the steps of a passing keyword are kept (for the keyword list); a failing keyword is kept at any depth. */
const LIST_DEPTH = 4;
const STEP_CHARS = 100;
const ARG_CHARS = 60;
const MESSAGE_CHARS = 240;
const BEFORE_CHARS = 120;
const BEFORE_COUNT = 3;
const MAX_MESSAGES = 3;

/** The elements of a test body: keywords and control structures, each with its own <status>. */
const BODY = new Set(["kw", "for", "while", "iter", "if", "branch", "try", "group", "variable", "return", "break", "continue", "error"]);
const TEXT = new Set(["arg", "msg", "status", "var", "value"]);
/** IF and TRY only hold their branches: the branch says which one it was. */
const WRAPPER = new Set(["if", "try"]);

const unxml = (s: string) =>
  s
    .replace(/&#(x[0-9a-fA-F]+|\d+);/g, (all, n: string) => {
      const code = n[0] === "x" ? parseInt(n.slice(1), 16) : Number(n);
      return code <= 0x10ffff ? String.fromCodePoint(code) : all;
    })
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");

/** The text of an element: entities decoded, a CDATA section as it is. */
const textOf = (raw: string) => (raw.includes("<![CDATA[") ? raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1") : unxml(raw));
const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
/** One line of at most `max` characters. */
const cut = (s: string, max: number) => clip(s.replace(/\s+/g, " ").trim(), max);

interface Node {
  tag: string;
  attrs: Record<string, string>;
  depth: number;
  args: string[];
  vars: string[];
  values: string[];
  status: string;
  /** the text of its <status> */
  note: string;
  kids: Node[];
  fails: { text: string; before: string[] }[];
}

const kindOf = (n: Node): string => {
  const type = (n.attrs.type ?? "").toLowerCase();
  return n.tag !== "kw" ? n.tag : type === "setup" || type === "teardown" || type === "for" ? type : type === "foritem" ? "iter" : "kw";
};

function labelOf(n: Node): string {
  const a = n.attrs;
  const name = unxml(a.name ?? "");
  const kind = kindOf(n);
  switch (kind) {
    case "kw":
    case "setup":
    case "teardown": {
      // as in a .robot file: two spaces between the keyword and each argument
      const call = clip([cut(name, STEP_CHARS), ...n.args.map((x) => cut(x, ARG_CHARS))].join("  "), STEP_CHARS);
      return kind === "kw" ? call : `[${kind[0].toUpperCase()}${kind.slice(1)}] ${call}`;
    }
    case "for":
      return cut(n.tag === "kw" ? `FOR ${name}` : ["FOR", ...n.vars, a.flavor ?? "IN", ...n.values].join(" "), STEP_CHARS);
    case "iter":
      return cut(n.tag === "kw" ? name : n.vars.join(", ") || "iteration", STEP_CHARS);
    case "while":
      return cut(`WHILE ${unxml(a.condition ?? "")}`, STEP_CHARS);
    case "branch":
      return cut(`${a.type ?? "BRANCH"} ${unxml(a.condition ?? "")}`, STEP_CHARS);
    default:
      return cut(`${n.tag.toUpperCase()} ${name}`, STEP_CHARS);
  }
}

const stepOf = (n: Node): RobotStep => ({ kind: kindOf(n), text: labelOf(n), status: n.status, steps: n.kids.filter((k) => k.depth <= LIST_DEPTH).map(stepOf) });

/**
 * The failing keywords of a test, each as the path from the test down to the deepest failing one. The same keyword with the
 * same arguments failing again under one parent (a retry) is one failure: the last time, with the count.
 */
function failuresOf(root: Node, test: string): RobotFailure[] {
  const out: RobotFailure[] = [];
  const walk = (n: Node, path: string[]) => {
    const bad = new Map<string, { node: Node; times: number }>();
    for (const k of n.kids) if (k.status === "FAIL") bad.set(labelOf(k), { node: k, times: (bad.get(labelOf(k))?.times ?? 0) + 1 });
    if (!bad.size) {
      if (n !== root) out.push({ test, path, messages: [...new Set(n.fails.map((f) => f.text))].slice(0, MAX_MESSAGES), before: n.fails[0]?.before ?? [] });
      return;
    }
    for (const [label, { node, times }] of bad) {
      const inner = node.kids.some((k) => k.status === "FAIL");
      walk(node, WRAPPER.has(node.tag) && inner ? path : [...path, times > 1 ? `${label} (${times}x)` : label]);
    }
  };
  walk(root, []);
  return out;
}

export interface RobotOutput extends Omit<RobotResult, "output" | "log" | "report"> {
  /** every test with its keywords (LIST_DEPTH levels) and, when it failed, its failing keywords */
  tests: RobotTest[];
}

/**
 * A Robot Framework output.xml read once, front to back: the counts, the failing tests, and per test its keywords with their
 * status and the path to each failing keyword. Robot Framework 3 to 7 write it differently (`<arguments><arg>` or `<arg>`
 * right under `<kw>`, `type="setup"` or `type="SETUP"`, `<for>`/`<iter>` or `<kw type="for">`, the arguments before or after
 * the keywords inside): all are read. Passing keywords below LIST_DEPTH are dropped while reading, so a big file stays small.
 */
export function parseRobotOutput(xml: string): RobotOutput {
  const token = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<\/([\w:.-]+)\s*>|<([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;
  const attr = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  const tests: RobotTest[] = [];
  const stack: { tag: string; attrs: Record<string, string>; from: number }[] = [];
  let total: Record<string, string> | undefined;
  let test: Node | undefined; // the test being read, as the root of its steps
  let open: Node[] = []; // its open steps, innermost last
  let recent: string[] = []; // its last log messages
  const node = (tag: string, attrs: Record<string, string>, depth: number): Node => ({ tag, attrs, depth, args: [], vars: [], values: [], status: "", note: "", kids: [], fails: [] });

  const end = (tag: string, attrs: Record<string, string>, raw: string) => {
    const parent = stack[stack.length - 1]?.tag ?? "";
    if (tag === "stat" && parent === "total") total ??= attrs;
    if (!test) return;
    const cur = open[open.length - 1] ?? test;
    if (tag === "test") {
      const name = unxml(test.attrs.name ?? "");
      tests.push({ name, status: test.status, message: test.note, steps: test.kids.filter((k) => k.depth <= LIST_DEPTH).map(stepOf), failures: test.status === "FAIL" ? failuresOf(test, name) : [] });
      test = undefined;
    } else if (BODY.has(tag)) {
      const n = open.pop();
      if (!n) return;
      if (n.status === "FAIL") {
        if (!n.fails.length && n.note) n.fails.push({ text: cut(n.note, MESSAGE_CHARS), before: [...recent] });
      } else {
        // a failure inside a keyword that passed was expected or handled there: it is no failure of the test
        n.fails = [];
        n.kids = n.kids.filter((k) => k.depth <= LIST_DEPTH);
      }
      if (n.status === "FAIL" || n.depth <= LIST_DEPTH) (open[open.length - 1] ?? test).kids.push(n);
    } else if (tag === "status") {
      if (parent === "test") {
        test.status = attrs.status ?? "";
        test.note = unxml(raw.trim());
      } else if (BODY.has(parent)) {
        cur.status = attrs.status ?? "";
        cur.note = textOf(raw).trim();
      }
    } else if (tag === "arg") {
      if (parent === "kw" || (parent === "arguments" && stack[stack.length - 2]?.tag === "kw")) cur.args.push(textOf(raw));
    } else if (tag === "var") {
      if (parent === "for") cur.vars.push(textOf(raw));
      else if (parent === "iter") cur.vars.push(`${unxml(attrs.name ?? "")} = ${textOf(raw)}`);
    } else if (tag === "value") {
      if (parent === "for") cur.values.push(textOf(raw));
    } else if (tag === "msg") {
      const text = attrs.html === "true" || attrs.html === "yes" ? textOf(raw).replace(/<[^>]+>/g, " ") : textOf(raw);
      const level = attrs.level ?? "INFO";
      if (level === "FAIL") cur.fails.push({ text: cut(text, MESSAGE_CHARS), before: [...recent] });
      else {
        recent.push(cut(level === "INFO" ? text : `${level}: ${text}`, BEFORE_CHARS));
        if (recent.length > BEFORE_COUNT) recent.shift();
      }
    }
  };

  for (let m = token.exec(xml); m; m = token.exec(xml)) {
    if (m[1]) {
      // a closing tag: the innermost open element of that name (elements in between were not closed: a cut-off file)
      let i = stack.length - 1;
      while (i >= 0 && stack[i].tag !== m[1]) i--;
      if (i < 0) continue;
      const o = stack[i];
      stack.length = i;
      end(o.tag, o.attrs, TEXT.has(o.tag) ? xml.slice(o.from, m.index) : "");
    } else if (m[2]) {
      const attrs: Record<string, string> = {};
      for (const a of m[3].matchAll(attr)) attrs[a[1]] = a[2] ?? a[3] ?? "";
      if (m[2] === "test") {
        test = node("test", attrs, 0);
        open = [];
        recent = [];
      } else if (test && BODY.has(m[2])) open.push(node(m[2], attrs, open.length + 1));
      if (m[4]) end(m[2], attrs, "");
      else stack.push({ tag: m[2], attrs, from: token.lastIndex });
    }
  }
  const failed = tests.filter((t) => t.status === "FAIL").map((t) => ({ name: t.name, message: t.message.slice(0, 300) }));
  const pass = Number(total?.pass ?? 0);
  const fail = Number(total?.fail ?? failed.length);
  return { status: fail ? "FAIL" : "PASS", pass, fail, skip: Number(total?.skip ?? 0), failed, tests };
}

/** The newest output.xml below `dir` written after `since` (epoch ms): counts, the failing tests, log.html and report.html next to it. */
export function readResult(dir: string, since: number): RobotResult | undefined {
  const output = newestOutput(dir, since);
  if (!output) return undefined;
  const near = (n: string) => (existsSync(join(dirname(output), n)) ? join(dirname(output), n) : undefined);
  return { ...parseOutputXml(readFileSync(output, "utf8")), output, log: near("log.html"), report: near("report.html") };
}

/** The newest output.xml below `dir` written after `since` (epoch ms). */
export function newestOutput(dir: string, since = 0): string | undefined {
  const outputs = walkResults(dir).filter((f) => statSync(f).mtimeMs >= since);
  return outputs.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
}

/** The counts and the failing tests of a Robot output.xml (a local one, or one out of a pipeline artifact). */
export function parseOutputXml(xml: string): Omit<RobotResult, "output" | "log" | "report"> {
  const { status, pass, fail, skip, failed } = parseRobotOutput(xml);
  return { status, pass, fail, skip, failed };
}

function walkResults(dir: string, depth = 7, out: string[] = []): string[] {
  if (depth < 0) return out;
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.isDirectory() && e.name !== ".git" && e.name !== "node_modules" && e.name !== ".venv") walkResults(join(dir, e.name), depth - 1, out);
    else if (e.isFile() && e.name === "output.xml") out.push(join(dir, e.name));
  }
  return out;
}
