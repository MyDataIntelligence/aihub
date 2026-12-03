import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";

/**
 * Git's answers read from the `.git` files instead of starting git. On the work laptop the antivirus scans every process
 * start, and one git process costs about half a second there; most of what aihub asks git (the branch, a commit of a ref, the
 * remote URL, the git folders) is a small file away.
 *
 * Correct before fast: anything unexpected returns undefined and the caller asks git. That is: a git variable that points
 * elsewhere, `extensions.*` (reftable, worktreeConfig), `[include]`/`[includeIf]`, `core.worktree`, a bare clone, a quoted or
 * escaped config value, a ref name git would read as a revision expression or an object id, a missing ref where git's
 * answer is not certain, an ambiguous short name. Only plain reads are answered; nothing here writes.
 *
 * Used by `spawnSync` in proc.ts for the git reads it recognises (`answerFromFiles`), so every caller profits without change.
 */

export interface GitFolders {
  /** The work tree: the folder that holds `.git`. */
  root: string;
  /** This work tree's own git folder (`.git`, or `.git/worktrees/<name>` for a linked worktree). */
  gitDir: string;
  /** The git folder all worktrees share. */
  commonDir: string;
}

const REPOSITORY_VARIABLES = ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE"];

/**
 * The git folders of `dir` read from the files, without starting git: the nearest `.git` folder, or the `gitdir:` line of a
 * `.git` file plus its `commondir`. Undefined when a git variable points elsewhere or nothing is found (a bare clone): the
 * caller then asks git.
 */
export function gitFolders(dir: string, env: NodeJS.ProcessEnv = process.env): GitFolders | undefined {
  if (REPOSITORY_VARIABLES.some((v) => env[v])) return undefined;
  for (let d = resolve(dir); ; d = dirname(d)) {
    const dot = join(d, ".git");
    try {
      const st = statSync(dot);
      if (st.isDirectory()) return statSync(join(dot, "HEAD")).isFile() ? { root: d, gitDir: dot, commonDir: dot } : undefined;
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dot, "utf8"));
      if (!m) return undefined;
      const gitDir = resolve(d, m[1]);
      let commonDir = gitDir;
      try {
        commonDir = resolve(gitDir, readFileSync(join(gitDir, "commondir"), "utf8").trim());
      } catch {
        /* a submodule or a plain gitdir link: its own folder is the common one */
      }
      return { root: d, gitDir, commonDir };
    } catch {
      /* no .git here (or unreadable): one folder up */
    }
    if (dirname(d) === d) return undefined;
  }
}

