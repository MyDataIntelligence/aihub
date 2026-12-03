import { refTemplateSource } from "./prTemplate.js";
import { spawnSync } from "./proc.js";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { configHome } from "./configHome.js";
import { parse } from "yaml";
import { parseRemote, type AdoRemote } from "./ado.js";
import { cachedDetections, fabricTokenAtHand } from "./team-detect.js";
import { effective, questions } from "./team-guide.js";
import { defaultExec, type Exec, ADO_RESOURCE } from "./auth.js";
import { CLIENTS, clientDirs, opencodeAgentSource, opencodeVersion } from "./clients.js";
import type { Ctx } from "./context.js";
import { originDefaultBranch, remoteUrl, repoRoot } from "./git.js";
import { aihubLimits, COMPACT_AT_TOKENS, COMPACTION_SETTING, compactionMode, compactionState, DEFAULT_AGENT, DEFAULT_AGENT_SETTING, defaultAgentState, permissionState } from "./opencodePermission.js";
import { clientHasAgents, compareVersions, COPILOT_CHEAP_MODEL, installedVersion, subagentModels } from "./install.js";
import { RETIRED_SKILLS, retiredPresent } from "./retiredSkills.js";
import { cliVersion, packRoot } from "./pack.js";
import { requiredPaths, validateTeam } from "./schema.js";
import { defaultTargetFor, loadTeam, readUtf8, TEAM_FILE } from "./team.js";
import { allowedPrefixes, disallowedPatterns, prefixFor } from "./branchPrefix.js";
import { resolveTemplate } from "./templates.js";
import { routeLine, sqlRouteSetting } from "./fabric-sql-route.js";
import { legacyFootprint, LEGACY_FIX } from "./legacy.js";
import { aihubDir } from "./aihubDir.js";
import { placeOf } from "./repoHere.js";
import { guidelineFilePaths, lintGuidelines } from "./guidelines.js";

export interface Check {
  name: string;
  status: "OK" | "FIX";
  detail: string;
  fix?: string;
}

/** Above this a single git start is slow (antivirus); doctor then points to aihub speed check. */
export const SLOW_GIT_START_MS = 300;

const ok = (name: string, detail: string): Check => ({ name, status: "OK", detail });
const fix = (name: string, detail: string, how: string): Check => ({ name, status: "FIX", detail, fix: how });

/** Never prompts: a credential helper that wants a terminal fails instead of hanging. */
const quietExec: Exec = (cmd, args, input) => {
  if (cmd !== "git") return defaultExec(cmd, args, input);
  const r = spawnSync(cmd, args, {
    encoding: "utf8",
    input,
    timeout: 10000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" },
  });
  if (r.error || r.status !== 0) throw new Error(r.error?.message ?? (r.stderr || "").trim());
  return r.stdout;
};

function checkAuth(ctx: Ctx): Check {
  const how = "run 'az login', set AIHUB_ADO_PAT, or sign in once with git (git credential manager)";
  const pat = ctx.env.AIHUB_ADO_PAT ? "AIHUB_ADO_PAT" : ctx.env.AZURE_DEVOPS_EXT_PAT ? "AZURE_DEVOPS_EXT_PAT" : "";
  if (pat) return ok("auth", `PAT from environment (${pat})`);
  const exec = ctx.exec ?? quietExec;
  try {
    const j = JSON.parse(exec("az", ["account", "get-access-token", "--resource", ADO_RESOURCE, "--output", "json"])) as { accessToken?: string };
    if (j.accessToken) return ok("auth", "Azure CLI token (az login)");
  } catch {
    /* next method */
  }
  try {
    if (/^password=.+$/m.test(exec("git", ["credential", "fill"], "protocol=https\nhost=dev.azure.com\n\n"))) {
      return ok("auth", "git credential");
    }
  } catch {
    /* none */
  }
  return fix("auth", "no way to sign in to Azure DevOps works", how);
}

