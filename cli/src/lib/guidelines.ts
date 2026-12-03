import { spawnSync, withoutShell } from "./proc.js";
import { activeRules, readPrefs } from "./prefs.js";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { chooseTarget } from "./branch.js";
import type { Ctx } from "./context.js";
import { AihubError } from "./errors.js";
import { currentBranch, git, hasRef, repoRoot } from "./git.js";
import { aihubDir, ensureDir } from "./aihubDir.js";
import { diffWithStatus, isInside } from "./gitx.js";
import { switchedOffInDiff, type SwitchedOff } from "./testGuard.js";
import { loadTeam, TEAM_FILE, type TeamConfig } from "./team.js";
import { builtinGuidelines, builtinRuffConfig, builtinSettings } from "./builtinGuidelines.js";
import { readSonarStore, sonarGuidelines } from "./sonar.js";

/**
 * The rules that apply to a set of files, collected from the places agents and editors already read:
 * AGENTS.md in the folder of the file and every folder above it (the nearest wins on a conflict, the higher ones add),
 * CLAUDE.md, .github/copilot-instructions.md, .github/instructions/*.instructions.md whose `applyTo` globs match, and the
 * files team.yaml lists under `guidelines:`. A matching .instructions.md that links to guideline files (one level deep, the
 * way Copilot reads them) brings their rules too, and so does an AGENTS.md link into .github/guidelines/. Only the rules
 * (list items; of a guideline file only its `## Rules` section when it has one), de-duplicated, each with its source, at most
 * about 1500 tokens: so it costs few tokens and every agent and subagent gets the repository's own rules.
 */
export interface GuidelineSource {
  /** repository-relative path */
  path: string;
  kind: "AGENTS.md" | "CLAUDE.md" | "copilot-instructions" | "instructions" | "team.yaml" | "guideline" | "builtin";
  /** the files of the request this source applies to */
  appliesTo: string[];
  /** a linked guideline: the file that links to it */
  via?: string;
  /** a guideline that ships with aihub (`guidelines.builtin` in team.yaml): its text with the team's names filled in */
  text?: string;
}
export interface GuidelineRule {
  text: string;
  /** "path:line" */
  source: string;
  /** a machine check of the rule: `<!-- check: forbid "regex" in glob [except glob] -->` (or require, or name: the file name of a new file) */
  check?: RuleCheck;
}
export interface RuleCheck {
  mode: "forbid" | "require" | "name";
  pattern: string;
  in: string[];
  except: string[];
}
export interface GuidelinesResult {
  paths: string[];
  sources: GuidelineSource[];
  rules: GuidelineRule[];
  /** sources whose rules did not all fit in the budget: read the rest there */
  more: { path: string; hidden: number }[];
  /** builtin topics left out because the repository has its own guideline with that name (the repository wins) */
  overruled?: { path: string; by: string }[];
  /** error handling, logging and reuse: from team.yaml, else the defaults; always given */
  codeRules: CodeRules;
}

/**
 * The team's standard for error handling, logging and reuse (team.yaml `guidelines.logging`, `guidelines.errors`,
 * `guidelines.reuse`). Every key is optional: the defaults are a generic good standard, and without a logger in team.yaml
 * the repository's own shared logger module is looked up.
 */
export interface CodeRules {
  logger: {
    /** repository path of the shared logger module, when known */
    module?: string;
    /** the import line code uses for it, when known */
    importLine?: string;
    /** where it came from */
    from: "team.yaml" | "repository" | "none";
    /** the module offers a logger function (get_logger and the like): then a plain logging.getLogger beside it is a note */
    offersLoggerFunction: boolean;
    /** its public functions (at most 4), so the agent knows what to call */
    functions?: string[];
    /** the line that gives a module its logger, e.g. LOGGER = get_logger(__name__) */
    getLoggerCall?: string;
    /** the call that configures logging, made once in the entrypoint only, e.g. configure_logging(level) */
    configureInEntrypoint?: string;
    /** the environment variable that turns debug logging on, e.g. APP_DEBUG */
    debugFlagEnvVar?: string;
  };
  /** large payloads (JSON, definitions) only at debug level */
  payloadsOnlyAtDebug: boolean;
  /** a file that already prints everywhere (and does not use the team logger) keeps its print style */
  keepPrintStyleInPrintFiles: boolean;
  /** the language of error messages: "followFile" (the language the file already uses) or a language such as nl or en */
  messageLanguage: string;
  /** what each log level is for */
  levels: Record<string, string>;
  /** globs where print() is fine (scripts that talk to a terminal, tests) */
  printAllowedIn: string[];
  /** how an error message reads */
  messageStyle: string;
  preferExistingFiles: boolean;
}

export const DEFAULT_LOG_LEVELS: Record<string, string> = {
  debug: "details to find a fault (payloads, ids)",
  info: "one line per step the user sees (start, done, counts)",
  warning: "unusual, the run goes on; say what to check",
  error: "failed; what went wrong and what to change",
};
export const DEFAULT_MESSAGE_STYLE = "what went wrong (with the value) and what to change (file, key or parameter, a valid example)";
const DEFAULT_PRINT_ALLOWED = ["tests/**", "**/tests/**", "**/test_*.py", "**/*_test.py", "**/conftest.py"];

export interface GuidelinesSettings {
  /** team guideline files; `applyTo` limits one to the files it is for (none: every file) */
  files: { path: string; applyTo: string[] }[];
  linters: LinterSpec[];
}
export interface LinterSpec {
  name: string;
  /** shell command; {files} becomes the changed files it applies to, quoted */
  command: string;
  /** globs of the files it applies to */
  files: string[];
}

/** Built-in linters by name: the command and the files they lint. */
const PRESETS: Record<string, Omit<LinterSpec, "name">> = {
  ruff: { command: "ruff check --output-format=concise --no-cache {files}", files: ["**/*.py"] },
  sqlfluff: { command: "sqlfluff lint --nofail {files}", files: ["**/*.sql"] },
};

const asList = (v: unknown): string[] => (Array.isArray(v) ? v.map(String).filter(Boolean) : typeof v === "string" && v ? [v] : []);

/** A `guidelines.files` entry: a path, or `{ path, applyTo }` (applyTo: a list or a comma separated string of globs). */
function fileEntries(v: unknown): { path: string; applyTo: string[] }[] {
  const list = Array.isArray(v) ? v : typeof v === "string" && v ? [v] : [];
  return list
    .map((e) => {
      if (typeof e === "string") return { path: e, applyTo: [] as string[] };
      const o = (e ?? {}) as Record<string, unknown>;
      const glob = Array.isArray(o.applyTo) ? o.applyTo.map(String) : typeof o.applyTo === "string" ? o.applyTo.split(",") : [];
      return { path: String(o.path ?? ""), applyTo: glob.map((x) => x.trim()).filter(Boolean) };
    })
    .filter((e) => e.path);
}

/** The repository paths of the team's guideline files, in either form of team.yaml (for doctor and `team learn`). */
export function guidelineFilePaths(team: TeamConfig): string[] {
  const g = (team as Record<string, unknown>).guidelines;
  return fileEntries(Array.isArray(g) ? g : g && typeof g === "object" ? (g as Record<string, unknown>).files : undefined).map((e) => e.path);
}

/**
 * `guidelines:` in team.yaml: a list of files (the old form), or `{ files: [...], linters: [...] }`; a file is a path or
 * `{ path, applyTo }`. A linter is a preset name (ruff, sqlfluff) or `{ name, command, files }`.
 */
