import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { inflateRawSync } from "node:zlib";
import { configHome } from "./configHome.js";
import { AihubError } from "./errors.js";
import { remoteUrl } from "./git.js";

/**
 * Personal guidelines: the user's own guidance, kept outside every repository (in a folder on the laptop) and named in the
 * user's aihub settings, never in team.yaml:
 *
 *   <config home>/settings.json  { "personalGuidelines": { "dir": "C:/Users/me/my-guidelines", "linters": [ ... ] } }
 *
 * The folder has the layout of a repository: `guidelines/*.md` and `instructions/*.instructions.md` (also under `.github/`),
 * for every repository; a subfolder named after a repository (`<dir>/<repo>/...`) holds the set for that repository only.
 * `applyTo` globs are relative to the repository root. `aihub guidelines show/check/lint` merge them with the repository's
 * own guidelines; on the same guideline file name the repository wins.
 */
export interface PersonalSettings {
  dir: string;
  /** linters with an own command: `{dir}` becomes the personal folder, `{files}` the changed files */
  linters: { name: string; command: string; files: string[] }[];
}

export const SETTINGS_FILE = "settings.json";

const readJson = (f: string): Record<string, unknown> => {
  try {
    return JSON.parse(readFileSync(f, "utf8").replace(/^\uFEFF/, "")) as Record<string, unknown>;
  } catch {
    return {};
  }
};

/** The personal guidelines of the settings, or undefined when none are set (or the folder is gone). */
export function personalSettings(env: NodeJS.ProcessEnv): PersonalSettings | undefined {
  const s = readJson(join(configHome(env), SETTINGS_FILE)).personalGuidelines as { dir?: unknown; linters?: unknown } | undefined;
  const dir = typeof s?.dir === "string" ? s.dir.trim() : "";
  if (!dir) return undefined;
  const linters = (Array.isArray(s?.linters) ? s!.linters : [])
    .map((l) => (l ?? {}) as Record<string, unknown>)
    .filter((l) => l.name && l.command)
    .map((l) => ({ name: String(l.name), command: String(l.command).replace(/\{dir\}/g, dir.replace(/\\/g, "/")), files: Array.isArray(l.files) ? l.files.map(String) : ["**/*"] }));
  return { dir: resolve(dir), linters };
}