export function runChecks(ctx: Ctx): Check[] {
  const checks: Check[] = [];
  const major = Number(process.versions.node.split(".")[0]);
  checks.push(
    major >= 18
      ? ok("node", `v${process.versions.node}`)
      : fix("node", `v${process.versions.node} is too old (needs 18 or newer)`, "install Node 18 or newer from nodejs.org"),
  );
  const t0 = performance.now();
  const g = spawnSync("git", ["--version"], { encoding: "utf8" });
  const gitMs = Math.round(performance.now() - t0);
  checks.push(g.status === 0 ? ok("git", g.stdout.trim()) : fix("git", "git is not available", "install git and make sure it is on the PATH"));
  // an antivirus that scans every process start makes every git call slow: aihub speed check measures it and says what helps
  if (g.status === 0 && gitMs > SLOW_GIT_START_MS) checks.push(fix("speed", `git needs ${gitMs} ms to start (normal < 80 ms)`, "aihub speed check"));

  let root: string | undefined;
  try {
    root = repoRoot(ctx.cwd);
  } catch {
    // not a problem by itself: aihub finds or clones the repository and uses or makes its worktree (repos clone, story start <link>)
    const p = placeOf(ctx.cwd);
    checks.push(ok("repository", p.kind === "bare" ? `${p.clone} is a clone without a work tree: aihub runs in one of its worktrees (or makes one)` : "not in a repository: fine, aihub finds or clones the repository itself (aihub repos clone <name>, aihub story start <story link>)"));
  }
  let repoName = "";
  let remote: AdoRemote | undefined;
  if (root) {
    try {
      const r = parseRemote(remoteUrl(root));
      remote = r;
      repoName = r.repo;
      checks.push(ok("remote", `${r.org}/${r.project}/${r.repo}`));
    } catch (e) {
      checks.push(fix("remote", (e as Error).message, "set origin to the Azure DevOps clone URL: git remote set-url origin <url>"));
    }
  }
  checks.push(checkAuth(ctx));

  if (root) {
    const teamPath = join(root, TEAM_FILE);
    if (!existsSync(teamPath)) {
      // no work for the agent: aihub runs on its defaults (or the team repository's file); the team is set up only on request
      checks.push(
        Object.keys(loadTeam(root)).length
          ? ok("team.yaml", `the team's ${TEAM_FILE} from the team repository`)
          : ok("team.yaml", `none in this repository: aihub uses its defaults; only when the user asks to set up the team, in a repository of the team: aihub team setup`),
      );
    } else {
      try {
        const data = parse(readUtf8(teamPath));
        const schemaFile = join(packRoot(), "skills", "_shared", "references", "team.schema.yaml");
        const problems = validateTeam(data, requiredPaths(readFileSync(schemaFile, "utf8")));
        checks.push(
          problems.length
            ? fix("team.yaml", problems.join("; "), `edit ${TEAM_FILE} (see docs/team-yaml.md) and open a pull request`)
            : ok("team.yaml", `${TEAM_FILE} is valid`),
        );
      } catch (e) {
        checks.push(fix("team.yaml", `cannot be read: ${(e as Error).message.split("\n")[0]}`, `repair ${TEAM_FILE} (valid YAML) or recreate it with 'aihub init'`));
      }
    }
    const team = loadTeam(root);
    if (existsSync(teamPath)) {
      // keys team.yaml leaves open that aihub could only guess: from the detection cache, no network
      const found = remote ? cachedDetections(ctx.env, remote, (ctx.now ?? Date.now)()) : [];
      const open = questions(effective(team, found), 99).filter((q) => q.key !== "language");
      for (const q of open) checks.push(fix(`team:${q.key}`, `not in team.yaml and not sure (found: ${q.choices.join(", ")})`, `ask the user, then: ${q.command}`));
      // the language is never assumed: without it stories, PR sections and prompts are English, also for a Dutch team
      const lang = String(team.language ?? "").toLowerCase();
      if (lang !== "nl" && lang !== "en")
        checks.push(fix("team:language", "no language in team.yaml: English is used for stories, PR text, prompts and empty sections", "add language: nl for Dutch (or en): aihub team set language nl"));
      // the branches aihub makes take only the team's prefixes (branches.allowedPrefixes, default feature/ hotfix/ release/)
      const bad = disallowedPatterns(team);
      if (bad.length)
        checks.push(
          fix(
            "team:branches",
            `${bad.map((b) => `${b.key} "${b.pattern}"`).join(", ")} makes branches outside branches.allowedPrefixes (${allowedPrefixes(team).join(", ")}); aihub uses ${prefixFor(team)} instead`,
            `change the pattern (aihub team set ${bad[0].key} "${prefixFor(team)}{storyId}-{slug}") or add its prefix to branches.allowedPrefixes`,
          ),
        );
    }
    // which route `aihub fabric sql` takes on this PC (lakehouse data through the SQL endpoint or Livy): only for a team with Fabric
    if ((team as { fabric?: unknown }).fabric || ctx.env.AIHUB_FABRIC_SQL_ROUTE) checks.push(ok("fabric-sql-route", routeLine(sqlRouteSetting(team, ctx.env), ctx.env, (ctx.now ?? Date.now)())));
    const guidelines = guidelineFilePaths(team); // a list, or { files: [path | { path, applyTo }], linters }
    if (guidelines.length) {
      const missing = guidelines.filter((g) => !existsSync(join(root, g)));
      checks.push(
        missing.length
          ? fix("guidelines", `listed in team.yaml but not found: ${missing.join(", ")}`, "add the files or remove them from guidelines: in team.yaml")
          : ok("guidelines", `${guidelines.length} guideline file(s) found`),
      );
    }
    // the repository's own guidance files: links that go nowhere, applyTo that fits no file, rules an agent cannot read
    const lint = lintGuidelines(root, team);
    if (lint.length) checks.push(fix("guidelines-lint", `${lint.length} problem(s) in the guidance files, e.g. ${lint[0].file}${lint[0].line ? `:${lint[0].line}` : ""}: ${lint[0].message}`, "see all: aihub guidelines lint"));
    // the guidelines that ship with aihub: a team.yaml from before they existed keeps them off; say once how to switch them on
    const g = (team as Record<string, unknown>).guidelines;
    const hasBuiltinKey = !!g && typeof g === "object" && !Array.isArray(g) && "builtin" in (g as Record<string, unknown>);
    if (existsSync(join(root, TEAM_FILE)) && !hasBuiltinKey)
      checks.push(ok("guidelines-builtin", "tip: aihub ships a generic guidelines set (python, logging, testing, pipelines, ...), off for this team.yaml; switch it on with guidelines: { builtin: { enabled: true } } (aihub team set guidelines.builtin.enabled true), see docs/team-yaml.md"));
    const target = defaultTargetFor(team, repoName) || originDefaultBranch(root) || "main";
    const tpl = resolveTemplate(target, refTemplateSource(root!));
    checks.push(
      tpl
        ? ok("pr-template", `${tpl.path} (${tpl.from === "ref" ? `on origin/${target}` : "in the working tree only"})`)
        : fix("pr-template", "no pull request template found", "run 'aihub init' or add .azuredevops/pull_request_template.md"),
    );
  }

  const fabricToken = fabricTokenAtHand(ctx.env, (ctx.now ?? Date.now)(), ctx.tokenCache && `${ctx.tokenCache}.fabric`);
  checks.push(ok("fabric", fabricToken ? "token at hand (Fabric commands and workspace detection work)" : "no token at hand; Fabric commands sign in with 'az login' or AIHUB_FABRIC_TOKEN when used"));

  const current = cliVersion();
  for (const c of CLIENTS) {
    const found = [
      { label: "global", dir: clientDirs(c, ctx.env, { global: true }).skills },
      ...(root ? [{ label: "project", dir: clientDirs(c, ctx.env, { global: false, root }).skills }] : []),
    ]
      .map((p) => ({ ...p, version: installedVersion(p.dir) }))
      .filter((p) => p.version !== undefined);
    // Claude Code is opt-in: nothing to report until it has been installed
    if (c === "claude" && !found.length && !clientHasAgents(ctx.env, c)) continue;
    const stale = found.filter((p) => compareVersions(p.version!, current) < 0);
    const where = found.map((p) => `${p.label} ${p.dir} (aihub ${p.version})`).join(", ");
    checks.push(
      !found.length
        ? fix(`skills:${c}`, "aihub skills not installed", `aihub skills install --client ${c}`)
        : stale.length
          ? fix(`skills:${c}`, `stale copy, older than the CLI ${current}: ${where}`, "run 'aihub skills update'")
          : ok(`skills:${c}`, where),
    );
    // skills that left the pack: `aihub skills install` removes them where aihub put them
    const old = [
      { label: "global", dir: clientDirs(c, ctx.env, { global: true }).skills },
      ...(root ? [{ label: "project", dir: clientDirs(c, ctx.env, { global: false, root }).skills }] : []),
    ].flatMap((p) => retiredPresent(p.dir).map((n) => `${n} (${p.label}, now ${RETIRED_SKILLS[n]})`));
    if (old.length) checks.push(fix(`old-skills:${c}`, `old aihub skills still installed: ${old.join(", ")}`, `run 'aihub skills install --client ${c}' (a skill you changed yourself stays: remove it by hand when you no longer need it)`));
    const agents = clientDirs(c, ctx.env, { global: true }).agents;
    if (agents) {
      // the agents are optional: not installed is fine, a stale copy or the wrong opencode format is not
      const where = [agents.dir, agents.other].find((d) => d && agentsVersion(d) !== undefined);
      const v = where ? agentsVersion(where) : undefined;
      const want = c === "opencode" ? ` (opencode ${opencodeVersion(ctx.env) ?? "not found, 1.x format"}: ${agents.source === "opencode2" ? "2.x format, agents/ with permissions" : "1.x format, agent/ with a permission map"})` : "";
      checks.push(
        !where
          ? ok(`agents:${c}`, `optional aihub agents not installed (aihub skills install --client ${c} adds them)${want}`)
          : where !== agents.dir
            ? fix(`agents:${c}`, `agents are in ${where}, the format of the other opencode version${want}`, "run 'aihub skills update'")
            : v && compareVersions(v, current) < 0
              ? fix(`agents:${c}`, `stale agents, older than the CLI ${current}: ${where} (aihub ${v})`, "run 'aihub skills update'")
              : ok(`agents:${c}`, `${where} (aihub ${v ?? current})${want}`),
      );
    }
    if (c === "opencode" && agents) {
      // the models of the aihub agents: a flex tier is refused; a cheap model equal to the chat's makes every subagent expensive
      const m = subagentModels(ctx.env);
      const settings = join(configHome(ctx.env), "settings.json");
      const setCheap = `set "subagentModels": { "cheap": "<provider>/<cheap model>" } in ${settings} (with GitHub Copilot: ${COPILOT_CHEAP_MODEL}), then run 'aihub skills install'`;
      // the main agent runs on its own model, else on the chat's: a cheap model equal to that one saves nothing
      const sameAsChat = !!m.cheap && m.cheap === (m.orchestrator ?? m.chat);
      checks.push(
        m.refused?.length
          ? fix("models:opencode", `flex-tier model refused (never used): ${m.refused.join(", ")}`, "set a model without flex: AIHUB_MODEL_CHEAP / AIHUB_MODEL_STRONG / AIHUB_MODEL_ORCHESTRATOR or subagentModels in settings.json")
          : !m.cheap
            ? fix("models:opencode", "no cheap model for the subagents: every subagent runs on the chat's model", setCheap)
            : sameAsChat
              ? fix("models:opencode", `the cheap model of the subagents (${m.cheap}) is the chat's model: every subagent runs on it`, setCheap)
              : ok("models:opencode", `main agent ${m.orchestrator ?? `the chat's model${m.chat ? ` (${m.chat})` : ""}`}${m.orchestratorIsCopilotDefault ? " (default for GitHub Copilot; subagentModels.orchestrator in settings.json wins)" : ""}, subagents ${m.cheap}${m.cheapIsCopilotDefault ? " (default for GitHub Copilot; subagentModels.cheap in settings.json wins)" : ""}, second try ${m.strong ?? m.orchestrator ?? "the chat's model"}`),
      );
      // the agent a new chat starts with (opencode's global config); the user's own choice stays
      const d = defaultAgentState(ctx.env);
      const off = `off: aihub skills install --default-agent off`;
      checks.push(
        !d.wanted
          ? ok("default-agent:opencode", `a new chat starts with ${d.agent && d.state !== "aihub" ? `your agent "${d.agent}"` : "opencode's own agent"}: aihub as the default agent is switched off ("${DEFAULT_AGENT_SETTING}": false in ${settings}; on: aihub skills install --default-agent on)`)
          : d.state === "aihub"
            ? ok("default-agent:opencode", `a new chat starts with the ${DEFAULT_AGENT} agent (default_agent in ${d.file}; ${off})`)
            : d.state === "own"
              ? ok("default-agent:opencode", `a new chat starts with your own default agent "${d.agent}" (${d.file}); it stays. For aihub: set "default_agent": "${DEFAULT_AGENT}" there`)
              : fix("default-agent:opencode", d.state === "unreadable" ? `${d.file} has comments, aihub cannot edit it: a new chat starts with opencode's own agent` : "a new chat starts with opencode's own agent, not with aihub", d.state === "unreadable" ? `add "default_agent": "${DEFAULT_AGENT}" to ${d.file} (${off})` : `run 'aihub skills install' (${off})`),
      );
    }
    if (c === "opencode" && found.some((p) => p.label === "global")) {
      const s = permissionState(ctx.env);
      checks.push(
        s.state === "allowed"
          ? ok("permission:opencode", `skills folder may be read without a prompt (${s.file})`)
          : fix("permission:opencode", s.state === "unreadable" ? `${s.file} has comments, aihub cannot edit it` : "opencode will ask before a skill reads its templates (and 'opencode run' rejects that)", s.state === "unreadable" ? `add "permission": {"external_directory": {"${s.pattern}": "allow"}}` : "aihub skills install --client opencode"),
      );
      const mode = compactionMode(ctx.env);
      if (opencodeAgentSource(ctx.env) === "opencode2" && mode !== "150k") {
        // late (default): opencode's own moment near the model's window; manual: only /compact. aihub's old 150K limit is gone
        const l = aihubLimits(ctx.env);
        const how = mode === "manual" ? "only when you ask (/compact)" : "near the model's window (about 1M tokens); /compact any time";
        checks.push(
          l.unreadable
            ? fix("compaction:opencode", `${l.file} has comments, aihub cannot check it`, mode === "manual" ? 'set "compaction": {"auto": false}' : "remove an input limit aihub set on your models")
            : l.models.length
            ? fix("compaction:opencode", `${l.models.join(", ")} still ${l.models.length === 1 ? "summarises" : "summarise"} at about 150K tokens (aihub's old limit)`, "aihub skills install --client opencode")
            : mode === "manual" && !l.autoOff
            ? fix("compaction:opencode", "opencode still summarises by itself", "aihub skills install --client opencode")
            : ok("compaction:opencode", `opencode summarises ${how} (settings.json ${COMPACTION_SETTING}: late, manual or 150k)`),
        );
      } else if (opencodeAgentSource(ctx.env) === "opencode2") {
        // 150k: opencode 2.0 summarises near the model's window (about 1M): aihub sets about 150K per model
        const m = subagentModels(ctx.env);
        const c = compactionState(ctx.env, [m.orchestrator, m.cheap, m.strong]);
        const by = (st: string) => c.rows.filter((r) => r.state === st).map((r) => r.model);
        const done = [...by("set"), ...by("own").map((x) => `${x} (own limit)`)];
        const other = by("small").map((x) => `${x} (window too small, left alone)`);
        checks.push(
          by("unknown").length
            ? // a model opencode does not know has no limit: never OK, the chat would grow to the model's window
              fix(
                "compaction:opencode",
                `no 150K limit for ${by("unknown").join(", ")}: ${c.catalogFound ? "not in opencode's model list" : "opencode's model list could not be read (no models.json, no answer from 'opencode api GET /api/model')"}, so the window is unknown and opencode summarises only near the model's window`,
                `start opencode once (opencode service start) and run: aihub skills install --client opencode. Still unknown: check the model name (opencode models), or set "limit": {"input": ${COMPACT_AT_TOKENS + 20_000}} for it under provider.<provider>.models.<model> in ${c.file}`,
              )
            : by("missing").length
            ? fix("compaction:opencode", `opencode summarises ${by("missing").join(", ")} only near the model's window, not at about 150K tokens`, "aihub skills install --client opencode")
            : ok("compaction:opencode", done.length || other.length ? `summarised at about 150K tokens: ${[...done, ...other].join(", ") || "none"}` : "no model known yet (set subagentModels or a chat model, then aihub skills install)"),
        );
      }
    }
  }
  try {
    const old = legacyFootprint(ctx.env, ctx.cwd);
    checks.push(
      old.found.length
        ? fix("legacy-hub", `the old AI Context Hub is still installed (${old.found.join(", ")}); its skills and rules make agents run 'hub call' instead of aihub`, LEGACY_FIX)
        : ok("legacy-hub", "no old AI Context Hub found"),
    );
  } catch {
    /* an unreadable folder must not fail the doctor */
  }
  if (root) {
    const perf = vscodePerf(root);
    if (perf) checks.push(perf);
  }
  return checks;
}

/** The VS Code extension's performance log: where it is and its summary of the last 24 h (written by the extension). */
function vscodePerf(root: string): Check | undefined {
  try {
    const j = JSON.parse(readFileSync(aihubDir(root, "vscode-perf.json"), "utf8")) as { logDir?: string; updated?: string; summary?: string };
    if (!j.logDir) return undefined;
    return ok("vscode-perf", `log in ${j.logDir}; ${j.summary ?? "no summary yet"}${j.updated ? ` (as of ${j.updated})` : ""}`);
  } catch {
    return undefined;
  }
}

/** The aihub version in the marker of the installed aihub agent file. */
function agentsVersion(dir: string): string | undefined {
  for (const f of ["aihub.md", "aihub.agent.md", "aihub.toml"]) {
    try {
      return /(?:<!-- |^# )aihub (\S+?)(?: -->|$)/m.exec(readFileSync(join(dir, f), "utf8"))?.[1];
    } catch {
      /* try the next name */
    }
  }
  return undefined;
}

export function formatChecks(checks: Check[]): string[] {
  return checks.map((c) => `${c.status.padEnd(4)} ${c.name}: ${c.detail}${c.fix ? ` -> ${c.fix}` : ""}`);
}
