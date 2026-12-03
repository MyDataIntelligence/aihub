import { spawnSync } from "./proc.js";
import { closedPrLine, getWorkItemTitle, shortBranch, type PullRequest } from "./ado.js";
import { repoClient, type Ctx } from "./context.js";
import { AihubError } from "./errors.js";
import { currentBranch, git, hasRef, showFile, workItemFromBranch } from "./git.js";
import { teamLanguage } from "./language.js";
import { projectIdOf, resolvePr } from "./pr.js";
import { refTemplateSource, resolvePrTemplate, type PrTemplate } from "./prTemplate.js";
import { classOfValue, fillDescription, kindOfField, summarySentence, resultLines, sectionsToFill, suggest, templateSpecs, withRules, currentValue, type Facts, type SectionSpec } from "./prFill.js";
import { appliesTo, LEVEL_FIELD, levelInTitle, levelMarker, suggestLevel, titleLevelConfig, titleLine, titleWithLevel, withLevelRules, type TitleLevelConfig, type TitleResult } from "./prTitleLevel.js";
import { loadTeam } from "./team.js";
import { prTitle } from "./prTitle.js";
import { aihubTitleOf, planTitle, rememberTitle, type TitlePlan } from "./prTitleCurrent.js";
import { emptyFor, headingsMatch, keepMarkedLast, LAST_MARK, markLast, parseSections, splitOverflow } from "./templates.js";

/** Files a PR-validation can live in; the template itself is not one. */
const RULE_GLOBS = ["*.yml", "*.yaml", "*.ps1", "*.psm1", "*.py", "*.sh", "*.js", "*.mjs", "*.cjs", "*.ts", "*.json"];

/** The validation scripts at the target that name one of the fields (one git grep, at most 6 files read). */
export function validationFiles(root: string, target: string, names: string[]): { path: string; text: string }[] {
  if (!names.length) return [];
  const ref = hasRef(root, `origin/${target}`) ? `origin/${target}` : hasRef(root, target) ? target : undefined;
  if (!ref) return [];
  const args = ["grep", "-l", "-i", "-I", "-F", ...names.flatMap((n) => ["-e", n]), ref, "--", ...RULE_GLOBS];
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  if (r.status !== 0) return [];
  const paths = r.stdout
    .split("\n")
    .map((l) => l.trim().slice(ref.length + 1))
    // a test of the validation names values as examples (also wrong ones on purpose): only the validation itself counts
    .filter((p) => p && !/pull_request_template|node_modules\/|package-lock\.json/i.test(p) && !/(^|\/)(tests?|__tests__|spec)\/|(^|\/)test_[^/]*$|[._-](test|tests|spec)\.[a-z]+$/i.test(p))
    .slice(0, 6);
  return paths.map((p) => ({ path: p, text: showFile(root, target, p) ?? "" })).filter((f) => f.text);
}

/** The template of the PR's target with its field sections and the validation rules. */
export function specsFor(root: string, target: string): { tpl: PrTemplate | undefined; specs: SectionSpec[] } {
  const team = loadTeam(root);
  const tpl = resolvePrTemplate(target, refTemplateSource(root), team);
  if (!tpl) return { tpl, specs: [] };
  const specs = templateSpecs(tpl.content, tpl.blockHeadings ?? []);
  const names = [...new Set(specs.flatMap((s) => s.fields.map((f) => f.name)))];
  return { tpl, specs: withRules(specs, validationFiles(root, target, names)) };
}

/** Branch, commits and changed files of a PR from git (the refs are fetched once; nothing found: empty lists). */
export function branchFacts(root: string, source: string, target: string, o: { fetch?: boolean } = {}): { commits: string[]; files: string[] } {
  if (o.fetch !== false) git(root, ["fetch", "--quiet", "origin", source, target], { allowFail: true });
  const src = hasRef(root, `origin/${source}`) ? `origin/${source}` : currentBranch(root) === source ? "HEAD" : undefined;
  const tgt = hasRef(root, `origin/${target}`) ? `origin/${target}` : hasRef(root, target) ? target : undefined;
  if (!src || !tgt) return { commits: [], files: [] };
  const commits = git(root, ["log", "--reverse", "--format=%s", `${tgt}..${src}`], { allowFail: true }).split("\n").map((s) => s.trim()).filter(Boolean);
  const files = git(root, ["diff", "--name-only", `${tgt}...${src}`], { allowFail: true }).split("\n").map((s) => s.trim()).filter(Boolean);
  return { commits, files };
}

