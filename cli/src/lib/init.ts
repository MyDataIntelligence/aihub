import { refTemplateSource } from "./prTemplate.js";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parse } from "yaml";
import type { Ctx } from "./context.js";
import { AihubError } from "./errors.js";
import { git, hasRef, originDefaultBranch, pushIfNeeded, repoRoot } from "./git.js";
import { listFiles, packRoot, readPackFile } from "./pack.js";
import { createPr } from "./pr.js";
import { trace } from "./trace.js";
import { agentsBlock, detectAreas, GUIDELINES_DIR, instructionFile, instructionsReadme, planAgentsMd, starterInstruction, starterTopics, trackedFiles } from "./initExtras.js";
import { readUtf8, TEAM_FILE } from "./team.js";
import { setup } from "../commands/team.js";
import { PROPOSAL_MARK } from "./team-guide.js";
import { resolveTemplate } from "./templates.js";

export type Language = "nl" | "en";
// feature/: the only prefixes aihub uses in a team's repository are those of branches.allowedPrefixes (feature, hotfix, release)
export const PACK_BRANCH = "feature/aihub-team-pack";
export const GUIDELINES_BRANCH = "feature/aihub-guidelines";
export const STORY_TEMPLATE = ".agents/skills/_shared/assets/story-template.md";
export const COMMIT_TEMPLATE = ".agents/skills/_shared/assets/commit-template.txt";
export const PR_TEMPLATE = ".azuredevops/pull_request_template.md";

export interface InitOpts {
  repo?: string;
  noPr?: boolean;
  language?: string;
  /** Also write the slash commands into the repository (.opencode/command, .github/prompts); by default only team knowledge goes in. */
  intoRepo?: boolean;
  /** Skip the .github/instructions skeletons. */
  noInstructions?: boolean;
  /** Skip the AGENTS.md block. */
  noAgentsMd?: boolean;
}

export interface Planned {
  path: string;
  content: string;
  /** The file exists: this is its new content (an aihub block appended), written only for AGENTS.md. */
  append?: boolean;
  /** The untracked team.yaml proposal of `aihub team setup`: committed as it is. */
  proposal?: boolean;
}

export interface InitResult {
  created: string[];
  /** existing files that got an aihub block appended (AGENTS.md) */
  updated: string[];
  skipped: { path: string; reason: string }[];
  branch?: string;
  pr?: string;
  /** No team.yaml yet and open questions: the setup report, nothing else was done. */
  questions?: string[];
  /** what the user still does by hand */
  hints?: string[];
}

export function parseLanguage(v: string | undefined): Language {
  if (!v) return "en";
  if (v === "nl" || v === "en") return v;
  throw new AihubError(`--language must be nl or en, not '${v}'`);
}

/** The team pack files (the single source: team-pack/ in the repository, pack/team-pack in the npm package). */
export function teamPackDir(): string {
  return join(packRoot(), "team-pack");
}

/** Where Azure DevOps already finds a PR template for the target branch, or undefined. */
export function existingPrTemplate(root: string, target: string): string | undefined {
  return resolveTemplate(target, refTemplateSource(root))?.path;
}

/** Everything `aihub init` would like to have in the repository (before skipping what exists). */
export function planFiles(root: string, o: { target: string; language: Language; intoRepo?: boolean; teamYaml: string; noInstructions?: boolean; noAgentsMd?: boolean }): { plan: Planned[]; skips: Record<string, string> } {
  const pack = packRoot();
  const dir = teamPackDir();
  const en = o.language === "en";
  // team-pack holds Dutch files and `name.en.ext` English variants; the repository gets the plain name either way
  const read = (rel: string) => {
    const enRel = rel.replace(/(\.[^./]+)$/, ".en$1");
    return readPackFile(join(dir, en && existsSync(join(dir, enRel)) ? enRel : rel));
  };
  const found = existingPrTemplate(root, o.target);
  const plan: Planned[] = [
    { path: TEAM_FILE, content: o.teamYaml, proposal: true },
    { path: STORY_TEMPLATE, content: read(STORY_TEMPLATE) },
    { path: COMMIT_TEMPLATE, content: read(COMMIT_TEMPLATE) },
  ];
  if (!found) plan.push({ path: PR_TEMPLATE, content: read(PR_TEMPLATE) });  if (o.intoRepo) {
    for (const f of listFiles(join(pack, "commands", "opencode"))) {
      plan.push({ path: `.opencode/command/${f}`, content: readPackFile(join(pack, "commands", "opencode", f)) });
    }
    for (const f of listFiles(join(pack, "commands", "copilot"))) {
      plan.push({ path: `.github/prompts/${f}`, content: readPackFile(join(pack, "commands", "copilot", f)) });
    }
  }
  const skips: Record<string, string> = found ? { [PR_TEMPLATE]: `a pull request template already exists (${found})` } : {};
  if (!o.noInstructions) {
    const files = trackedFiles(root);
    const starters = starterTopics(files);
    // a file type with a starter guideline gets that (rules plus the instruction that links to it), the others an empty skeleton
    for (const a of detectAreas(files)) if (a.key !== "python" || !starters.some((t) => t.key === "python")) plan.push(instructionFile(a, o.language));
    plan.push(...starterPlan(files, o.language));
    plan.push(instructionsReadme(o.language));
  }
  if (!o.noAgentsMd) {
    const prTemplate = found && !found.includes("/branches/") ? found : PR_TEMPLATE;
    const a = planAgentsMd(root, agentsBlock(o.language, { prTemplate, teamFile: TEAM_FILE, instructions: !o.noInstructions, pullRequestGuideline: !o.noInstructions }));
    if ("skip" in a) skips["AGENTS.md"] = a.skip;
    else plan.push({ path: "AGENTS.md", content: a.content, append: a.append });
  }
  return { plan, skips };
}