export function guidelinesSettings(team: TeamConfig): GuidelinesSettings {
  const g = (team as Record<string, unknown>).guidelines;
  if (Array.isArray(g)) return { files: fileEntries(g), linters: [] };
  if (!g || typeof g !== "object") return { files: [], linters: [] };
  const o = g as Record<string, unknown>;
  const linters: LinterSpec[] = [];
  for (const l of Array.isArray(o.linters) ? o.linters : []) {
    if (typeof l === "string") {
      const p = PRESETS[l.toLowerCase()];
      if (p) linters.push({ name: l, ...p });
      else throw new AihubError(`guidelines.linters: '${l}' is not a known linter; give it as { name, command, files }`);
    } else if (l && typeof l === "object") {
      const x = l as Record<string, unknown>;
      const name = String(x.name ?? "");
      const preset = PRESETS[name.toLowerCase()];
      const command = String(x.command ?? preset?.command ?? "");
      if (!name || !command) throw new AihubError("guidelines.linters: every linter needs a name and a command");
      linters.push({ name, command, files: asList(x.files).length ? asList(x.files) : preset?.files ?? ["**/*"] });
    }
  }
  return { files: fileEntries(o.files), linters };
}

const norm = (p: string) => p.replace(/\\/g, "/").replace(/^\.\//, "");

const objectAt = (o: unknown, key: string): Record<string, unknown> => {
  const v = o && typeof o === "object" && !Array.isArray(o) ? (o as Record<string, unknown>)[key] : undefined;
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
};
const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** `guidelines.logging`, `guidelines.errors` and `guidelines.reuse` of team.yaml over the defaults (the logger is looked up later). */
export function codeRulesSettings(team: TeamConfig): CodeRules {
  const g = (team as Record<string, unknown>).guidelines;
  const logging = objectAt(g, "logging");
  const errors = objectAt(g, "errors");
  const reuse = objectAt(g, "reuse");
  const levels = { ...DEFAULT_LOG_LEVELS };
  for (const [k, v] of Object.entries(objectAt(logging, "levels"))) if (text(v)) levels[k] = text(v);
  const module = text(logging.sharedLoggerModule) ? norm(text(logging.sharedLoggerModule)) : undefined;
  const importLine = text(logging.sharedLoggerImport) || undefined;
  const opt = (k: string) => text(logging[k]) || undefined;
  return {
    logger: {
      module,
      importLine,
      from: module || importLine ? "team.yaml" : "none",
      offersLoggerFunction: Boolean(importLine && /\b(get|make|create|setup|build)_?logger\b/i.test(importLine)),
      getLoggerCall: opt("getLoggerCall"),
      configureInEntrypoint: opt("configureInEntrypoint"),
      debugFlagEnvVar: opt("debugFlagEnvVar"),
    },
    payloadsOnlyAtDebug: logging.payloadsOnlyAtDebug !== false,
    keepPrintStyleInPrintFiles: logging.keepPrintStyleInPrintFiles !== false,
    messageLanguage: text(errors.messageLanguage) || "followFile",
    levels,
    printAllowedIn: asList(logging.printAllowedIn).length ? asList(logging.printAllowedIn) : DEFAULT_PRINT_ALLOWED,
    messageStyle: text(errors.messageStyle) || DEFAULT_MESSAGE_STYLE,
    preferExistingFiles: reuse.preferExistingFiles !== false,
  };
}

const isTestFile = (p: string) => /(^|\/)(tests?|testing)\//i.test(p) || /(^|\/)(test_[^/]*|[^/]*_test|conftest)\.py$/i.test(p);
/** a module that sets up logging for others: a word of its name is log, logs, logger or logging (not "catalog"), and it creates loggers or handlers */
const LOGGER_NAME = /(^|\/)(?:[^/]*[_-])?(log|logs|logger|loggers|logging)(?:[_-][^/]*)?\.py$/i;
const LOGGER_BODY = /logging\.(getLogger|config|Formatter|StreamHandler|basicConfig)|def\s+\w*(logger|logging)\w*\s*\(/i;
const LOGGER_FUNCTION = /^def\s+((?:get|make|create|setup|build)_?logger)\s*\(/im;

/** The public top-level functions of a Python module, at most 4. */
const publicFunctions = (body: string): string[] => [...body.matchAll(/^def\s+([A-Za-z]\w*)\s*\(/gm)].map((m) => m[1]).slice(0, 4);

/** The number of leading path segments two repository paths share. */
const sharedDepth = (a: string, b: string): number => {
  const x = a.split("/").slice(0, -1);
  const y = b.split("/").slice(0, -1);
  let i = 0;
  while (i < x.length && i < y.length && x[i] === y[i]) i++;
  return i;
};

/**
 * The repository's shared logger module for `paths`: a tracked Python file named *log*.py (not a test) that creates
 * loggers or handlers, the one nearest to the files; and the import line the other files already use for it (the most
 * common one). Two git calls, only when a Python file is involved.
 */
export function findSharedLogger(root: string, paths: string[]): CodeRules["logger"] | undefined {
  const py = paths.filter((p) => p.endsWith(".py"));
  if (!py.length) return undefined;
  const tracked = git(root, ["ls-files", "-z", "--", "*.py"], { allowFail: true }).split("\0").filter(Boolean);
  const candidates = tracked
    .filter((p) => LOGGER_NAME.test(p) && !isTestFile(p))
    .map((p) => ({ p, body: read(join(root, p)) ?? "" }))
    .filter((c) => LOGGER_BODY.test(c.body));
  if (!candidates.length) return undefined;
  const score = (p: string) => Math.max(...py.map((f) => sharedDepth(p, f)));
  candidates.sort((a, b) => score(b.p) - score(a.p) || a.p.split("/").length - b.p.split("/").length || a.p.localeCompare(b.p));
  const best = candidates[0];
  const stem = best.p.split("/").pop()!.replace(/\.py$/, "");
  // the import lines and the logger lines (`LOGGER = get_logger(...)`, read by fillFromModule) in one git grep
  const importPattern = `^\\s*(from\\s+[A-Za-z0-9_.]*\\b${stem}\\s+import\\s+.+|import\\s+[A-Za-z0-9_.]*\\b${stem}\\b.*)$`;
  const moduleGetter = loggerGetter(best.body);
  const found = git(root, ["grep", "-h", "-E", "-e", importPattern, ...(moduleGetter ? ["-e", getterLine(moduleGetter)] : []), "--", "*.py"], { allowFail: true })
    .split("\n")
    .map((l) => l.replace(/\r$/, ""));
  if (moduleGetter) getterUses.set(`${root}\0${moduleGetter}`, found.filter((l) => getterRegExp(moduleGetter).test(l)).map((l) => l.trim()).filter(Boolean));
  const importRe = new RegExp(importPattern);
  const uses = found.filter((l) => importRe.test(l)).map((l) => l.trim()).filter(Boolean);
  const count = new Map<string, number>();
  for (const u of uses) count.set(u, (count.get(u) ?? 0) + 1);
  // a module imports the logger function; the entrypoint also imports the configure call: the import with the logger function first
  const getter = LOGGER_FUNCTION.exec(best.body)?.[1];
  const hasGetter = (line: string) => (getter && new RegExp(`\\b${getter}\\b`).test(line) ? 1 : 0);
  const importLine = [...count.entries()].sort((a, b) => hasGetter(b[0]) - hasGetter(a[0]) || b[1] - a[1] || a[0].length - b[0].length)[0]?.[0];
  return { module: best.p, importLine, from: "repository", offersLoggerFunction: LOGGER_FUNCTION.test(best.body), functions: publicFunctions(best.body) };
}

/** The module's function that hands out a logger (`get_logger`), or undefined. */
const loggerGetter = (body: string): string | undefined => [...body.matchAll(/^def\s+([A-Za-z]\w*)\s*\(/gm)].map((m) => m[1]).find((f) => /^(get|make|create|build)_?logger$/i.test(f));
/** `LOGGER = get_logger(` as git grep -E reads it, and the same as a JavaScript pattern. */
const getterLine = (getter: string) => `^[A-Za-z_][A-Za-z0-9_]*[[:space:]]*=[[:space:]]*${getter}\\(`;
const getterRegExp = (getter: string) => new RegExp(`^[A-Za-z_][A-Za-z0-9_]*\\s*=\\s*${getter}\\(`);
/** The logger lines findSharedLogger found with the import lines (one git grep), per repository and function. */
const getterUses = new Map<string, string[]>();

/** What the logger module itself tells: the logger line the files use, its configure function and its debug variable. */
function fillFromModule(root: string, l: CodeRules["logger"], body: string): void {
  const fns = [...body.matchAll(/^def\s+([A-Za-z]\w*)\s*\(/gm)].map((m) => m[1]);
  const getter = loggerGetter(body);
  if (!l.getLoggerCall && getter) {
    const uses =
      getterUses.get(`${root}\0${getter}`) ??
      git(root, ["grep", "-h", "-E", getterLine(getter), "--", "*.py"], { allowFail: true })
        .split("\n")
        .map((x) => x.trim())
        .filter(Boolean);
    const count = new Map<string, number>();
    for (const u of uses) count.set(u, (count.get(u) ?? 0) + 1);
    l.getLoggerCall = [...count.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? `LOGGER = ${getter}(__name__)`;
  }
  const configure = fns.find((f) => /^(configure|setup|set_up|init|initialize)_?(logging|logger|logs)$/i.test(f));
  if (!l.configureInEntrypoint && configure) l.configureInEntrypoint = `${configure}(...)`;
  const debugVar = /["']([A-Z][A-Z0-9_]*DEBUG[A-Z0-9_]*)["']/.exec(body)?.[1];
  if (!l.debugFlagEnvVar && debugVar) l.debugFlagEnvVar = debugVar;
}

/** The code rules for `paths`: team.yaml first; no logger there, then the repository's own. */
export function codeRulesFor(root: string, paths: string[], team: TeamConfig): CodeRules {
  const r = codeRulesSettings(team);
  if (r.logger.from === "none") {
    const found = findSharedLogger(root, paths);
    if (found) {
      r.logger = { ...found, getLoggerCall: r.logger.getLoggerCall, configureInEntrypoint: r.logger.configureInEntrypoint, debugFlagEnvVar: r.logger.debugFlagEnvVar };
      fillFromModule(root, r.logger, read(join(root, found.module!)) ?? "");
    }
  } else if (r.logger.module) {
    const body = read(join(root, r.logger.module)) ?? "";
    r.logger.offersLoggerFunction ||= LOGGER_FUNCTION.test(body);
    if (body) {
      r.logger.functions = publicFunctions(body);
      fillFromModule(root, r.logger, body);
    }
  }
  return r;
}

const LANGUAGE: Record<string, string> = { followfile: "in the language of the file", nl: "in Dutch", en: "in English" };

/** The code rules as a few lines for `guidelines show` (and so for every contract and subagent briefing built from it). */
export function formatCodeRules(r: CodeRules, paths: string[]): string[] {
  const from = r.logger.from === "team.yaml" ? "team.yaml" : r.logger.from === "repository" ? "found in the repository" : "";
  const out = ["[error handling, logging and reuse] (team.yaml guidelines.logging/errors/reuse or the default)"];
  if (paths.some((p) => p.endsWith(".py"))) {
    if (r.logger.module || r.logger.importLine) {
      const how = r.logger.importLine ? `\`${r.logger.importLine}\`` : `the module ${r.logger.module}`;
      const offers = r.logger.functions?.length ? `, offers ${r.logger.functions.join(", ")}` : "";
      out.push(`- Log through the team logger: ${how}${r.logger.module && r.logger.importLine ? ` (${r.logger.module}${offers}, ${from})` : ` (${from}${offers})`}; no print(), no own basicConfig or handlers${r.keepPrintStyleInPrintFiles ? " (a file that already prints everywhere keeps its print style)" : ""}.`);
      const payloadFn = r.logger.functions?.find((f) => /payload/i.test(f));
      const setup = [
        r.logger.getLoggerCall ? `\`${r.logger.getLoggerCall}\` per module (a logging.getLogger line you change becomes this)` : "",
        r.logger.configureInEntrypoint ? `\`${r.logger.configureInEntrypoint}\` only in main() or if __name__ == "__main__", never at module level` : "",
        r.logger.debugFlagEnvVar ? `debug on with ${r.logger.debugFlagEnvVar}=true, never a fixed level` : "",
        r.payloadsOnlyAtDebug ? `big payloads only at debug${payloadFn ? ` (${payloadFn})` : ""}` : "",
      ].filter(Boolean);
      if (setup.length) out.push(`- Logger setup: ${setup.join("; ")}.`);
    } else out.push("- No shared logger module found: log the way the nearby files do (logging.getLogger(__name__)); no print() outside scripts and tests.");
  } else out.push("- Log through the logger the repository already uses; no print/console.log for what the user must read.");
  out.push(`- Log levels: ${Object.entries(r.levels).map(([k, v]) => `${k} = ${v}`).join("; ")}.`);
  out.push(
    `- Error messages and error logs: ${r.messageStyle}, ${LANGUAGE[r.messageLanguage.toLowerCase()] ?? `in ${r.messageLanguage}`}. E.g. "pipeline_name '_orders' starts with '_': set file_name_prefix to a name starting with a letter". Never a bare raise.`,
  );
  if (r.preferExistingFiles) out.push("- Reuse first: search for an existing file or function and extend it; a new file only when nothing fits, or for a rename.");
  return out;
}

/** `{a,b}` expanded (one level, several groups): `src/{a,b}/*.py` -> `src/a/*.py`, `src/b/*.py`. */
function expandBraces(glob: string): string[] {
  const m = /\{([^{}]*)\}/.exec(glob);
  if (!m) return [glob];
  return m[1].split(",").flatMap((alt) => expandBraces(glob.slice(0, m.index) + alt + glob.slice(m.index + m[0].length)));
}

/** A glob as VS Code reads it: `**` is zero or more folders (`a/**\/b` also matches `a/b`), `*` and `?` stay in one folder. */
function vscodeGlob(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      const slashAfter = glob[i + 2] === "/";
      const slashBefore = i === 0 || glob[i - 1] === "/";
      if (slashBefore && slashAfter) {
        re += "(?:[^/]+/)*";
        i += 2;
      } else {
        re += ".*";
        i += 1;
      }
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^$()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/** A repository path matches a glob the way VS Code applies `applyTo`: `**` spans zero or more folders, `{a,b}` works. */
export function globMatches(glob: string, path: string): boolean {
  const g = norm(glob.trim());
  if (!g) return false;
  return expandBraces(g).some((x) => vscodeGlob(x).test(path));
}

/** The `applyTo` globs of an .instructions.md file (front matter), comma separated; none means every file. */
export function applyToOf(text: string): string[] {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const line = m ? /^applyTo:\s*(.+)$/m.exec(m[1]) : null;
  if (!line) return [];
  return line[1]
    .trim()
    .replace(/^["']|["']$/g, "")
    .split(",")
    .map((s) => s.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
}

/** One rule on one line, at most 200 characters (the source line has the rest). */
const short = (s: string): string => {
  const one = s.replace(/\s+/g, " ");
  return one.length > 200 ? `${one.slice(0, 199).trimEnd()}…` : one;
};

const CHECK = /<!--\s*check:\s*(forbid|require|name)\s+"((?:\\.|[^"\\])*)"\s+in\s+(\S+)(?:\s+except\s+(\S+))?\s*-->/i;
const checkOf = (l: string): RuleCheck | undefined => {
  const m = CHECK.exec(l);
  return m ? { mode: m[1].toLowerCase() as RuleCheck["mode"], pattern: m[2].replace(/\\"/g, '"'), in: m[3].split(","), except: (m[4] ?? "").split(",").filter(Boolean) } : undefined;
};

/** The `## Rules` section of a guideline (heading to the next heading of that level or higher), or undefined. */
function rulesSection(lines: string[]): [number, number] | undefined {
  const start = lines.findIndex((l) => /^#{1,3}\s+rules\s*$/i.test(l.trim()));
  if (start < 0) return undefined;
  const level = /^(#+)/.exec(lines[start].trim())![1].length;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const h = /^(#+)\s/.exec(lines[i]);
    if (h && h[1].length <= level) {
      end = i;
      break;
    }
  }
  return [start + 1, end];
}

/**
 * The rules of a guideline file: its list items (`-`, `*`, `1.`), outside code blocks and front matter; an indented
 * continuation line belongs to its item (up to 200 characters). `onlyRules`: a file with a `## Rules` section gives only
 * that section (the explanation and examples stay out). A file without list items gives its first plain lines (at most 12).
 * Each rule with its line, and a `<!-- check: ... -->` marker on its line or the next one as its machine check.
 */
export function rulesOf(text: string, path: string, opts: { onlyRules?: boolean } = {}): GuidelineRule[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const [from, to] = (opts.onlyRules && rulesSection(lines)) || [0, lines.length];
  const out: GuidelineRule[] = [];
  const plain: GuidelineRule[] = [];
  let fence = false;
  let front = from === 0 && lines[0] === "---";
  let open: { rule: GuidelineRule; indent: number; raw: string } | undefined;
  for (let i = from; i < to; i++) {
    const l = lines[i];
    if (front) {
      if (i > 0 && l === "---") front = false;
      continue;
    }
    if (/^\s*(```|~~~)/.test(l)) {
      fence = !fence;
      open = undefined;
      continue;
    }
    if (fence) continue;
    const check = checkOf(l);
    const item = /^(\s*)(?:[-*+]|\d+[.)])\s+(.*\S)\s*$/.exec(l);
    if (item) {
      const raw = item[2].replace(CHECK, "").trim();
      const rule: GuidelineRule = { text: short(raw), source: `${path}:${i + 1}`, ...(check ? { check } : {}) };
      out.push(rule);
      open = { rule, indent: item[1].length, raw };
      continue;
    }
    if (open && check && !l.replace(CHECK, "").trim()) {
      open.rule.check = check;
      continue;
    }
    // an indented line right under an item continues it
    if (open && l.trim() && /^\s+/.test(l) && /^(\s*)/.exec(l)![1].length > open.indent && !/^\s*[|>#]/.test(l)) {
      open.raw = `${open.raw} ${l.trim()}`;
      open.rule.text = short(open.raw);
      continue;
    }
    if (!l.trim() || /^\S/.test(l)) open = undefined;
    const t = l.trim();
    if (t && !/^#/.test(t) && !/^[|>]/.test(t) && !/^<!--/.test(t) && plain.length < 12) plain.push({ text: short(t), source: `${path}:${i + 1}` });
  }
  return out.length ? out : plain;
}

/** Relative links to *.md files in a markdown text, as repository paths (outside the repository or a URL: left out). */
export function linksOf(text: string, fromPath: string): string[] {
  const out: string[] = [];
  const dir = fromPath.includes("/") ? fromPath.slice(0, fromPath.lastIndexOf("/")) : "";
  for (const m of text.matchAll(/\[[^\]]*\]\(\s*<?([^)\s>#]+\.md)>?(?:#[^)\s]*)?(?:\s+"[^"]*")?\s*\)/gi)) {
    const target = m[1];
    if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("/")) continue;
    const parts = (dir ? `${dir}/${target}` : target).split("/");
    const stack: string[] = [];
    let outside = false;
    for (const seg of parts) {
      if (!seg || seg === ".") continue;
      if (seg === "..") {
        if (!stack.length) outside = true;
        stack.pop();
      } else stack.push(seg);
    }
    if (!outside && !out.includes(stack.join("/"))) out.push(stack.join("/"));
  }
  return out;
}

/** About 1500 tokens of rules per call (4 characters a token). */
export const RULES_BUDGET_CHARS = 6000;

const read = (abs: string): string | undefined => {
  try {
    return statSync(abs).isFile() ? readFileSync(abs, "utf8") : undefined;
  } catch {
    return undefined;
  }
};

/** AGENTS.md files from the folder of `rel` up to the root, nearest first. */
function agentsChain(root: string, rel: string): string[] {
  const out: string[] = [];
  let dir = dirname(rel) === "." ? "" : norm(dirname(rel));
  for (;;) {
    const p = dir ? `${dir}/AGENTS.md` : "AGENTS.md";
    if (existsSync(join(root, p))) out.push(p);
    if (!dir) break;
    dir = dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "";
  }
  return out;
}

/** The repository-relative form of a path given on the command line (absolute or relative to cwd). */
function toRepoPath(root: string, cwd: string, p: string): string {
  const abs = resolve(cwd, p);
  const rel = relative(root, abs);
  if (rel === "") throw new AihubError(`'${p}' is the whole repository: name the files you change (aihub guidelines show --paths a.py,b.py), or run aihub guidelines check for the changes of this branch`);
  // on a separator: a folder named `..notes` is inside; another drive (an absolute rel) is not
  if (!isInside(abs, root)) throw new AihubError(`'${p}' is not inside the repository ${root}`);
  return norm(rel.split(sep).join("/"));
}

/** Collects the sources and rules for `paths` (repository-relative), nearest AGENTS.md first, de-duplicated. */
export function collectGuidelines(root: string, paths: string[], team: TeamConfig = loadTeam(root), o: { searchLogger?: boolean } = {}): GuidelinesResult {
  const sources = new Map<string, GuidelineSource>();
  const add = (path: string, kind: GuidelineSource["kind"], file: string, via?: string, text?: string) => {
    const s = sources.get(path) ?? { path, kind, appliesTo: [], ...(via ? { via } : {}), ...(text !== undefined ? { text } : {}) };
    if (!s.appliesTo.includes(file)) s.appliesTo.push(file);
    sources.set(path, s);
  };
  // the guideline files a source links to, one level deep: what Copilot reads through an .instructions.md
  const follow = (from: string, file: string, only?: (target: string) => boolean) => {
    for (const target of linksOf(read(join(root, from)) ?? "", from)) {
      if (target === from || (only && !only(target)) || !existsSync(join(root, target))) continue;
      if (!sources.has(target) || sources.get(target)!.kind === "guideline") add(target, "guideline", file, sources.get(target)?.via ?? from);
    }
  };
  // the nearest AGENTS.md of every file first (by depth, deepest first), then the higher ones
  const chains = paths.map((p) => ({ p, chain: agentsChain(root, p) }));
  const depth = (s: string) => s.split("/").length;
  const agents = [...new Set(chains.flatMap((c) => c.chain))].sort((a, b) => depth(b) - depth(a));
  for (const a of agents) for (const c of chains) if (c.chain.includes(a)) add(a, "AGENTS.md", c.p);
  for (const a of agents) for (const c of chains) if (c.chain.includes(a)) follow(a, c.p, (t) => t.startsWith(".github/guidelines/"));
  for (const [p, kind] of [["CLAUDE.md", "CLAUDE.md"], [".github/copilot-instructions.md", "copilot-instructions"]] as const) {
    if (existsSync(join(root, p))) for (const f of paths) add(p, kind, f);
  }
  const instDir = join(root, ".github", "instructions");
  if (existsSync(instDir)) {
    for (const n of readdirSync(instDir).filter((n) => n.endsWith(".instructions.md")).sort()) {
      const p = `.github/instructions/${n}`;
      const globs = applyToOf(read(join(root, p)) ?? "");
      for (const f of paths) if (!globs.length || globs.some((g) => globMatches(g, f))) add(p, "instructions", f);
    }
    for (const s of [...sources.values()].filter((x) => x.kind === "instructions")) for (const f of s.appliesTo) follow(s.path, f);
  }
  for (const g of guidelinesSettings(team).files) {
    const p = norm(g.path);
    if (existsSync(join(root, p))) for (const f of paths) if (!g.applyTo.length || g.applyTo.some((x) => globMatches(x, f))) add(p, "team.yaml", f);
  }
  // the guidelines that ship with aihub, when the team switched them on; the repository's own guideline of a topic wins
  // the repository's own logger module costs two git calls; the commit check makes do with what team.yaml says
  const codeRules = o.searchLogger === false ? codeRulesSettings(team) : codeRulesFor(root, paths, team);
  const overruled: { path: string; by: string }[] = [];
  // and the Sonar rules the team meets most (team.yaml sonar.rules and the ones learned from earlier PRs, lib/sonar.ts)
  const sonar = sonarGuidelines(team, readSonarStore(root, process.env));
  for (const b of [...builtinGuidelines(team, codeRules.logger.module, { teamFileExists: hasTeamFile(root, team), root }), ...sonar]) {
    const label = `aihub:${b.topic}`;
    const name = `${b.topic}.md`;
    if (/^applyTo:\s*""\s*$/m.test(b.text)) continue; // a topic whose files only the team can name, and the team did not
    const globs = applyToOf(b.text);
    const fits = paths.filter((f) => !globs.length || globs.some((g) => globMatches(g, f)));
    if (!fits.length) continue;
    const own = existsSync(join(root, ".github", "guidelines", name)) ? `.github/guidelines/${name}` : [...sources.values()].find((x) => x.path.split("/").pop() === name)?.path;
    if (own) {
      overruled.push({ path: label, by: own });
      continue;
    }
    for (const f of fits) add(label, "builtin", f, undefined, b.text);
  }
  const seen = new Set<string>();
  const bySource = new Map<string, GuidelineRule[]>();
  for (const s of sources.values()) {
    const own: GuidelineRule[] = [];
    for (const r of rulesOf(s.text ?? read(join(root, s.path)) ?? "", s.path, { onlyRules: s.kind === "guideline" || s.kind === "team.yaml" || s.kind === "builtin" })) {
      // "Read and follow [x](x.md)": its rules are in the list already, the pointer itself says nothing more
      const pointsTo = linksOf(r.text, s.path).filter((t) => sources.get(t)?.kind === "guideline");
      if (pointsTo.length && r.text.replace(/\[[^\]]*\]\([^)]*\)/g, "").replace(/[\s.:,;]+/g, " ").trim().split(" ").length <= 6) continue;
      const key = r.text.toLowerCase().replace(/[`*_]/g, "").replace(/[\s.;:]+$/g, "").replace(/\s+/g, " ");
      if (seen.has(key)) continue;
      seen.add(key);
      own.push(r);
    }
    bySource.set(s.path, own);
  }
  // the budget: every source keeps its first rules, the same number for all, until the whole fits; the rest is named
  const size = (cap: number) => [...bySource.values()].reduce((n, rs) => n + rs.slice(0, cap).reduce((m, r) => m + r.text.length + 12, 0), 0);
  let cap = Math.max(0, ...[...bySource.values()].map((rs) => rs.length));
  while (cap > 3 && size(cap) > RULES_BUDGET_CHARS) cap--;
  const rules: GuidelineRule[] = [];
  const more: GuidelinesResult["more"] = [];
  for (const [path, rs] of bySource) {
    rules.push(...rs.slice(0, cap));
    if (rs.length > cap) more.push({ path, hidden: rs.length - cap });
  }
  return { paths, sources: [...sources.values()], rules, more, ...(overruled.length ? { overruled } : {}), codeRules };
}

/** A team.yaml in the repository, or the team repository's (loadTeam gives {} only without either). */
export const hasTeamFile = (root: string, team: TeamConfig): boolean => existsSync(join(root, TEAM_FILE)) || Object.keys(team).length > 0;

/** The compact text: per source the files it applies to (when not all) and its rules; then error handling, logging and reuse. */
export function formatGuidelines(r: GuidelinesResult): string {
  const code = formatCodeRules(r.codeRules, r.paths);
  if (!r.sources.length) return [`No guideline files found for ${r.paths.join(", ")}.`, ...code].join("\n");
  const lines = [`Guidelines for ${r.paths.length} file(s); on a conflict the nearest AGENTS.md wins.`];
  for (const s of r.sources) {
    const own = r.rules.filter((x) => x.source.startsWith(`${s.path}:`));
    if (!own.length) continue;
    const scope = s.appliesTo.length === r.paths.length ? "" : ` (for ${s.appliesTo.join(", ")})`;
    lines.push(`[${s.path}]${s.via ? ` (via ${s.via})` : ""}${scope}`);
    for (const x of own) lines.push(`- ${x.text} (${x.source.slice(s.path.length + 1)})`);
    const hidden = r.more.find((m) => m.path === s.path);
    if (hidden) lines.push(`- … ${hidden.hidden} more rule(s) in ${s.kind === "builtin" ? `the aihub topic ${s.path.slice(6)}` : s.path}: ${s.kind === "builtin" ? "they apply too; ask for fewer files at once to see them" : "read them there when they concern your change"}`);
  }
  for (const o of r.overruled ?? []) lines.push(`(${o.path} left out: the repository has its own ${o.by}, which wins)`);
  return [...lines, ...code].join("\n");
}

/**
 * The rules for the files of a task, once: the same files with the same rules again within the session give one line
 * (`full` prints them again). A chat that did not see them yet (a new chat's first message) passes `full`.
 */
export function guidelinesShow(ctx: Ctx, o: { paths: string[]; json?: boolean; full?: boolean; cwd?: string }): string {
  if (!o.paths.length) throw new AihubError("usage: aihub guidelines show --paths <file>[,<file>...] [--full] [--json]");
  const cwd = o.cwd ?? ctx.cwd;
  const root = repoRoot(cwd);
  const paths = [...new Set(o.paths.map((p) => toRepoPath(root, cwd, p)))];
  const r = collectGuidelines(root, paths);
  // the user's own rules (aihub prefs, this PC, every repository): after the repository's, which win on a conflict
  const personal = activeRules(readPrefs(ctx.env)).map((x) => x.text);
  if (o.json) return JSON.stringify(personal.length ? { ...r, personal } : r);
  const base = formatGuidelines(r);
  const text = personal.length ? [base, "Your own rules (aihub prefs; this PC, every repository; the repository wins on a conflict):", ...personal.map((x) => `- ${x}`)].join("\n") : base;
  // per chat when the chat is known: a new chat in the same folder has not seen them yet
  if (shownBefore(root, `${ctx.env.OPENCODE_SESSION_ID?.trim() ?? ""}\u0000show\u0000${[...paths].sort().join(",")}`, text, ctx.now?.() ?? Date.now(), !!o.full))
    return `Same ${r.rules.length + personal.length} rule(s) as before for ${paths.join(", ")}: write by them (all again: aihub guidelines show --paths ${paths.join(",")} --full).`;
  return text;
}

// ---- check: the changed files and lines of the branch, the rules for them, and the team's linters ----

export interface Finding {
  source: string;
  file: string;
  line?: number;
  message: string;
}

/** Added line numbers per file from `git diff -U0` output. */
export function addedLines(diff: string): Map<string, Set<number>> {
  const out = new Map<string, Set<number>>();
  let file = "";
  for (const l of diff.split("\n")) {
    const f = /^\+\+\+ b\/(.+)$/.exec(l);
    if (f) {
      file = f[1];
      if (!out.has(file)) out.set(file, new Set());
      continue;
    }
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(l);
    if (h && file) {
      const start = Number(h[1]);
      const n = h[2] === undefined ? 1 : Number(h[2]);
      for (let i = 0; i < n; i++) out.get(file)!.add(start + i);
    }
  }
  return out;
}

/** Findings from linter output: "file:line[:col]: message", and sqlfluff's "== [file] FAIL" + "L:  3 | P:  1 | CODE | message". */
export function parseLinterOutput(name: string, out: string, root: string): Finding[] {
  const found: Finding[] = [];
  let current = "";
  for (const raw of out.replace(/\r\n/g, "\n").split("\n")) {
    const l = raw.trimEnd();
    const head = /^== \[(.+?)\] (?:FAIL|PASS)/.exec(l);
    if (head) {
      current = head[1];
      continue;
    }
    const sq = /^L:\s*(\d+)\s*\|\s*P:\s*\d+\s*\|\s*(\S+)\s*\|\s*(.*)$/.exec(l.trim());
    if (sq && current) {
      found.push({ source: name, file: current, line: Number(sq[1]), message: `${sq[2]} ${sq[3]}`.trim() });
      continue;
    }
    const m = /^(.+?):(\d+)(?::\d+)?:\s*(.+)$/.exec(l);
    if (m && !/^\s/.test(l)) found.push({ source: name, file: m[1], line: Number(m[2]), message: m[3] });
  }
  return found.map((f) => {
    const rel = relative(root, resolve(root, f.file)).split(sep).join("/");
    return { ...f, file: rel.startsWith("..") ? norm(f.file) : rel };
  });
}

/** Words that tell the reader what to do; a message without one (and without a "; ..." second part) only says what broke. */
const ACTION_WORDS =
  // "must" or "should" alone only repeat the rule; the reader needs the action
  /\b(set|fill|use|add|change|check|pass|give|provide|supply|enter|update|fix|configure|ensure|run|rename|remove|choose|create|install|zet|vul|gebruik|voeg|pas|controleer|kies|geef|maak|draai|wijzig|hernoem)\b/i;
/** The message of a raise or an error log on this line (the next lines when the call opens there), or "" without a message. */
function messageAt(lines: string[], i: number): string | undefined {
  const call = lines.slice(i, i + 4).join(" ");
  const m = /^\s*(?:raise\s+[\w.]+\s*\(|[\w.]*(?:log|logger|LOGGER)\w*\.(?:error|exception|critical)\s*\()\s*(?:[rbuf]{0,2})(["'])((?:\\.|(?!\1).)*)\1/i.exec(call);
  return m ? m[2] : undefined;
}
const guides = (msg: string) => ACTION_WORDS.test(msg) || /;\s*\S|\s[-–]\s\S|:\s+\S.*\b(to|naar|met|in)\b/.test(msg);

/**
 * Facts about error handling, logging and reuse on the changed lines (never a failure): print() and an own logging setup
 * beside the team logger, a raise or an error log that says what broke but not what to do, and a new file next to a file
 * that already fits. Python only, except the new-file check.
 */
export function codeNotes(root: string, o: { files: string[]; added: Map<string, Set<number>>; newFiles: Set<string>; base: string; rules: CodeRules }): Finding[] {
  const notes: Finding[] = [];
  const { rules } = o;
  const loggerName = rules.logger.importLine ? `\`${rules.logger.importLine}\`` : rules.logger.module ? rules.logger.module : "the repository's logger";
  const stem = rules.logger.module?.split("/").pop()?.replace(/\.py$/, "");
  for (const f of o.files.filter((x) => x.endsWith(".py"))) {
    const body = read(join(root, f));
    if (body === undefined) continue;
    const lines = body.replace(/\r\n/g, "\n").split("\n");
    const isNew = o.newFiles.has(f);
    const changed = isNew ? lines.map((_, i) => i + 1) : [...(o.added.get(f) ?? [])].sort((a, b) => a - b);
    const isLoggerModule = f === rules.logger.module;
    const importsTeamLogger = stem ? new RegExp(`\\b${stem}\\b`).test(body) : false;
    // a file that already prints everywhere and does not use the team logger keeps its style (the team's choice)
    const changedSet = new Set(changed);
    const printFile = !isNew && rules.keepPrintStyleInPrintFiles && !importsTeamLogger && lines.some((l, i) => !changedSet.has(i + 1) && /(^|[^\w.])print\s*\(/.test(l));
    const printOk = rules.printAllowedIn.some((g) => globMatches(g, f)) || isTestFile(f) || printFile;
    const isEntrypoint = /__name__\s*==\s*["']__main__["']/.test(body);
    const configureFn = /^([A-Za-z_][\w.]*)\s*\(/.exec(rules.logger.configureInEntrypoint ?? "")?.[1]?.split(".").pop();
    for (const n of changed) {
      const l = lines[n - 1] ?? "";
      if (/^\s*#/.test(l)) continue;
      if (/(^|[^\w.])print\s*\(/.test(l) && !printOk)
        notes.push({ source: "logging", file: f, line: n, message: `print() on a changed line: log through ${loggerName} (info for what the user should see)` });
      if (!isLoggerModule && /logging\.basicConfig\s*\(|logging\.(StreamHandler|FileHandler)\s*\(|\.addHandler\s*\(/.test(l))
        notes.push({ source: "logging", file: f, line: n, message: `own logging setup: the team logger ${loggerName} does that; use it` });
      if (!isLoggerModule && rules.logger.offersLoggerFunction && /logging\.getLogger\s*\(/.test(l))
        notes.push({ source: "logging", file: f, line: n, message: `logging.getLogger beside the team logger: use ${loggerName}` });
      if (!isLoggerModule && configureFn && (!isEntrypoint || /^\S/.test(l)) && new RegExp(`(^|[^\\w.])${configureFn}\\s*\\(`).test(l) && !/^\s*def\s/.test(l))
        notes.push({ source: "logging", file: f, line: n, message: `${configureFn}() ${isEntrypoint ? "at module level" : "outside the entrypoint"}: call it once, in main() or under if __name__ == "__main__"; a module only gets its logger` });
      if (/^\s*raise\s+[\w.]+\s*(\(\s*\))?\s*(#.*)?$/.test(l))
        notes.push({ source: "errors", file: f, line: n, message: `raise without a message: say ${rules.messageStyle}` });
      const msg = messageAt(lines, n - 1);
      if (msg !== undefined && !guides(msg))
        notes.push({ source: "errors", file: f, line: n, message: `the message "${short(msg).slice(0, 80)}" says what broke, not what to do: add ${rules.messageStyle}` });
    }
  }
  if (rules.preferExistingFiles) {
    const tokens = (p: string) => (p.split("/").pop() ?? "").replace(/\.[^.]+$/, "").toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 4);
    const news = [...o.newFiles].filter((x) => !isTestFile(x)).sort();
    const dirOf = (f: string) => (f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : "");
    // what is next to every new file at the base: one ls-tree for all their folders, not one per folder
    const dirs = new Map<string, string[]>([...new Set(news.map(dirOf))].map((d) => [d, []]));
    if (dirs.size) {
      const listed = git(root, ["ls-tree", "--name-only", o.base, "--", ...[...dirs.keys()].map((d) => (d ? `${d}/` : "."))], { allowFail: true });
      for (const e of listed.split("\n").map((s) => s.trim()).filter(Boolean)) dirs.get(dirOf(e))?.push(e);
    }
    for (const f of news) {
      const dir = dirOf(f);
      const ext = f.slice(f.lastIndexOf("."));
      const mine = tokens(f);
      const fits = dirs.get(dir)!.filter((e) => e !== f && e.endsWith(ext) && !isTestFile(e) && tokens(e).some((t) => mine.some((m) => m.startsWith(t.slice(0, 5)) || t.startsWith(m.slice(0, 5)))));
      const logger = ext === ".py" && rules.logger.module && rules.logger.module !== f && LOGGER_NAME.test(f) ? rules.logger.module : undefined;
      if (fits.length || logger)
        notes.push({ source: "reuse", file: f, message: `new file while ${logger ?? fits.slice(0, 2).join(", ")} already exists: extend that unless it does not fit, and say why in the report` });
    }
  }
  return notes;
}

/**
 * The machine checks of the guideline rules (`<!-- check: forbid "regex" in glob [except glob] -->` or `require`) on the
 * changed files: forbid looks at the changed lines, require at the whole changed file. A note with the rule's own text.
 */
export function ruleCheckNotes(root: string, rules: GuidelineRule[], files: string[], added: Map<string, Set<number>>, newFiles: Set<string>): Finding[] {
  const notes: Finding[] = [];
  for (const r of rules.filter((x) => x.check)) {
    const c = r.check!;
    let re: RegExp;
    try {
      re = new RegExp(c.pattern);
    } catch {
      continue; // `aihub guidelines lint` names a pattern that is no regex
    }
    for (const f of files.filter((x) => c.in.some((g) => globMatches(g, x)) && !c.except.some((g) => globMatches(g, x)))) {
      const body = read(join(root, f));
      if (body === undefined) continue;
      const lines = body.replace(/\r\n/g, "\n").split("\n");
      if (c.mode === "require") {
        if (!re.test(body)) notes.push({ source: "guideline", file: f, message: `${r.text} (${r.source})` });
        continue;
      }
      // name: the file name of a new file (an existing file keeps its name: renaming it is no smallest change)
      if (c.mode === "name") {
        if (newFiles.has(f) && !re.test(f.split("/").pop() ?? f)) notes.push({ source: "guideline", file: f, message: `${r.text} (${r.source})` });
        continue;
      }
      const changed = newFiles.has(f) ? lines.map((_, i) => i + 1) : [...(added.get(f) ?? [])].sort((a, b) => a - b);
      for (const n of changed) if (re.test(lines[n - 1] ?? "")) notes.push({ source: "guideline", file: f, line: n, message: `${r.text} (${r.source})` });
    }
  }
  return notes;
}

// ---- lint: the repository's own guidance files, so agents can read them ----

const WORDS_MAX = 600;

/**
 * Problems in the guidance files that keep their rules from an agent: an `applyTo` that fits no tracked file, a link to a
 * file that does not exist, and in a guideline file: no `## Rules` section, a rule over several lines, rules in a table, a
 * check marker that is no regex, more than about 600 words.
 */
export function lintGuidelines(root: string, team: TeamConfig = loadTeam(root)): Finding[] {
  const out: Finding[] = [];
  const tracked = git(root, ["ls-files", "-z"], { allowFail: true }).split("\0").filter(Boolean);
  const linkers: string[] = tracked.filter((f) => /(^|\/)AGENTS\.md$/.test(f) || f === ".github/copilot-instructions.md" || /^\.github\/instructions\/[^/]+\.instructions\.md$/.test(f));
  const guides = new Set<string>(guidelineFilePaths(team).map(norm));
  for (const f of linkers) {
    const text = read(join(root, f)) ?? "";
    if (f.endsWith(".instructions.md")) {
      const globs = applyToOf(text);
      if (globs.length && !tracked.some((t) => globs.some((g) => globMatches(g, t)))) out.push({ source: "guidelines", file: f, message: `applyTo ${globs.join(",")} fits no file in the repository: the rules never reach an agent` });
    }
    for (const target of linksOf(text, f)) {
      if (!existsSync(join(root, target))) out.push({ source: "guidelines", file: f, message: `the link to ${target} goes nowhere` });
      else if (f.endsWith(".instructions.md") || target.startsWith(".github/guidelines/")) guides.add(target);
    }
  }
  for (const g of guides) {
    const text = read(join(root, g));
    if (text === undefined) continue;
    const lines = text.replace(/\r\n/g, "\n").split("\n");
    const section = rulesSection(lines);
    if (!section) out.push({ source: "guidelines", file: g, message: "no ## Rules section: agents get every list item, also the examples; put the rules under ## Rules" });
    const [from, to] = section ?? [0, lines.length];
    let fence = false;
    let inItem = false;
    for (let i = from; i < to; i++) {
      const l = lines[i];
      if (/^\s*(```|~~~)/.test(l)) fence = !fence;
      if (fence) continue;
      if (/^\s*(?:[-*+]|\d+[.)])\s+\S/.test(l)) {
        inItem = true;
        const c = CHECK.exec(l);
        if (c) {
          try {
            new RegExp(c[2]);
          } catch {
            out.push({ source: "guidelines", file: g, line: i + 1, message: `the check pattern "${c[2]}" is no regular expression` });
          }
        }
        continue;
      }
      if (inItem && /^\s+\S/.test(l) && !/^\s*<!--/.test(l)) out.push({ source: "guidelines", file: g, line: i + 1, message: "a rule over several lines: put it on one line (one line per rule)" });
      else if (/^\s*\|.*\|\s*$/.test(l) && section && !/^\s*\|[\s:|-]+\|\s*$/.test(l)) out.push({ source: "guidelines", file: g, line: i + 1, message: "a rule in a table is not read as a rule: make it a list item" });
      if (!l.trim() || /^\S/.test(l)) inItem = false;
    }
    const words = text.replace(/```[\s\S]*?```/g, "").split(/\s+/).filter(Boolean).length;
    if (words > WORDS_MAX) out.push({ source: "guidelines", file: g, message: `${words} words: keep a guideline under about ${WORDS_MAX} (split it per subject)` });
  }
  // one finding per table, not per row
  const seenTable = new Set<string>();
  return out.filter((f) => {
    if (!f.message.startsWith("a rule in a table")) return true;
    const k = `${f.file}:${Math.floor((f.line ?? 0) / 50)}`;
    if (seenTable.has(k)) return false;
    seenTable.add(k);
    return true;
  });
}

export function guidelinesLint(ctx: Ctx, o: { json?: boolean }): { text: string; code: number } {
  const root = repoRoot(ctx.cwd);
  const found = lintGuidelines(root);
  if (o.json) return { text: JSON.stringify({ problems: found }), code: found.length ? 1 : 0 };
  if (!found.length) return { text: "The guidance files read well: every link works, every applyTo fits a file, the rules are one line each.", code: 0 };
  return { text: [`${found.length} problem(s) in the guidance files:`, ...found.map((f) => `- ${f.file}${f.line ? `:${f.line}` : ""}: ${f.message}`)].join("\n"), code: 1 };
}

const quote = (s: string) => (/^[\w./:@-]+$/.test(s) ? s : `"${s.replace(/"/g, '\\"')}"`);

export interface CheckResult {
  base: string;
  baseReason: string;
  files: string[];
  findings: Finding[];
  /** linters that could not run (not installed, failed to start) */
  skipped: { name: string; why: string }[];
  rules: GuidelineRule[];
  /** facts about error handling, logging and reuse on the changed lines; they never fail the check */
  notes: Finding[];
  codeRules: CodeRules;
}

/** The team's linters on `files`; only the findings `keep` accepts (the changed lines). Linters that cannot start are skipped. */
function runLinters(root: string, team: TeamConfig, files: string[], keep: (f: Finding) => boolean, loggerModule: () => string | undefined): { findings: Finding[]; skipped: CheckResult["skipped"] } {
  const findings: Finding[] = [];
  const skipped: CheckResult["skipped"] = [];
  // the builtin set switched on and the team's linter is Ruff: its rules through a temporary config that extends the repository's
  const builtinOn = builtinSettings(team, { teamFileExists: hasTeamFile(root, team) }).enabled;
  let ruffConfig: string | undefined;
  const ruffCommand = (command: string): string => {
    if (!builtinOn || !/^ruff check\b/.test(command)) return command;
    if (!ruffConfig) {
      ruffConfig = join(mkdtempSync(join(tmpdir(), "aihub-ruff-")), "ruff.toml");
      writeFileSync(ruffConfig, builtinRuffConfig(root, team, loggerModule()), "utf8");
    }
    return command.replace(/^ruff check\b/, `ruff check --config ${quote(ruffConfig.replace(/\\/g, "/"))}`);
  };
  for (const l of guidelinesSettings(team).linters) {
    const mine = files.filter((f) => l.files.some((g) => globMatches(g, f)) && existsSync(join(root, f)));
    if (!mine.length) continue;
    const base = ruffCommand(l.command);
    const cmd = base.includes("{files}") ? base.replace("{files}", mine.map(quote).join(" ")) : `${base} ${mine.map(quote).join(" ")}`;
    const opts = { cwd: root, encoding: "utf8", timeout: 120_000, windowsHide: true } as const;
    const direct = withoutShell(cmd, root); // `ruff check a.py` needs no shell: one process start less
    const r = direct ? spawnSync(direct.cmd, direct.args, opts) : spawnSync(cmd, { ...opts, shell: true });
    const out = `${r.stdout ?? ""}\n${r.stderr ?? ""}`;
    // 127: the shell did not find the command; Windows says it in words; a Python linter that is missing says No module named
    if (r.error || r.status === 127 || /not recognized as an internal or external command|command not found|No module named/i.test(out)) {
      skipped.push({ name: l.name, why: r.error ? r.error.message : "not installed" });
      continue;
    }
    findings.push(...parseLinterOutput(l.name, out, root).filter((f) => mine.includes(f.file)).filter(keep));
  }
  if (ruffConfig) rmSync(dirname(ruffConfig), { recursive: true, force: true });
  return { findings, skipped };
}

export async function guidelinesCheck(ctx: Ctx, o: { base?: string; json?: boolean; full?: boolean }): Promise<{ text: string; code: number; mergeBase: string; switchedOff: SwitchedOff[] }> {
  const root = repoRoot(ctx.cwd);
  const branch = (() => {
    try {
      return currentBranch(root);
    } catch {
      return "";
    }
  })();
  const { target, reason } = o.base ? { target: o.base, reason: "given with --base" } : await chooseTarget(ctx, root, branch);
  const ref = hasRef(root, `origin/${target}`) ? `origin/${target}` : hasRef(root, target) ? target : "";
  if (!ref) throw new AihubError(`base '${target}' not found (fetch it, or pass --base <branch>)`);
  const mb = git(root, ["merge-base", "HEAD", ref], { allowFail: true }).trim() || ref; // the order mergeBase() and the base branch use: one remembered answer
  // committed and uncommitted changes against the branch point (names, status and lines from one diff), plus new files git does not track yet
  const diff = diffWithStatus(root, [mb]);
  const changed = diff.files.filter((f) => "ACMR".includes(f.status)).map((f) => f.path);
  const untracked = git(root, ["ls-files", "--others", "--exclude-standard"], { allowFail: true }).split("\n").map((s) => s.trim()).filter(Boolean);
  const files = [...new Set([...changed, ...untracked])].sort();
  const lines = addedLines(diff.patch);
  const isNew = new Set(untracked);
  const onChanged = (f: Finding) => !f.line || isNew.has(f.file) || lines.get(f.file)?.has(f.line) === true;
  const team = loadTeam(root);
  // the guidelines first: Ruff's logger then comes from their code rules instead of a second search (two git processes)
  const collected = files.length ? collectGuidelines(root, files, team) : undefined;
  const { findings, skipped } = runLinters(root, team, files, onChanged, () => collected?.codeRules.logger.module);
  const rules = collected?.rules ?? [];
  const codeRules = collected?.codeRules ?? codeRulesSettings(team);
  const added = diff.files.filter((f) => f.status === "A").map((f) => f.path);
  const present = files.filter((f) => existsSync(join(root, f)));
  const newFiles = new Set([...added, ...untracked]);
  const notes = [...codeNotes(root, { files: present, added: lines, newFiles, base: mb, rules: codeRules }), ...ruleCheckNotes(root, collected?.rules ?? [], present, lines, newFiles)];
  const res: CheckResult = { base: target, baseReason: reason, files, findings, skipped, rules, notes, codeRules };
  const code = findings.length ? 1 : 0;
  const switchedOff = switchedOffInDiff(diff);
  if (o.json) return { text: JSON.stringify(res), code, mergeBase: mb, switchedOff };
  const out: string[] = [`${files.length} changed file(s) against ${target} (${reason}).`];
  if (findings.length) {
    out.push(`${findings.length} violation(s) on changed lines:`);
    for (const f of findings) out.push(`- ${f.source}: ${f.file}${f.line ? `:${f.line}` : ""}: ${f.message}`);
  } else {
    // never "no violations" when no linter looked: that read as "lint is green" right before a red pipeline
    const looked = guidelinesSettings(team).linters.filter((l) => files.some((f) => l.files.some((g) => globMatches(g, f))) && !skipped.some((s) => s.name === l.name));
    out.push(looked.length ? `No linter violations on the changed lines. Ran: ${looked.map((l) => l.name).join(", ")}.` : "No linter is set for these files (team.yaml guidelines.linters), so none ran; aihub commit runs Ruff on changed Python files where the repository uses it, the pipeline lints the rest.");
  }
  for (const s of skipped) out.push(`skipped ${s.name}: ${s.why}`);
  if (notes.length) {
    out.push(`${notes.length} note(s) on error handling, logging and reuse: the team rules for code you wrote. Fix each one now (its text says how), or name it in your report with the reason; they do not fail the check:`);
    for (const n of notes) out.push(`- ${n.source}: ${n.file}${n.line ? `:${n.line}` : ""}: ${n.message}`);
  }
  if (rules.length) {
    // the same rules in full once per session (8 hours): after that one line, so ten checks do not put them in the context ten times
    const shown = shownBefore(root, `${ctx.env.OPENCODE_SESSION_ID?.trim() ?? ""}\u0000check`, rules.map((r) => `${r.text}\u0000${r.source}`).join("\n"), ctx.now?.() ?? Date.now(), !!o.full);
    if (shown) out.push(`Check the changed lines against the same ${rules.length} rules as before (all of them again: aihub guidelines check --full).`);
    else {
      out.push("Check the changed lines against these rules yourself:");
      for (const r of rules) out.push(`- ${r.text} (${r.source})`);
    }
  }
  return { text: out.join("\n"), code, mergeBase: mb, switchedOff };
}

/**
 * The safety net of `aihub commit`: the guidelines on the lines of this commit only (the staged diff, already read by the
 * commit, so no git process of its own). Violations are the team's linters and the rules with a machine check
 * (`<!-- check: ... -->`); notes are the facts on error handling and logging. A `require` check counts for new files only,
 * so an old file never stops a commit for what it lacked before.
 */
export function commitGuidelines(root: string, team: TeamConfig, staged: { patch: string; files: { status: string; path: string }[] }): { violations: Finding[]; notes: Finding[]; skipped: CheckResult["skipped"] } {
  const files = staged.files.filter((f) => "ACMR".includes(f.status) && existsSync(join(root, f.path))).map((f) => f.path);
  if (!files.length) return { violations: [], notes: [], skipped: [] };
  const lines = addedLines(staged.patch);
  const newFiles = new Set(staged.files.filter((f) => f.status === "A").map((f) => f.path));
  const onChanged = (f: Finding) => !f.line || newFiles.has(f.file) || lines.get(f.file)?.has(f.line) === true;
  const collected = collectGuidelines(root, files, team, { searchLogger: false });
  const { findings, skipped } = runLinters(root, team, files, onChanged, () => collected.codeRules.logger.module);
  const ruled = ruleCheckNotes(root, collected.rules, files, lines, newFiles).filter((n) => n.line || newFiles.has(n.file));
  const notes = codeNotes(root, { files, added: lines, newFiles, base: "HEAD", rules: { ...collected.codeRules, preferExistingFiles: false } });
  return { violations: [...findings, ...ruled], notes, skipped };
}

const RULES_SESSION_MS = 8 * 60 * 60 * 1000;

/** True when this worktree printed the same text under `slot` within the session; else it records it as printed now. */
function shownBefore(root: string, slot: string, text: string, now: number, full: boolean): boolean {
  const key = `${root}\u0000${slot}`;
  try {
    const file = aihubDir(root, "guidelines-shown.json");
    let seen: Record<string, { key: string; at: number }> = {};
    try {
      seen = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      /* first time here */
    }
    const last = seen[key];
    if (!full && last?.key === text && now - last.at < RULES_SESSION_MS) return true;
    for (const [k, v] of Object.entries(seen)) if (!(now - v.at < RULES_SESSION_MS)) delete seen[k];
    seen[key] = { key: text, at: now };
    ensureDir(dirname(file));
    writeFileSync(file, JSON.stringify(seen), "utf8");
  } catch {
    /* no git dir to remember it in: print them */
  }
  return false;
}