async function prFacts(ctx: Ctx, pr: PullRequest, root: string, description: string, tplContent?: string): Promise<Facts> {
  const { client } = repoClient(ctx);
  const team = loadTeam(root);
  const source = shortBranch(pr.sourceRefName);
  const target = shortBranch(pr.targetRefName);
  const { commits, files } = branchFacts(root, source, target);
  const storyId = workItemFromBranch(source);
  const storyTitle = storyId ? await getWorkItemTitle(client, storyId).catch(() => undefined) : undefined;
  return { branch: source, commits, files, storyId, storyTitle, prTitle: pr.title, description, nl: teamLanguage(team, tplContent, description) === "nl", emptyText: emptyFor(team) };
}

/**
 * team.yaml pullRequest.titleReleaseLevel for a PR to this target: the configuration with the levels a validation script checks,
 * or undefined (off, or not for this branch). By default it applies where the template has a required section.
 */
export function titleRule(root: string, target: string, specs: SectionSpec[]): TitleLevelConfig | undefined {
  const cfg = titleLevelConfig(loadTeam(root));
  if (!cfg || !appliesTo(cfg, target, specs.some((s) => s.required))) return undefined;
  const marker = levelMarker(cfg);
  return marker ? withLevelRules(cfg, validationFiles(root, target, [marker])) : cfg;
}

/** The change type the description has now (the field of the "type" kind), for the title level. */
export function changeTypeOf(description: string, specs: SectionSpec[], emptyText?: string): string | undefined {
  const secs = parseSections(description).sections;
  for (const s of specs) {
    const f = s.fields.find((x) => kindOfField(x.name) === "type");
    if (!f) continue;
    const body = (secs.find((x) => headingsMatch(x.heading, s.heading))?.body ?? "").split(LAST_MARK).join("");
    const v = currentValue(body, f, emptyText);
    if (v) return v;
  }
  return undefined;
}

const labelsOf = (pr: PullRequest): string[] => ((pr as { labels?: { name?: string }[] }).labels ?? []).map((l) => String(l.name ?? "")).filter(Boolean);

export interface TemplateOpts {
  pr?: string;
  section?: string;
  json?: boolean;
}

/** aihub pr template: per field of the target's template the name, the allowed values (and where from), the value now and a suggestion. */
export async function prTemplateInfo(ctx: Ctx, o: TemplateOpts): Promise<string> {
  const { root, client } = repoClient(ctx);
  const pr = await resolvePr(ctx, client, root, o.pr);
  const target = shortBranch(pr.targetRefName);
  const { tpl, specs } = specsFor(root, target);
  if (!tpl) throw new AihubError(`no PR template for '${target}' in this repository`);
  const description = pr.description ?? "";
  const facts = await prFacts(ctx, pr, root, description, tpl.content);
  const shown = o.section ? specs.filter((s) => headingsMatch(o.section!, s.heading)) : specs;
  if (o.section && !shown.length) throw new AihubError(`section "${o.section}" has no fields in the template of '${target}' (${tpl.source}); sections with fields: ${specs.map((s) => s.heading).join(", ") || "none"}`);
  const secs = parseSections(description).sections;
  const skip = specs.map((s) => s.heading);
  const rows = shown.map((s) => {
    const body = (secs.find((x) => headingsMatch(x.heading, s.heading))?.body ?? "").split(LAST_MARK).join("");
    return {
      section: s.heading,
      required: s.required,
      fields: s.fields.map((f) => {
        const now = currentValue(body, f, facts.emptyText);
        const sug = now ? undefined : suggest(f, facts, skip);
        return { name: f.name, allowed: f.allowed, free: f.free, ...(f.hint ? { hint: f.hint } : {}), ...(f.source ? { source: f.source } : {}), now, ...(sug ? { suggested: sug } : {}) };
      }),
    };
  });
  const rule = o.section ? undefined : titleRule(root, target, specs);
  if (rule) {
    const now = levelInTitle(pr.title ?? "", rule) ?? "";
    const sug = now ? undefined : suggestLevel(rule, facts, changeTypeOf(description, specs, facts.emptyText), labelsOf(pr));
    rows.push({ section: "PR title", required: true, fields: [{ name: LEVEL_FIELD, allowed: rule.levels, free: false, hint: rule.format, source: rule.source ?? "team.yaml pullRequest.titleReleaseLevel", now, ...(sug ? { suggested: sug } : {}) }] });
  }
  if (o.json) return JSON.stringify({ pr: pr.pullRequestId, target, template: tpl.source, sections: rows });
  const L = [`PR !${pr.pullRequestId} -> ${target}, template ${tpl.source}`];
  if (!rows.length) L.push("no section with fields (Key: value lines) in this template");
  for (const r of rows) {
    L.push(`## ${r.section}${r.required ? " [required]" : ""}`);
    for (const f of r.fields) {
      const allowed = f.allowed.length ? `${f.allowed.join(" | ")}${f.free ? " | <text>" : ""}` : `free text${f.hint ? ` (${f.hint})` : ""}`;
      const sug = f.suggested ? `; suggested: ${f.suggested.value} (${f.suggested.why}${f.suggested.alternatives.length ? `; or: ${f.suggested.alternatives.join(", ")}` : ""})` : f.now ? "" : "; suggested: nothing to derive, set it";
      L.push(`  ${f.name}: allowed ${allowed}${f.source && f.source !== "template" ? ` [checked by ${f.source.replace(/^template \+ /, "")}]` : ""}; now: ${f.now || "(empty)"}${sug}`);
    }
  }
  if (rows.some((r) => r.fields.some((f) => !f.now))) L.push(`Fill it: aihub pr fill --pr ${pr.pullRequestId}${o.section ? ` --section "${o.section}"` : ""} (a different value: --set "<field>=<value>")`);
  return L.join("\n");
}