/** Writes `personalGuidelines.dir` into the settings, keeping every other setting. */
export function savePersonalDir(env: NodeJS.ProcessEnv, dir: string): string {
  const file = join(configHome(env), SETTINGS_FILE);
  const s = existsSync(file) ? readJson(file) : {};
  const cur = (s.personalGuidelines ?? {}) as Record<string, unknown>;
  s.personalGuidelines = { ...cur, dir: resolve(dir).replace(/\\/g, "/") };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(s, null, 2)}\n`, "utf8");
  return file;
}

/** The repository's name: the last part of the origin URL, else the folder name. */
export function repoNameOf(root: string): string {
  const url = (() => {
    try {
      return remoteUrl(root);
    } catch {
      return "";
    }
  })();
  const fromUrl = url.replace(/\.git$/, "").split(/[/:]/).filter(Boolean).pop();
  return decodeURIComponent(fromUrl || basename(root));
}

/** The personal folders that apply to a repository: its own subfolder first (it wins), then the general one. */
export function personalBases(p: PersonalSettings, repoName: string): { abs: string; label: string }[] {
  const out: { abs: string; label: string }[] = [];
  if (!existsSync(p.dir)) return out;
  const sub = readdirSync(p.dir, { withFileTypes: true }).find((d) => d.isDirectory() && d.name.toLowerCase() === repoName.toLowerCase());
  if (sub) out.push({ abs: join(p.dir, sub.name), label: `personal:${sub.name}` });
  out.push({ abs: p.dir, label: "personal" });
  return out;
}

/** The instruction files of a personal base (`instructions/` or `.github/instructions/`), as paths relative to the base. */
export function personalInstructions(base: string): string[] {
  const out: string[] = [];
  for (const d of ["instructions", ".github/instructions"]) {
    const abs = join(base, d);
    if (existsSync(abs) && statSync(abs).isDirectory()) for (const n of readdirSync(abs).filter((n) => n.endsWith(".instructions.md")).sort()) out.push(`${d}/${n}`);
  }
  return out;
}

/** Every guideline file of a personal base (`guidelines/` or `.github/guidelines/`), relative to the base. */
export function personalGuidelineFiles(base: string): string[] {
  const out: string[] = [];
  for (const d of ["guidelines", ".github/guidelines"]) {
    const abs = join(base, d);
    if (existsSync(abs) && statSync(abs).isDirectory()) for (const n of readdirSync(abs).filter((n) => n.endsWith(".md")).sort()) out.push(`${d}/${n}`);
  }
  return out;
}

// ---- import: the revised package (a folder or a zip) into the personal folder, per repository ----

/** The files of a zip (stored or deflated entries), name -> content. */
export function readZip(buf: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new AihubError("not a zip file (no end of central directory)");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new AihubError("the zip's central directory is damaged");
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith("/")) continue;
    const dataAt = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(dataAt, dataAt + size);
    if (method === 0) out.set(name, Buffer.from(raw));
    else if (method === 8) out.set(name, inflateRawSync(raw));
    else throw new AihubError(`zip entry ${name} uses compression method ${method}; unpack the zip and import the folder`);
  }
  return out;
}

/** The files of a folder, relative paths with forward slashes. */
function walk(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(abs, base));
    else out.push(relative(base, abs).split(sep).join("/"));
  }
  return out;
}

export interface ImportResult {
  dir: string;
  written: string[];
  skipped: { path: string; reason: string }[];
  repos: string[];
}

/**
 * Takes the guideline and instruction files from a package (a folder or a zip) into the personal folder, per repository:
 * `.../bestanden/<repo>/.github/{guidelines,instructions}/...` (or `files/<repo>/...`, or `<repo>/.github/...`) becomes
 * `<dir>/<repo>/.github/...`; a package without repository folders goes to `<dir>/.github/...` (every repository). An existing
 * file is overwritten only with `force` (the user's own edits stay otherwise).
 */
export function importGuidelines(source: string, dir: string, o: { force?: boolean } = {}): ImportResult {
  const files = new Map<string, () => Buffer>();
  if (!existsSync(source)) throw new AihubError(`'${source}' not found: give the folder or the .zip of the guidelines package`);
  if (statSync(source).isDirectory()) for (const f of walk(source)) files.set(f, () => readFileSync(join(source, f)));
  else for (const [n, b] of readZip(readFileSync(source))) files.set(n.replace(/\\/g, "/"), () => b);
  const res: ImportResult = { dir: resolve(dir), written: [], skipped: [], repos: [] };
  for (const [name, content] of files) {
    // the part from .github/ on, and the repository folder in front of it
    const m = /(?:^|\/)(?:(?:bestanden|files)\/)?([^/]+)\/(\.github\/(?:guidelines|instructions)\/[^/]+\.md)$/.exec(name) ?? /(?:^|\/)()(\.github\/(?:guidelines|instructions)\/[^/]+\.md)$/.exec(name);
    if (!m) continue;
    const repo = m[1] && !/^(bestanden|files|guidelines-herzien)$/i.test(m[1]) ? m[1] : "";
    const target = join(res.dir, repo, m[2]);
    const rel = relative(res.dir, target).split(sep).join("/");
    if (existsSync(target) && !o.force) {
      res.skipped.push({ path: rel, reason: "exists (--force overwrites)" });
      continue;
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content());
    res.written.push(rel);
    if (repo && !res.repos.includes(repo)) res.repos.push(repo);
  }
  // a Ruff config of the package (hulpmiddelen/tools) next to the guidelines, so a personal linter can use it
  for (const [name, content] of files) {
    if (!/(^|\/)ruff[^/]*\.toml$/i.test(name)) continue;
    const target = join(res.dir, basename(name));
    if (existsSync(target) && !o.force) continue;
    mkdirSync(res.dir, { recursive: true });
    writeFileSync(target, content());
    res.written.push(basename(name));
  }
  if (!res.written.length && !res.skipped.length) throw new AihubError(`no .github/guidelines or .github/instructions files found in '${source}'`);
  return res;
}
