import { spawnSync } from "./proc.js";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { chooseTarget } from "./branch.js";
import type { Ctx } from "./context.js";
import { AihubError } from "./errors.js";
import { currentBranch, git, hasRef, repoRoot } from "./git.js";
import { globToRegExp, loadTeam, type TeamConfig } from "./team.js";

/**
 * The rules that apply to a set of files, collected from the places agents and editors already read:
 * AGENTS.md in the folder of the file and every folder above it (the nearest wins on a conflict, the higher ones add),
 * CLAUDE.md, .github/copilot-instructions.md, .github/instructions/*.instructions.md whose `applyTo` globs match, and the
 * files team.yaml lists under `guidelines:`. Only the rules (list items), de-duplicated, each with its source, so it costs
 * few tokens.
 */
export interface GuidelineSource {
  /** repository-relative path */
  path: string;
  kind: "AGENTS.md" | "CLAUDE.md" | "copilot-instructions" | "instructions" | "team.yaml";
  /** the files of the request this source applies to */
  appliesTo: string[];
}
export interface GuidelineRule {
  text: string;
  /** "path:line" */
  source: string;
}
export interface GuidelinesResult {
  paths: string[];
  sources: GuidelineSource[];
  rules: GuidelineRule[];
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
  files: string[];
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

/**
 * `guidelines:` in team.yaml: a list of files (the old form), or `{ files: [...], linters: [...] }`. A linter is a preset name
 * (ruff, sqlfluff) or `{ name, command, files }`.
 */
export function guidelinesSettings(team: TeamConfig): GuidelinesSettings {
  const g = (team as Record<string, unknown>).guidelines;
  if (Array.isArray(g)) return { files: asList(g), linters: [] };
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
  return { files: asList(o.files), linters };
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
  const uses = git(root, ["grep", "-h", "-E", `^\\s*(from\\s+[A-Za-z0-9_.]*\\b${stem}\\s+import\\s+.+|import\\s+[A-Za-z0-9_.]*\\b${stem}\\b.*)$`, "--", "*.py"], { allowFail: true })
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const count = new Map<string, number>();
  for (const u of uses) count.set(u, (count.get(u) ?? 0) + 1);
  // a module imports the logger function; the entrypoint also imports the configure call: the import with the logger function first
  const getter = LOGGER_FUNCTION.exec(best.body)?.[1];
  const hasGetter = (line: string) => (getter && new RegExp(`\\b${getter}\\b`).test(line) ? 1 : 0);
  const importLine = [...count.entries()].sort((a, b) => hasGetter(b[0]) - hasGetter(a[0]) || b[1] - a[1] || a[0].length - b[0].length)[0]?.[0];
  return { module: best.p, importLine, from: "repository", offersLoggerFunction: LOGGER_FUNCTION.test(best.body), functions: publicFunctions(best.body) };
}

/** What the logger module itself tells: the logger line the files use, its configure function and its debug variable. */
function fillFromModule(root: string, l: CodeRules["logger"], body: string): void {
  const fns = [...body.matchAll(/^def\s+([A-Za-z]\w*)\s*\(/gm)].map((m) => m[1]);
  const getter = fns.find((f) => /^(get|make|create|build)_?logger$/i.test(f));
  if (!l.getLoggerCall && getter) {
    const uses = git(root, ["grep", "-h", "-E", `^[A-Za-z_][A-Za-z0-9_]*[[:space:]]*=[[:space:]]*${getter}\\(`, "--", "*.py"], { allowFail: true })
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

/** A repository path matches a glob; "**\/x" also matches "x" at the root. */
export function globMatches(glob: string, path: string): boolean {
  const g = norm(glob.trim());
  if (!g) return false;
  if (globToRegExp(g).test(path)) return true;
  return g.startsWith("**/") && globToRegExp(g.slice(3)).test(path);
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

/**
 * The rules of a guideline file: its list items (`-`, `*`, `1.`), outside code blocks and front matter. A file without
 * list items gives its first plain lines (at most 12). Each rule with its line.
 */
export function rulesOf(text: string, path: string): GuidelineRule[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const out: GuidelineRule[] = [];
  const plain: GuidelineRule[] = [];
  let fence = false;
  let front = lines[0] === "---";
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (front) {
      if (i > 0 && l === "---") front = false;
      continue;
    }
    if (/^\s*(```|~~~)/.test(l)) {
      fence = !fence;
      continue;
    }
    if (fence) continue;
    const item = /^\s*(?:[-*+]|\d+[.)])\s+(.*\S)\s*$/.exec(l);
    if (item) {
      // a continuation line of the same item is not read: one line per rule keeps it short
      out.push({ text: short(item[1]), source: `${path}:${i + 1}` });
      continue;
    }
    const t = l.trim();
    if (t && !/^#/.test(t) && !/^[|>]/.test(t) && plain.length < 12) plain.push({ text: short(t), source: `${path}:${i + 1}` });
  }
  return out.length ? out : plain;
}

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
  if (rel.startsWith("..") || rel === "") throw new AihubError(`'${p}' is not inside the repository ${root}`);
  return norm(rel.split(sep).join("/"));
}

/** Collects the sources and rules for `paths` (repository-relative), nearest AGENTS.md first, de-duplicated. */
export function collectGuidelines(root: string, paths: string[], team: TeamConfig = loadTeam(root)): GuidelinesResult {
  const sources = new Map<string, GuidelineSource>();
  const add = (path: string, kind: GuidelineSource["kind"], file: string) => {
    const s = sources.get(path) ?? { path, kind, appliesTo: [] };
    if (!s.appliesTo.includes(file)) s.appliesTo.push(file);
    sources.set(path, s);
  };
  // the nearest AGENTS.md of every file first (by depth, deepest first), then the higher ones
  const chains = paths.map((p) => ({ p, chain: agentsChain(root, p) }));
  const depth = (s: string) => s.split("/").length;
  const agents = [...new Set(chains.flatMap((c) => c.chain))].sort((a, b) => depth(b) - depth(a));
  for (const a of agents) for (const c of chains) if (c.chain.includes(a)) add(a, "AGENTS.md", c.p);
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
  }
  for (const g of guidelinesSettings(team).files) {
    const p = norm(g);
    if (existsSync(join(root, p))) for (const f of paths) add(p, "team.yaml", f);
  }
  const seen = new Set<string>();
  const rules: GuidelineRule[] = [];
  for (const s of sources.values()) {
    for (const r of rulesOf(read(join(root, s.path)) ?? "", s.path)) {
      const key = r.text.toLowerCase().replace(/[`*_]/g, "").replace(/[\s.;:]+$/g, "").replace(/\s+/g, " ");
      if (seen.has(key)) continue;
      seen.add(key);
      rules.push(r);
    }
  }
  return { paths, sources: [...sources.values()], rules, codeRules: codeRulesFor(root, paths, team) };
}

/** The compact text: per source the files it applies to (when not all) and its rules; then error handling, logging and reuse. */
export function formatGuidelines(r: GuidelinesResult): string {
  const code = formatCodeRules(r.codeRules, r.paths);
  if (!r.sources.length) return [`No guideline files found for ${r.paths.join(", ")}.`, ...code].join("\n");
  const lines = [`Guidelines for ${r.paths.length} file(s); on a conflict the nearest AGENTS.md wins.`];
  for (const s of r.sources) {
    const own = r.rules.filter((x) => x.source.startsWith(`${s.path}:`));
    if (!own.length) continue;
    const scope = s.appliesTo.length === r.paths.length ? "" : ` (for ${s.appliesTo.join(", ")})`;
    lines.push(`[${s.path}]${scope}`);
    for (const x of own) lines.push(`- ${x.text} (${x.source.slice(s.path.length + 1)})`);
  }
  return [...lines, ...code].join("\n");
}

export function guidelinesShow(ctx: Ctx, o: { paths: string[]; json?: boolean }): string {
  if (!o.paths.length) throw new AihubError("usage: aihub guidelines show --paths <file>[,<file>...] [--json]");
  const root = repoRoot(ctx.cwd);
  const paths = [...new Set(o.paths.map((p) => toRepoPath(root, ctx.cwd, p)))];
  const r = collectGuidelines(root, paths);
  return o.json ? JSON.stringify(r) : formatGuidelines(r);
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
    const dirs = new Map<string, string[]>();
    for (const f of [...o.newFiles].filter((x) => !isTestFile(x)).sort()) {
      const dir = f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : "";
      if (!dirs.has(dir)) dirs.set(dir, git(root, ["ls-tree", "--name-only", o.base, dir ? `${dir}/` : "."], { allowFail: true }).split("\n").map((s) => s.trim()).filter(Boolean));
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

export async function guidelinesCheck(ctx: Ctx, o: { base?: string; json?: boolean }): Promise<{ text: string; code: number }> {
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
  const mb = git(root, ["merge-base", ref, "HEAD"], { allowFail: true }).trim() || ref;
  // committed and uncommitted changes against the branch point, plus new files git does not track yet
  const changed = git(root, ["diff", "--name-only", "--diff-filter=ACMR", mb], { allowFail: true }).split("\n").map((s) => s.trim()).filter(Boolean);
  const untracked = git(root, ["ls-files", "--others", "--exclude-standard"], { allowFail: true }).split("\n").map((s) => s.trim()).filter(Boolean);
  const files = [...new Set([...changed, ...untracked])].sort();
  const lines = addedLines(git(root, ["diff", "-U0", "--diff-filter=ACMR", mb], { allowFail: true }));
  const isNew = new Set(untracked);
  const onChanged = (f: Finding) => !f.line || isNew.has(f.file) || lines.get(f.file)?.has(f.line) === true;
  const team = loadTeam(root);
  const findings: Finding[] = [];
  const skipped: CheckResult["skipped"] = [];
  for (const l of guidelinesSettings(team).linters) {
    const mine = files.filter((f) => l.files.some((g) => globMatches(g, f)) && existsSync(join(root, f)));
    if (!mine.length) continue;
    const cmd = l.command.includes("{files}") ? l.command.replace("{files}", mine.map(quote).join(" ")) : `${l.command} ${mine.map(quote).join(" ")}`;
    const r = spawnSync(cmd, { cwd: root, shell: true, encoding: "utf8", timeout: 120_000, windowsHide: true });
    const out = `${r.stdout ?? ""}\n${r.stderr ?? ""}`;
    // 127: the shell did not find the command; Windows says it in words; a Python linter that is missing says No module named
    if (r.error || r.status === 127 || /not recognized as an internal or external command|command not found|No module named/i.test(out)) {
      skipped.push({ name: l.name, why: r.error ? r.error.message : "not installed" });
      continue;
    }
    findings.push(...parseLinterOutput(l.name, out, root).filter((f) => mine.includes(f.file)).filter(onChanged));
  }
  const collected = files.length ? collectGuidelines(root, files, team) : undefined;
  const rules = collected?.rules ?? [];
  const codeRules = collected?.codeRules ?? codeRulesSettings(team);
  const added = git(root, ["diff", "--name-only", "--diff-filter=A", mb], { allowFail: true }).split("\n").map((s) => s.trim()).filter(Boolean);
  const notes = codeNotes(root, { files: files.filter((f) => existsSync(join(root, f))), added: lines, newFiles: new Set([...added, ...untracked]), base: mb, rules: codeRules });
  const res: CheckResult = { base: target, baseReason: reason, files, findings, skipped, rules, notes, codeRules };
  const code = findings.length ? 1 : 0;
  if (o.json) return { text: JSON.stringify(res), code };
  const out: string[] = [`${files.length} changed file(s) against ${target} (${reason}).`];
  if (findings.length) {
    out.push(`${findings.length} violation(s) on changed lines:`);
    for (const f of findings) out.push(`- ${f.source}: ${f.file}${f.line ? `:${f.line}` : ""}: ${f.message}`);
  } else out.push("No linter violations on the changed lines.");
  for (const s of skipped) out.push(`skipped ${s.name}: ${s.why}`);
  if (notes.length) {
    out.push(`${notes.length} note(s) on error handling, logging and reuse: the team rules for code you wrote. Fix each one now (its text says how), or name it in your report with the reason; they do not fail the check:`);
    for (const n of notes) out.push(`- ${n.source}: ${n.file}${n.line ? `:${n.line}` : ""}: ${n.message}`);
  }
  if (rules.length) {
    out.push("Check the changed lines against these rules yourself:");
    for (const r of rules) out.push(`- ${r.text} (${r.source})`);
  }
  return { text: out.join("\n"), code };
}