export interface FillOpts {
  pr?: string;
  section?: string;
  set?: string[];
  overwrite?: boolean;
  dryRun?: boolean;
  noRequeue?: boolean;
  json?: boolean;
}

export function parseSets(set: string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const s of set ?? []) {
    const i = s.indexOf("=");
    if (i <= 0) throw new AihubError(`--set "${s}": use --set "<field>=<value>"`);
    out[s.slice(0, i).trim()] = s.slice(i + 1).trim();
  }
  return out;
}

/** aihub pr fill: the empty fields of the required template sections filled (before -> after), written to the PR, failed checks requeued. */
export async function prFill(ctx: Ctx, o: FillOpts): Promise<string> {
  const { root, client } = repoClient(ctx);
  const pr = await resolvePr(ctx, client, root, o.pr);
  const closed = closedPrLine(pr.pullRequestId, pr.status);
  if (closed) throw new AihubError(`PR !${pr.pullRequestId} is ${closed}`);
  const target = shortBranch(pr.targetRefName);
  const { tpl, specs } = specsFor(root, target);
  if (!tpl) throw new AihubError(`no PR template for '${target}' in this repository`);
  const before = pr.description ?? "";
  const set = parseSets(o.set);
  const levelKey = Object.keys(set).find((k) => k.toLowerCase() === LEVEL_FIELD.toLowerCase());
  const levelSet = levelKey ? set[levelKey] : undefined;
  if (levelKey) delete set[levelKey];
  // the stored title is read side by side with the facts (the story's title) when the title will be planned below
  const wantsTitle = !o.section || levelSet !== undefined;
  const stored = wantsTitle ? aihubTitleOf(client, pr.pullRequestId) : undefined;
  const facts = await prFacts(ctx, pr, root, before, tpl.content);
  const rule = titleRule(root, target, specs);
  if (levelSet !== undefined && !rule) throw new AihubError(`${LEVEL_FIELD} is not used for '${target}': it is switched off in team.yaml (pullRequest.titleReleaseLevel.enabled false), or this target has no required template section`);
  let todo = sectionsToFill(before, specs, facts.emptyText, o.section);
  if (o.section && !todo.length) throw new AihubError(`section "${o.section}" has no fields in the template of '${target}' (${tpl.source}); sections with fields: ${specs.map((s) => s.heading).join(", ") || "none"}`);
  // a --set for a field of a section that is already full: that section too
  for (const s of specs) if (!todo.includes(s) && s.fields.some((f) => Object.keys(set).some((k) => k.toLowerCase() === f.name.toLowerCase()))) todo = [...todo, s];
  let filled: ReturnType<typeof fillDescription> = { description: before, results: [] };
  let title: TitlePlan | undefined;
  try {
    if (todo.length) filled = fillDescription(before, todo, facts, { set, overwrite: o.overwrite });
    // the title follows the PR (aihub's own title) with the release level from the change type after the fill
    if (wantsTitle) title = await titleForPr(client, root, { pr, tpl, target, oldDescription: before, facts: { ...facts, description: filled.description }, set: levelSet, stored });
  } catch (e) {
    throw new AihubError((e as Error).message);
  }
  if (!todo.length && !title?.changed && !title?.note) return o.json ? JSON.stringify({ pr: pr.pullRequestId, changed: [] }) : `PR !${pr.pullRequestId}: every template field is filled already (see aihub pr template --pr ${pr.pullRequestId})`;
  let description = tpl.blockHeadings?.length ? markLast(filled.description, tpl.blockHeadings) : keepMarkedLast(filled.description);
  const changed = filled.results.filter((r) => r.after !== undefined);
  const lines = resultLines(filled.results);
  const head = `${o.dryRun ? "dry-run: " : ""}PR !${pr.pullRequestId} -> ${target}, template ${tpl.source}`;
  const perSection = todo.map((s) => [`## ${s.heading}`, ...lines.filter((_, i) => filled.results[i].section === s.heading)].join("\n"));
  if (title?.note) perSection.push(`## PR title\n  ${title.note}`);
  const writeDescription = changed.length > 0;
  if (o.dryRun || (!writeDescription && !title?.changed)) {
    if (o.json) return JSON.stringify({ pr: pr.pullRequestId, dryRun: !!o.dryRun, results: filled.results, ...(title ? { title } : {}), description });
    return [head, ...perSection, ...(writeDescription || title?.changed ? [] : ["nothing to write"])].join("\n");
  }
  const lang = teamLanguage(loadTeam(root), tpl.content, description);
  const fit = writeDescription ? splitOverflow(description, lang) : { description, overflow: undefined };
  description = fit.description;
  await client.patch(`${client.repoPath()}/pullrequests/${pr.pullRequestId}`, { ...(writeDescription ? { description } : {}), ...(title?.changed ? { title: title.title } : {}) });
  // after the write, side by side: the stored title, the overflow comment and the checks
  const rememberP = title?.owned ? rememberTitle(client, pr.pullRequestId, title.title) : undefined;
  const overflowP = fit.overflow ? (await import("./prGold.js")).postOverflow(client, pr.pullRequestId, fit.overflow, lang) : undefined;
  overflowP?.catch(() => undefined); // awaited below: a failure still fails the command there
  const { evaluations, prRequeue } = await import("./policy.js");
  const failedP = evaluations(client, pr.pullRequestId, projectIdOf(pr)).then((all) => all.filter((p) => (p.status === "rejected" || p.status === "broken") && !p.manual)); // a manual build (an integration test) only runs on request
  failedP.catch(() => undefined);
  await rememberP;
  const after: string[] = [];
  if (overflowP) after.push(`description over 4000 characters, the rest is in a PR comment: ${await overflowP}`);
  // a PR validation that failed on the old text does not run again by itself: requeued (or the command, with --no-requeue)
  try {
    const failed = await failedP;
    if (failed.length) after.push(o.noRequeue ? `${failed.map((p) => p.name).join(", ")} failed on the old description: run it again with 'aihub pr requeue --pr ${pr.pullRequestId}'` : (await prRequeue(ctx, { pr: String(pr.pullRequestId) })).replace(/^PR !\d+: /, ""));
  } catch {
    /* the checks are a convenience */
  }
  if (o.json) return JSON.stringify({ pr: pr.pullRequestId, url: client.prUrl(pr.pullRequestId), results: filled.results, ...(title ? { title } : {}), after });
  return [`${head}: updated ${client.prUrl(pr.pullRequestId)}`, ...perSection, ...after].join("\n");
}

