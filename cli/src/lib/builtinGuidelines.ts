import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { packRoot } from "./pack.js";
import type { TeamConfig } from "./team.js";

/**
 * The guidelines that ship with aihub (`guidelines/<topic>.md` in the package): generic rules without file, module or team
 * names, for every repository. On in the team.yaml that `aihub init` writes and in a repository without team.yaml; an
 * existing team.yaml without the key keeps them off (no surprise for a team), and `aihub doctor` says once how to switch
 * them on:
 *
 *   guidelines:
 *     builtin:
 *       enabled: true
 *       topics: [python, logging]      # empty: every topic
 *       names:                         # optional: what this team's repositories call things
 *         jsonHelper: "`decode_json` (src/shared/json.py)"
 *         jsonHelperModule: src/shared/json.py
 *
 * A rule names a thing with `{{name|generic wording}}`: the team's value, else the generic wording. A check marker or an
 * applyTo glob that needs a name the team did not give is left out (the rule stays). The logger module comes from
 * `guidelines.logging` or is found in the repository.
 */
export interface BuiltinSettings {
  enabled: boolean;
  topics: string[];
  names: Record<string, string>;
}

export const BUILTIN_TOPICS = ["python", "structure", "logging", "testing", "azure-pipelines-yaml", "yaml-configs", "config-schemas", "integration-tests", "pull-requests"];
/** other names the team may use for a topic */
const ALIASES: Record<string, string> = { "robot-integration-tests": "integration-tests", robot: "integration-tests", pipelines: "azure-pipelines-yaml" };

/** The names a team can set; each explains itself in team.schema.yaml. */
export const BUILTIN_NAMES = [
  "sharedCodeFolders",
  "scriptFiles",
  "sharedCodeFiles",
  "jsonHelper",
  "jsonHelperModule",
  "userErrorClass",
  "valueErrorAllowedIn",
  "httpClient",
  "pipelineCommandHelper",
  "pipelineCommandHelperModule",
  "configYamlFiles",
  "configModelFiles",
  "integrationTestFiles",
];

const text = (v: unknown): string => (Array.isArray(v) ? v.map(String).map((s) => s.trim()).filter(Boolean).join(",") : typeof v === "string" ? v.trim() : "");

/** `teamFileExists`: a team.yaml without `guidelines.builtin` keeps the set off; no team.yaml at all switches it on. */
export function builtinSettings(team: TeamConfig, o: { teamFileExists?: boolean } = {}): BuiltinSettings {
  const g = (team as Record<string, unknown>).guidelines;
  const b = g && typeof g === "object" && !Array.isArray(g) ? ((g as Record<string, unknown>).builtin as Record<string, unknown> | undefined) : undefined;
  const names: Record<string, string> = {};
  const raw = (b?.names ?? {}) as Record<string, unknown>;
  for (const [k, v] of Object.entries(raw)) if (text(v)) names[k] = text(v);
  const topics = (Array.isArray(b?.topics) ? (b!.topics as unknown[]) : []).map((t) => String(t).trim().toLowerCase()).filter(Boolean).map((t) => ALIASES[t] ?? t);
  const enabled = typeof b?.enabled === "boolean" ? b.enabled : o.teamFileExists === false;
  return { enabled, topics, names };
}

export const builtinDir = (): string => join(packRoot(), "guidelines");

/** The topics switched on: the team's list (unknown names left out), or every topic when the list is empty. */
export function builtinTopics(s: BuiltinSettings): string[] {
  if (!s.enabled) return [];
  const all = existsSync(builtinDir()) ? readdirSync(builtinDir()).filter((n) => n.endsWith(".md")).map((n) => n.slice(0, -3)) : BUILTIN_TOPICS;
  return s.topics.length ? s.topics.filter((t) => all.includes(t)) : all.filter((t) => BUILTIN_TOPICS.includes(t)).concat(all.filter((t) => !BUILTIN_TOPICS.includes(t)));
}

const PLACE = /\{\{([A-Za-z]+)(\?)?(?:\|([^}]*))?\}\}/g;

/**
 * A topic file with the team's names filled in: `{{name|fallback}}` in a rule; in a check marker or in applyTo a missing
 * `{{name}}` removes that marker or that glob, `{{name?}}` is simply left out of its list.
 */