/** The branch HEAD points at, from the HEAD file ("HEAD" when detached, like `git rev-parse --abbrev-ref HEAD`); undefined when unreadable. */
export function headBranch(gitDir: string): string | undefined {
  try {
    const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
    const m = /^ref:\s*(\S+)$/.exec(head);
    if (!m) return /^[0-9a-f]{40,64}$/i.test(head) ? "HEAD" : undefined;
    return m[1].replace(/^refs\/heads\//, "");
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------------------------------------------- config

/** One config file: `section.subsection.key` (section and key lower case, subsection as written) -> its values in order. */
type ConfigFile = Map<string, (string | null)[]>;
const configCache = new Map<string, { stamp: string; parsed: ConfigFile | null }>();

const stampOf = (file: string): string | undefined => {
  try {
    const s = statSync(file);
    return s.isFile() ? `${s.mtimeMs}:${s.size}` : undefined;
  } catch {
    return undefined;
  }
};

/**
 * A config file git would read the same way, or null when it holds something this reader does not follow (an include, the
 * old `[section.sub]` form). A quoted, escaped or commented value is kept as null: asking for that key goes to git. Missing
 * file: an empty map.
 */
function readConfig(file: string): ConfigFile | null {
  const stamp = stampOf(file);
  if (!stamp) return new Map();
  const hit = configCache.get(file);
  if (hit && hit.stamp === stamp) return hit.parsed;
  let parsed: ConfigFile | null = new Map();
  let section = "";
  try {
    for (const raw of readFileSync(file, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith("#") || line.startsWith(";")) continue;
      if (line.startsWith("[")) {
        const m = /^\[([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\]\s*(?:[#;].*)?$/.exec(line);
        if (!m || (m[2] === undefined && m[1].includes("."))) throw new Error("unusual section");
        const name = m[1].toLowerCase();
        if (name === "include" || name === "includeif") throw new Error("include");
        if (m[2] !== undefined && /\\/.test(m[2])) throw new Error("escaped subsection");
        section = m[2] !== undefined ? `${name}.${m[2]}` : name;
        continue;
      }
      const kv = /^([A-Za-z][A-Za-z0-9-]*)\s*(?:=\s*(.*))?$/.exec(line);
      if (!kv || !section) throw new Error("unusual line");
      const text = kv[2] === undefined ? "true" : kv[2].trim();
      const value = /["\\;#]/.test(text) ? null : text;
      const key = `${section}.${kv[1].toLowerCase()}`;
      parsed.set(key, [...(parsed.get(key) ?? []), value]);
    }
  } catch {
    parsed = null;
  }
  configCache.set(file, { stamp, parsed });
  return parsed;
}

/** `section.Sub.Section.key` -> the map key: section and key lower case, the subsection as written. */
function configKey(key: string): string | undefined {
  const first = key.indexOf(".");
  const last = key.lastIndexOf(".");
  if (first <= 0 || last === key.length - 1) return undefined;
  const section = key.slice(0, first).toLowerCase();
  const name = key.slice(last + 1).toLowerCase();
  return first === last ? `${section}.${name}` : `${section}.${key.slice(first + 1, last)}.${name}`;
}

/** The global and system config files git reads, or undefined when where they are is not certain. */
function outerConfigFiles(env: NodeJS.ProcessEnv): string[] | undefined {
  const files: string[] = [];
  if (!env.GIT_CONFIG_NOSYSTEM) {
    if (env.GIT_CONFIG_SYSTEM) files.push(env.GIT_CONFIG_SYSTEM);
    else {
      const system = systemConfigFiles(env);
      if (!system) return undefined;
      files.push(...system);
    }
  }
  if (env.GIT_CONFIG_GLOBAL) files.push(env.GIT_CONFIG_GLOBAL);
  else {
    const home = env.HOME || (process.platform === "win32" ? env.USERPROFILE : undefined) || homedir();
    files.push(join(env.XDG_CONFIG_HOME || join(home, ".config"), "git", "config"), join(home, ".gitconfig"));
  }
  return files;
}

let systemFiles: { path: string; files: string[] | undefined } | undefined;
/** Git for Windows: `<install>/etc/gitconfig` next to the git on PATH, plus ProgramData; elsewhere `/etc/gitconfig` for a git in /usr/bin or /bin. */
function systemConfigFiles(env: NodeJS.ProcessEnv): string[] | undefined {
  const path = env.PATH ?? env.Path ?? "";
  if (systemFiles?.path === path) return systemFiles.files;
  let files: string[] | undefined;
  const win = process.platform === "win32";
  for (const dir of path.split(delimiter).filter(Boolean)) {
    const exe = join(dir, win ? "git.exe" : "git");
    if (!existsSync(exe)) continue;
    if (win) {
      // <install>\cmd\git.exe, <install>\bin\git.exe or <install>\mingw64\bin\git.exe
      const install = /[\\/]mingw(64|32)[\\/]bin$/i.test(dir) ? resolve(dir, "..", "..") : resolve(dir, "..");
      if (existsSync(join(install, "etc"))) files = [join(install, "etc", "gitconfig"), join(env.PROGRAMDATA || "C:\\ProgramData", "Git", "config")];
    } else {
      let real = exe;
      try {
        real = realpathSync(exe);
      } catch {
        /* the name as found */
      }
      if (/^\/(usr\/)?bin\/git$/.test(real)) files = ["/etc/gitconfig"];
    }
    break; // the first git on PATH is the one that runs
  }
  systemFiles = { path, files };
  return files;
}

/** True when the repository has something this reader does not follow: then every answer comes from git. */
function unusualRepository(f: GitFolders): boolean {
  const local = readConfig(join(f.commonDir, "config"));
  if (!local) return true;
  for (const key of local.keys()) if (key.startsWith("extensions.") && key !== "extensions.objectformat") return true;
  if (local.has("core.worktree") || (local.get("core.bare") ?? []).some((v) => v === null || v.toLowerCase() === "true")) return true;
  return existsSync(join(f.commonDir, "reftable"));
}

/**
 * `git config --get <key>` from the files: the last value wins (system, global, then the repository's own file). undefined
 * when a file cannot be read the way git reads it, or git has configuration on its command line or in the environment.
 */
export function configValue(f: GitFolders, key: string, env: NodeJS.ProcessEnv = process.env): { value?: string } | undefined {
  if (env.GIT_CONFIG_PARAMETERS || env.GIT_CONFIG_COUNT) return undefined;
  const k = configKey(key);
  if (!k) return undefined;
  const local = readConfig(join(f.commonDir, "config"));
  if (!local) return undefined;
  const mine = local.get(k);
  if (mine?.length) return mine[mine.length - 1] === null ? undefined : { value: mine[mine.length - 1] as string };
  const outer = outerConfigFiles(env);
  if (!outer) return undefined;
  let value: string | null | undefined;
  for (const file of outer) {
    const c = readConfig(file);
    if (!c) return undefined;
    const v = c.get(k);
    if (v?.length) value = v[v.length - 1];
  }
  return value === null ? undefined : { value };
}

// ------------------------------------------------------------------------------------------------------------------ refs

const packedCache = new Map<string, { stamp: string; refs: Map<string, string> }>();

function packedRefs(commonDir: string): Map<string, string> {
  const file = join(commonDir, "packed-refs");
  const stamp = stampOf(file);
  if (!stamp) return new Map();
  const hit = packedCache.get(file);
  if (hit && hit.stamp === stamp) return hit.refs;
  const refs = new Map<string, string>();
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = /^([0-9a-f]{40,64}) (\S+)$/.exec(line);
    if (m) refs.set(m[2], m[1]);
  }
  packedCache.set(file, { stamp, refs });
  return refs;
}

/** Per-worktree refs live in the worktree's own git folder; everything else under refs/ is shared. */
const ownFolderOf = (f: GitFolders, ref: string): string => (ref === "HEAD" || /^refs\/(bisect|worktree|rewritten)\//.test(ref) ? f.gitDir : f.commonDir);

/** The object id `ref` (a full name, or HEAD) points at, following symbolic refs; null when it does not exist; undefined when unsure. */
export function resolveRef(f: GitFolders, ref: string, depth = 0): string | null | undefined {
  if (depth > 5) return undefined;
  const file = join(ownFolderOf(f, ref), ...ref.split("/"));
  let text: string | undefined;
  try {
    const st = statSync(file);
    if (st.isFile()) text = readFileSync(file, "utf8").trim();
  } catch {
    /* not a loose ref */
  }
  if (text !== undefined) {
    if (/^[0-9a-f]{40,64}$/.test(text)) return text;
    const m = /^ref:\s*(refs\/\S+)$/.exec(text);
    return m ? resolveRef(f, m[1], depth + 1) : undefined;
  }
  if (ref === "HEAD" || ownFolderOf(f, ref) !== f.commonDir) return undefined;
  return packedRefs(f.commonDir).get(ref) ?? null;
}

/** The target of a symbolic ref file ("refs/heads/main"), null when the ref is no symbolic ref, undefined when unsure. */
function symbolicTarget(f: GitFolders, ref: string): string | null | undefined {
  try {
    const text = readFileSync(join(ownFolderOf(f, ref), ...ref.split("/")), "utf8").trim();
    const m = /^ref:\s*(refs\/\S+)$/.exec(text);
    if (m) return m[1];
    return /^[0-9a-f]{40,64}$/.test(text) ? null : undefined;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
    return null; // packed refs are never symbolic
  }
}

/** A name git reads as a plain ref name: no revision syntax, no object id look-alike. */
const PLAIN_NAME = /^(?!.*\.\.)(?!.*\/\/)(?!.*@\{)(?!.*\.lock(\/|$))[A-Za-z0-9_][A-Za-z0-9._/+-]*(?<![./])$/;
const LOOKS_LIKE_OBJECT = /^[0-9a-f]{4,64}$/i;

/** Git's order for a short name (`git help revisions`); the first ($GIT_DIR/<name>) is checked on its own. */
const RULES = ["refs/%s", "refs/tags/%s", "refs/heads/%s", "refs/remotes/%s", "refs/remotes/%s/HEAD"];

/** A file `$GIT_DIR/<name>` (the first rule) outside refs/: git would read it; unsure. */
const rootFile = (f: GitFolders, name: string): boolean => [f.gitDir, f.commonDir].some((d) => existsSync(join(d, ...name.split("/"))));

/** `git rev-parse --verify <name>`: the full ref it means and its object id; null when no ref has that name; undefined when unsure. */
function dwim(f: GitFolders, name: string): { ref: string; sha: string } | null | undefined {
  if (name === "HEAD") {
    const sha = resolveRef(f, "HEAD");
    return sha ? { ref: "HEAD", sha } : undefined; // an unborn branch: git's own message
  }
  if (!PLAIN_NAME.test(name) || LOOKS_LIKE_OBJECT.test(name) || /^[A-Z_]+$/.test(name)) return undefined;
  if (name.startsWith("refs/")) {
    const sha = resolveRef(f, name);
    if (sha !== null) return sha ? { ref: name, sha } : undefined;
  } else if (rootFile(f, name)) return undefined;
  for (const rule of RULES) {
    const ref = rule.replace("%s", name);
    const sha = resolveRef(f, ref);
    if (sha === undefined) return undefined;
    if (sha) return { ref, sha };
  }
  return null;
}

/** The short name git prints for a full ref (`refs/heads/x` -> `x`), undefined when an earlier rule would make it ambiguous. */
function shortName(f: GitFolders, full: string): string | undefined {
  const order = ["refs/heads/", "refs/tags/", "refs/remotes/"];
  const prefix = order.find((p) => full.startsWith(p));
  if (!prefix) return undefined;
  const short = full.slice(prefix.length);
  if (!PLAIN_NAME.test(short) || LOOKS_LIKE_OBJECT.test(short) || /^[A-Z_]+$/.test(short)) return undefined;
  const at = RULES.indexOf(`${prefix}%s`);
  if (rootFile(f, short)) return undefined;
  for (const rule of RULES.slice(0, at)) if (resolveRef(f, rule.replace("%s", short)) !== null) return undefined;
  return short;
}

/** The reflog messages of `ref`, newest first (`git log -g --format=%gs`); undefined when there is no reflog file. */
function reflogSubjects(f: GitFolders, ref: string): string[] | undefined {
  try {
    const text = readFileSync(join(ownFolderOf(f, ref), "logs", ...ref.split("/")), "utf8");
    const out: string[] = [];
    for (const line of text.split("\n")) {
      if (!line) continue;
      const tab = line.indexOf("\t");
      if (!/^[0-9a-f]{40,64} [0-9a-f]{40,64} /.test(line)) return undefined;
      out.push(tab < 0 ? "" : line.slice(tab + 1).replace(/\r$/, ""));
    }
    return out.reverse();
  } catch {
    return undefined;
  }
}

// --------------------------------------------------------------------------------------------------------------- answers

export interface FileAnswer {
  status: number;
  stdout: string;
  stderr: string;
}

const ok = (stdout: string): FileAnswer => ({ status: 0, stdout, stderr: "" });
/** A path the way git prints it (forward slashes on Windows too). */
const gitPath = (p: string): string => (process.platform === "win32" ? p.replace(/\\/g, "/") : p);

function topLevel(f: GitFolders): string {
  if (process.platform === "win32") return gitPath(f.root);
  try {
    return realpathSync(f.root); // git prints the real path (a temp folder behind a symlink)
  } catch {
    return f.root;
  }
}

/** Where `rev-parse --git-path <p>` points for the paths aihub asks; undefined for others (hooks follow core.hooksPath). */
function gitPathOf(f: GitFolders, p: string, env: NodeJS.ProcessEnv): string | undefined {
  if (p === "index" || p === "FETCH_HEAD" || p === "HEAD") return join(f.gitDir, p);
  if (p === "info/exclude" || p === "packed-refs" || p === "config") return join(f.commonDir, ...p.split("/"));
  // the hooks folder of the clone, only when core.hooksPath is set nowhere git looks (a set one: git answers)
  if (p === "hooks") {
    const v = configValue(f, "core.hooksPath", env);
    return v && v.value === undefined ? join(f.commonDir, "hooks") : undefined;
  }
  return undefined;
}

/**
 * The answer of `git <args>` run in `cwd`, read from the files; undefined when it is not one of the reads below or anything
 * is unusual (then the caller starts git).
 *
 * - `rev-parse` with only `--show-toplevel`, `--git-common-dir`, `--absolute-git-dir`, `--path-format=absolute`, `--git-path <p>`
 *   (`hooks` only while core.hooksPath is set in no config file)
 * - `rev-parse --abbrev-ref HEAD`, `branch --show-current`, `rev-parse HEAD`, `rev-parse --verify [--quiet] <name>`
 * - `symbolic-ref --short <ref>`, `config --get <key>`, `log -g --format=%gs [-n <n>] <ref>`
 */
export function answerFromFiles(cwd: string, args: string[], env: NodeJS.ProcessEnv = process.env): FileAnswer | undefined {
  const [sub, ...rest] = args;
  if (!["rev-parse", "branch", "symbolic-ref", "config", "log"].includes(sub)) return undefined;
  try {
    const f = gitFolders(cwd, env);
    if (!f || unusualRepository(f)) return undefined;
    // a folder inside .git is not a work tree; git answers differently there
    const here = resolve(cwd);
    if (here === f.gitDir || here.startsWith(f.gitDir + (process.platform === "win32" ? "\\" : "/"))) return undefined;
    const joined = rest.join(" ");
    if (sub === "rev-parse") return revParse(f, rest, env);
    if (sub === "branch") {
      if (joined !== "--show-current") return undefined;
      const t = symbolicTarget(f, "HEAD");
      if (t === undefined) return undefined;
      if (t === null) return ok(""); // detached: git prints nothing
      return t.startsWith("refs/heads/") ? ok(`${t.slice("refs/heads/".length)}\n`) : undefined;
    }
    if (sub === "symbolic-ref") {
      if (rest.length !== 2 || rest[0] !== "--short" || !rest[1].startsWith("refs/")) return undefined;
      const t = symbolicTarget(f, rest[1]);
      if (t === undefined) return undefined;
      if (t === null) {
        if (resolveRef(f, rest[1]) === undefined) return undefined;
        return { status: 128, stdout: "", stderr: `fatal: ref ${rest[1]} is not a symbolic ref\n` };
      }
      const short = shortName(f, t);
      return short ? ok(`${short}\n`) : undefined;
    }
    if (sub === "config") {
      if (rest.length !== 2 || rest[0] !== "--get") return undefined;
      const v = configValue(f, rest[1], env);
      if (!v) return undefined;
      return v.value === undefined ? { status: 1, stdout: "", stderr: "" } : ok(`${v.value}\n`);
    }
    // log -g --format=%gs [-n N] <ref>
    const m = /^-g --format=%gs (?:-n (\d+) )?(HEAD|refs\/heads\/\S+)$/.exec(joined);
    if (!m) return undefined;
    if (m[2] !== "HEAD" && !PLAIN_NAME.test(m[2].slice("refs/heads/".length))) return undefined;
    const subjects = reflogSubjects(f, m[2]);
    if (!subjects) return undefined;
    const n = m[1] ? Number(m[1]) : subjects.length;
    const shown = subjects.slice(0, n);
    return ok(shown.length ? `${shown.join("\n")}\n` : "");
  } catch {
    return undefined;
  }
}

function revParse(f: GitFolders, rest: string[], env: NodeJS.ProcessEnv): FileAnswer | undefined {
  const joined = rest.join(" ");
  if (joined === "--abbrev-ref HEAD") {
    const t = symbolicTarget(f, "HEAD");
    if (t === undefined) return undefined;
    if (t === null) return resolveRef(f, "HEAD") ? ok("HEAD\n") : undefined; // detached
    if (!resolveRef(f, t)) return undefined; // an unborn branch: git's own error
    const short = shortName(f, t);
    return short ? ok(`${short}\n`) : undefined;
  }
  if (joined === "HEAD") {
    const sha = resolveRef(f, "HEAD");
    return sha ? ok(`${sha}\n`) : undefined;
  }
  if (rest[0] === "--verify") {
    const quiet = rest.length === 3 && rest[1] === "--quiet";
    if (!(quiet || rest.length === 2)) return undefined;
    const d = dwim(f, rest[rest.length - 1]);
    if (d === undefined) return undefined;
    if (d) return ok(`${d.sha}\n`);
    return quiet ? { status: 1, stdout: "", stderr: "" } : { status: 128, stdout: "", stderr: "fatal: Needed a single revision\n" };
  }
  // only folder questions from here on
  const lines: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--path-format=absolute") continue;
    if (a === "--show-toplevel") lines.push(topLevel(f));
    else if (a === "--git-common-dir") lines.push(gitPath(f.commonDir));
    else if (a === "--absolute-git-dir") lines.push(gitPath(f.gitDir));
    else if (a === "--git-path" && i + 1 < rest.length) {
      const p = gitPathOf(f, rest[++i], env);
      if (!p) return undefined;
      lines.push(gitPath(p));
    } else return undefined;
  }
  return lines.length ? ok(`${lines.join("\n")}\n`) : undefined;
}