/** The starter guidelines for `topics` (default: those the repository's files call for), each with its instruction. */
export function starterPlan(files: string[], language: Language, only?: string[]): Planned[] {
  const dir = teamPackDir();
  const en = language === "en";
  const out: Planned[] = [];
  for (const t of starterTopics(files, only)) {
    const rel = `${GUIDELINES_DIR}/${t.key}.md`;
    const enRel = rel.replace(/\.md$/, ".en.md");
    out.push({ path: rel, content: readPackFile(join(dir, en && existsSync(join(dir, enRel)) ? enRel : rel)) });
    if (t.instruction !== false) out.push(starterInstruction(t, files, language));
  }
  return out;
}

/** Write planned files that do not exist yet; never touches an existing file. */
export function writePlanned(root: string, plan: Planned[], skipExtra: Record<string, string> = {}): InitResult {
  const res: InitResult = { created: [], updated: [], skipped: [] };
  for (const [path, reason] of Object.entries(skipExtra)) res.skipped.push({ path, reason });
  for (const p of plan) {
    const abs = join(root, p.path);
    if (existsSync(abs) && !p.append && !p.proposal) {
      res.skipped.push({ path: p.path, reason: "exists" });
      continue;
    }
    if (trace.dryRun) trace.plan(`would write ${abs}`);
    else if (!(p.proposal && existsSync(abs))) {
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, p.content, "utf8");
    }
    (p.append ? res.updated : res.created).push(p.path);
  }
  return res;
}

function prBody(language: Language, r: InitResult): string {
  const nl = language === "nl";
  const list = (xs: string[]) => (xs.length ? xs.map((x) => `- \`${x}\``).join("\n") : nl ? "- geen" : "- none");
  return [
    `## ${nl ? "Samenvatting" : "Summary"}`, // the first heading of the bundled PR templates, so the text lands in the template instead of an extra section
    "",
    nl
      ? "Voorstel van `aihub init` voor het teampakket: teambestand, sjablonen, instructieskeletten en een AGENTS.md-blok. Bestaande bestanden zijn niet aangepast (AGENTS.md krijgt alleen een aihub-blok als er nog geen aihub-regel in staat). Controleer de waarden in `team.yaml` voor het mergen."
      : "Proposal from `aihub init` for the team pack: team file, templates, instruction skeletons and an AGENTS.md block. Existing files were not changed (AGENTS.md only gets an aihub block when it has no aihub line). Check the values in `team.yaml` before merging.",
    "",
    nl ? "Aangemaakt:" : "Created:",
    list(r.created),
    "",
    ...(r.updated.length ? [nl ? "Bijgewerkt (aihub-blok toegevoegd, de rest ongewijzigd):" : "Updated (aihub block appended, the rest unchanged):", list(r.updated), ""] : []),
    nl ? "Overgeslagen (bestond al):" : "Skipped (already existed):",
    list(r.skipped.map((s) => s.path)),
    "",
  ].join("\n");
}