const CONVENTIONAL: Record<string, string> = { feature: "feat", fix: "fix", docs: "docs", tech: "chore" };

/**
 * The PR title after this run (pr update, pr fill): aihub's own title follows what the PR does now (team pattern, story,
 * summary) with the right release level; a title written by hand keeps its words (only the level, and a proposal).
 */
/** `stored`: the title aihub stored on the PR when the caller read it already (side by side with its other reads). */
export async function titleForPr(client: import("./ado.js").AdoClient, root: string, o: { pr: PullRequest; tpl?: PrTemplate; target: string; oldDescription: string; facts: Facts; set?: string; stored?: { value: string | undefined } | Promise<string | undefined> }): Promise<TitlePlan> {
  const team = loadTeam(root);
  const specs = o.tpl ? templateSpecs(o.tpl.content, o.tpl.blockHeadings ?? []) : [];
  const rule = titleRule(root, o.target, specs);
  const changeType = changeTypeOf(o.facts.description, specs, o.facts.emptyText);
  const cls = changeType ? classOfValue(changeType) : undefined;
  const base = { pattern: team.pullRequest?.title, storyId: o.facts.storyId, storyTitle: o.facts.storyTitle, branch: o.facts.branch, firstCommit: o.facts.commits[0], type: cls ? CONVENTIONAL[cls] : undefined };
  const skip = specs.map((s) => s.heading);
  const functional = prTitle({ ...base, summary: summarySentence(o.facts.description, skip) });
  // the titles aihub gave this PR before: from the old summary, and by the rule without a summary (story, first commit, branch)
  const candidates = [prTitle({ ...base, summary: summarySentence(o.oldDescription, skip) }), prTitle(base), o.facts.branch, o.facts.commits[0] ?? ""];
  const stored = o.stored === undefined ? await aihubTitleOf(client, o.pr.pullRequestId) : o.stored instanceof Promise ? await o.stored : o.stored.value;
  return planTitle({ current: o.pr.title ?? "", stored, candidates, functional, rule, facts: o.facts, changeType, labels: labelsOf(o.pr), set: o.set, prRef: o.pr.pullRequestId });
}