export function renderBuiltin(source: string, values: Record<string, string>): string {
  const fillList = (list: string): string | undefined => {
    const out: string[] = [];
    for (const item of list.split(",").map((x) => x.trim()).filter(Boolean)) {
      const m = /^\{\{([A-Za-z]+)(\?)?\}\}$/.exec(item);
      if (!m) out.push(item);
      else if (values[m[1]]) out.push(...values[m[1]].split(",").map((x) => x.trim()).filter(Boolean));
      else if (!m[2]) return undefined;
    }
    return out.join(",");
  };
  return source
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => {
      const front = /^applyTo:\s*"(.*)"\s*$/.exec(line);
      if (front) {
        const globs = front[1]
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean)
          .flatMap((x) => (/^\{\{/.test(x) ? (fillList(x) ?? "").split(",").filter(Boolean) : [x]));
        return `applyTo: "${globs.join(",")}"`;
      }
      // a check marker: its globs are lists; a required name that is missing drops the marker
      line = line.replace(/<!--\s*check:\s*(forbid|require|name)\s+("(?:\\.|[^"\\])*")\s+in\s+(\S+)(?:\s+except\s+(\S+))?\s*-->/i, (_all, mode: string, pattern: string, inGlobs: string, except?: string) => {
        const i = fillList(inGlobs);
        const e = except ? fillList(except) : "";
        if (i === undefined || !i || e === undefined) return "";
        return `<!-- check: ${mode} ${pattern} in ${i}${e ? ` except ${e}` : ""} -->`;
      });
      return line.replace(PLACE, (_all, key: string, _opt: string | undefined, fallback?: string) => values[key] || fallback || "").replace(/\s+$/, "");
    })
    .join("\n");
}

/**
 * The script layout a repository already has, for the names the team did not set: task scripts in a folder with a `functions/`
 * folder beside them (`scripts/*.py` and `scripts/functions/`). Two existence checks, no walk. Example: a repository with
 * `scripts/functions/` gives the shared folder `scripts/functions/`, its files `scripts/functions/**` (Python) and the scripts `scripts/*.py`.
 */
export function detectedLayout(root: string | undefined): Record<string, string> {
  if (!root) return {};
  for (const dir of ["scripts", "src/scripts"]) {
    if (!existsSync(join(root, dir, "functions"))) continue;
    return { sharedCodeFolders: `\`${dir}/functions/\``, sharedCodeFiles: `${dir}/functions/**/*.py`, scriptFiles: `${dir}/*.py` };
  }
  return {};
}

/** The rendered topic files that are switched on, with the names of the team, else the layout found in the repository (and the logger module found by aihub). */
export function builtinGuidelines(team: TeamConfig, loggerModule?: string, o: { teamFileExists?: boolean; root?: string } = {}): { topic: string; text: string }[] {
  const s = builtinSettings(team, o);
  // a name the team set wins; one it did not set comes from the repository's own layout
  const values: Record<string, string> = { ...detectedLayout(o.root), ...s.names, ...(loggerModule && !s.names.loggerModule ? { loggerModule } : {}) };
  return builtinTopics(s).flatMap((topic) => {
    const f = join(builtinDir(), `${topic}.md`);
    return existsSync(f) ? [{ topic, text: renderBuiltin(readFileSync(f, "utf8"), values) }] : [];
  });
}

/**
 * The extra Ruff settings of the builtin set, as a temporary config that extends the repository's own: what the rules say
 * a linter can check (no `logging.basicConfig` outside the logger module, HTTP only through the team's client, a timeout on
 * every request, no f-strings in log calls). `print` stays with the logging rule (a print file keeps its style).
 */
export function builtinRuffConfig(repoRoot: string, team: TeamConfig, loggerModule?: string): string {
  const s = builtinSettings(team);
  const own = ["pyproject.toml", "ruff.toml", ".ruff.toml"].map((f) => join(repoRoot, f)).find((f) => existsSync(f) && (!f.endsWith("pyproject.toml") || /\[tool\.ruff/.test(readFileSync(f, "utf8"))));
  const q = (v: string) => JSON.stringify(v.replace(/\\/g, "/"));
  const banned: [string, string][] = [["logging.basicConfig", `Configure logging only in the entrypoint, through the team logger${loggerModule ? ` (${loggerModule})` : ""}.`]];
  if (s.names.httpClient) for (const api of ["requests.get", "requests.post", "requests.request", "urllib.request.urlopen"]) banned.push([api, `Use ${s.names.httpClient.replace(/`/g, "")} (timeout, paging).`]);
  const lines = [
    "# aihub builtin guidelines: temporary Ruff config, nothing is written into the repository",
    ...(own ? [`extend = ${q(own)}`] : []),
    "",
    "[lint]",
    'extend-select = ["TID251", "S113", "G004"]',
    "",
    "[lint.flake8-tidy-imports.banned-api]",
    ...banned.map(([api, msg]) => `${q(api)}.msg = ${q(msg)}`),
  ];
  if (loggerModule) lines.push("", "[lint.per-file-ignores]", `${q(`**/${loggerModule}`)} = ["TID251"]`);
  return `${lines.join("\n")}\n`;
}