export async function runInit(ctx: Ctx, o: InitOpts): Promise<InitResult> {
  parseLanguage(o.language);
  const root = repoRoot(resolve(ctx.cwd, o.repo ?? "."));
  const target = originDefaultBranch(root) || "main";
  const teamPath = join(root, TEAM_FILE);
  if (!existsSync(teamPath)) {
    // no team.yaml: the guided setup first; the pack follows once nothing is left to ask
    const lines = await setup({ ...ctx, cwd: root }, { answered: o.language ? { language: o.language } : undefined });
    if (lines.some((l) => /^\d+\. /.test(l))) return { created: [], updated: [], skipped: [], questions: lines };
  }
  const text = existsSync(teamPath) ? readUtf8(teamPath) : "";
  // an untracked proposal of `aihub team setup` goes into the pack as it is; any other existing team.yaml is never touched
  const proposal = text.startsWith(PROPOSAL_MARK) && !git(root, ["ls-files", "--", TEAM_FILE], { allowFail: true }).trim() ? text : "";
  const teamLang = (parse(text || "{}") as { language?: string } | null)?.language;
  // the templates are written in the team language: it is asked, never assumed
  if (!o.language && teamLang !== "nl" && teamLang !== "en")
    return { created: [], updated: [], skipped: [], questions: ["1. Language of stories, PR text and comments? nl | en -> aihub team set language nl", "then: aihub init"] };
  const language = parseLanguage(o.language ?? (teamLang === "nl" ? "nl" : undefined));
  return writeOrPr(ctx, root, o, { target, language, teamYaml: proposal });
}