/** pr create / pr update: the title with the release level when the team wants it and it is missing (one line for the answer). */
export function titleOnWrite(root: string, target: string, tpl: PrTemplate | undefined, title: string, facts: Facts, labels: string[] = [], prRef?: number): { title: string; note?: string } {
  if (!tpl && !titleLevelConfig(loadTeam(root))?.targetBranches.length) return { title };
  const specs = tpl ? templateSpecs(tpl.content, tpl.blockHeadings ?? []) : [];
  const rule = titleRule(root, target, specs);
  if (!rule) return { title };
  const r = titleWithLevel(title, rule, facts, { changeType: changeTypeOf(facts.description, specs, facts.emptyText), labels, prRef });
  if (r.after) return { title: r.after, note: `title: ${LEVEL_FIELD} ${r.level} (${r.why}${r.alternatives?.length ? `; or: ${r.alternatives.join(", ")}` : ""})` };
  return { title, ...(r.mismatch ? { note: r.mismatch } : {}) };
}

/** pr create: the empty fields of the required sections filled from the facts before the PR exists; the rest stays required-and-empty. */
export function fillOnCreate(description: string, tpl: PrTemplate | undefined, root: string, target: string, facts: Facts, requiredEmpty: string[]): { description: string; note?: string; stillEmpty: string[] } {
  if (!tpl || !requiredEmpty.length) return { description, stillEmpty: requiredEmpty };
  const specs = templateSpecs(tpl.content, tpl.blockHeadings ?? []).filter((s) => requiredEmpty.some((h) => headingsMatch(h, s.heading)));
  if (!specs.length) return { description, stillEmpty: requiredEmpty };
  const names = [...new Set(specs.flatMap((s) => s.fields.map((f) => f.name)))];
  const ruled = withRules(specs, validationFiles(root, target, names));
  const { description: out, results } = fillDescription(description, ruled, facts);
  const done = results.filter((r) => r.after !== undefined);
  const marked = tpl.blockHeadings?.length ? markLast(out, tpl.blockHeadings) : keepMarkedLast(out);
  const stillEmpty = requiredEmpty.filter((h) => {
    const spec = ruled.find((s) => headingsMatch(h, s.heading));
    if (!spec) return true;
    return results.some((r) => r.section === spec.heading && r.after === undefined && !r.before);
  });
  const note = done.length ? `template fields filled: ${done.map((r) => `${r.field}=${r.after} (${r.why}${r.alternatives?.length ? `; or: ${r.alternatives.join(", ")}` : ""})`).join(", ")}; check: aihub pr template` : undefined;
  return { description: marked, note, stillEmpty };
}