async function writeOrPr(ctx: Ctx, root: string, o: InitOpts, base: { target: string; language: Language; teamYaml: string }): Promise<InitResult> {
  const { target, language } = base;
  const info = { ...base, intoRepo: !!o.intoRepo, noInstructions: !!o.noInstructions, noAgentsMd: !!o.noAgentsMd };
  const filter = (p: { plan: Planned[]; skips: Record<string, string> }) => (base.teamYaml ? p : { ...p, plan: p.plan.map((x) => (x.path === TEAM_FILE ? { ...x, proposal: false } : x)) });

  if (o.noPr) {
    const p = filter(planFiles(root, info));
    return writePlanned(root, p.plan, p.skips);
  }

  const original = git(root, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
  if (hasRef(root, `refs/heads/${PACK_BRANCH}`) || git(root, ["ls-remote", "--heads", "origin", PACK_BRANCH], { allowFail: true }).trim()) {
    throw new AihubError(`branch '${PACK_BRANCH}' already exists; merge or delete it first, or run 'aihub init --no-pr'`);
  }
  git(root, ["switch", "-c", PACK_BRANCH, hasRef(root, `origin/${target}`) ? `origin/${target}` : "HEAD"]);
  const back = () => {
    if (original !== "HEAD") git(root, ["switch", original], { allowFail: true });
  };
  try {
    const p = filter(planFiles(root, info));
    const result = writePlanned(root, p.plan, p.skips);
    result.branch = PACK_BRANCH;
    const touched = [...result.created, ...result.updated];
    if (!touched.length) {
      back();
      git(root, ["branch", "-D", PACK_BRANCH], { allowFail: true });
      result.branch = undefined;
      return result;
    }
    git(root, ["add", "--", ...touched]);
    git(root, ["commit", "-m", "chore: aihub team pack", "--", ...touched]);
    pushIfNeeded(root, PACK_BRANCH);
    result.pr = await withBodyFile("aihub-init-", prBody(language, result), (bodyFile) => createPr({ ...ctx, cwd: root }, { title: "chore: aihub team pack", bodyFile, target }));
    back();
    return result;
  } catch (e) {
    back();
    throw e;
  }
}

/** The pull request guideline has no instruction: AGENTS.md links to it. Without that link, say which line to add. */
function linkHint(root: string, r: InitResult): InitResult {
  const pr = `${GUIDELINES_DIR}/pull-requests.md`;
  const agents = join(root, "AGENTS.md");
  const linked = existsSync(agents) && readUtf8(agents).includes(pr);
  if (r.created.includes(pr) && !linked) r.hints = [`add to AGENTS.md: "- Pull requests: [pull request guidelines](${pr})." (AGENTS.md links to it; it has no instruction)`];
  return r;
}

/**
 * aihub guidelines init: the generic starter guidelines for the topics this repository has (or `only`), each with its
 * instruction; never overwrites a file. A pull request on feature/aihub-guidelines, or with `noPr` only the files.
 */
export async function runGuidelinesInit(ctx: Ctx, o: { repo?: string; noPr?: boolean; language?: string; only?: string[] }): Promise<InitResult> {
  const root = repoRoot(resolve(ctx.cwd, o.repo ?? "."));
  const teamPath = join(root, TEAM_FILE);
  const teamLang = existsSync(teamPath) ? (parse(readUtf8(teamPath) || "{}") as { language?: string } | null)?.language : undefined;
  if (!o.language && teamLang !== "nl" && teamLang !== "en")
    return { created: [], updated: [], skipped: [], questions: ["1. Language of the guidelines? nl | en -> aihub team set language nl (or pass --language)", "then: aihub guidelines init"] };
  const language = parseLanguage(o.language ?? teamLang);
  const files = trackedFiles(root);
  let plan: Planned[];
  try {
    plan = starterPlan(files, language, o.only);
  } catch (e) {
    throw new AihubError((e as Error).message);
  }
  if (o.noPr) return linkHint(root, writePlanned(root, plan));
  const target = originDefaultBranch(root) || "main";
  const original = git(root, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
  if (hasRef(root, `refs/heads/${GUIDELINES_BRANCH}`) || git(root, ["ls-remote", "--heads", "origin", GUIDELINES_BRANCH], { allowFail: true }).trim())
    throw new AihubError(`branch '${GUIDELINES_BRANCH}' already exists; merge or delete it first, or run 'aihub guidelines init --no-pr'`);
  git(root, ["switch", "-c", GUIDELINES_BRANCH, hasRef(root, `origin/${target}`) ? `origin/${target}` : "HEAD"]);
  const back = () => {
    if (original !== "HEAD") git(root, ["switch", original], { allowFail: true });
  };
  try {
    const result = writePlanned(root, plan);
    linkHint(root, result);
    if (!result.created.length) {
      back();
      git(root, ["branch", "-D", GUIDELINES_BRANCH], { allowFail: true });
      return result;
    }
    result.branch = GUIDELINES_BRANCH;
    git(root, ["add", "--", ...result.created]);
    git(root, ["commit", "-m", "chore: aihub starter guidelines", "--", ...result.created]);
    pushIfNeeded(root, GUIDELINES_BRANCH);
    const nl = language === "nl";
    const body = [
      `## ${nl ? "Samenvatting" : "Summary"}`,
      "",
      nl
        ? "Generieke richtlijnen van `aihub guidelines init`, met per onderwerp een instructie die de bestanden kiest. Vul de `TODO:`-plekken in met wat alleen het team weet (helpers, mappen, labels) en schrap wat niet bij jullie past. Bestaande bestanden zijn niet aangepast."
        : "Generic guidelines from `aihub guidelines init`, each with an instruction that selects its files. Fill in the `TODO:` places with what only the team knows (helpers, folders, labels) and delete what does not fit. Existing files were not changed.",
      "",
      nl ? "Aangemaakt:" : "Created:",
      ...result.created.map((x) => `- \`${x}\``),
      "",
      ...(result.skipped.length ? [nl ? "Overgeslagen (bestond al):" : "Skipped (already existed):", ...result.skipped.map((s) => `- \`${s.path}\``), ""] : []),
    ].join("\n");
    result.pr = await withBodyFile("aihub-guidelines-", body, (bodyFile) => createPr({ ...ctx, cwd: root }, { title: "chore: aihub starter guidelines", bodyFile, target }));
    back();
    return result;
  } catch (e) {
    back();
    throw e;
  }
}

export function reportInit(r: InitResult): string[] {
  if (r.questions) return [...r.questions.filter((l) => !l.startsWith("then:")), "then run 'aihub init' again: it proposes the team pack as a pull request"];
  const lines = [
    ...r.created.map((p) => `created  ${p}`),
    ...r.updated.map((p) => `updated  ${p} (aihub block appended)`),
    ...r.skipped.map((s) => `skipped  ${s.path} (${s.reason})`),
  ];
  if (!r.created.length && !r.updated.length) lines.push("nothing to create: the team pack is already in place");
  lines.push(...(r.hints ?? []));
  if (r.pr) lines.push(r.pr);
  else if ((r.created.length || r.updated.length) && !r.branch) lines.push("files written, no pull request (--no-pr): review, commit and push them yourself");
  return lines;
}

/** The pull request body goes to createPr as a file; its temp folder is removed afterwards, also when the PR fails. */
async function withBodyFile<T>(prefix: string, text: string, fn: (bodyFile: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    const bodyFile = join(dir, "body.md");
    writeFileSync(bodyFile, text, "utf8");
    return await fn(bodyFile);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
