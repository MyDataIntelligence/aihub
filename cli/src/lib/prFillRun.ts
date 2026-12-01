import { spawnSync } from "node:child_process";
import { getWorkItemTitle, shortBranch, type PullRequest } from "./ado.js";
import { repoClient, type Ctx } from "./context.js";
import { AihubError } from "./errors.js";
import { currentBranch, git, hasRef, listRefFiles, showFile, workItemFromBranch } from "./git.js";
import { teamLanguage } from "./language.js";
import { resolvePr } from "./pr.js";
import { resolvePrTemplate, type PrTemplate } from "./prTemplate.js";
import { fillDescription, resultLines, sectionsToFill, suggest, templateSpecs, withRules, currentValue, type Facts, type SectionSpec } from "./prFill.js";
import { loadTeam } from "./team.js";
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
    .filter((p) => p && !/pull_request_template|node_modules\/|package-lock\.json/i.test(p))
    .slice(0, 6);
  return paths.map((p) => ({ path: p, text: showFile(root, target, p) ?? "" })).filter((f) => f.text);
}

/** The template of the PR's target with its field sections and the validation rules. */
export function specsFor(root: string, target: string): { tpl: PrTemplate | undefined; specs: SectionSpec[] } {
  const team = loadTeam(root);
  const tpl = resolvePrTemplate(target, { readRef: (b, p) => showFile(root, b, p), listRef: (b) => listRefFiles(root, b), localRoot: root }, team);
  if (!tpl) return { tpl, specs: [] };
  const specs = templateSpecs(tpl.content, tpl.blockHeadings ?? []);
  const names = [...new Set(specs.flatMap((s) => s.fields.map((f) => f.name)))];
  return { tpl, specs: withRules(specs, validationFiles(root, target, names)) };
}

/** Branch, commits and changed files of a PR from git (the refs are fetched once; nothing found: empty lists). */
export function branchFacts(root: string, source: string, target: string): { commits: string[]; files: string[] } {
  git(root, ["fetch", "--quiet", "origin", source, target], { allowFail: true });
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
  const target = shortBranch(pr.targetRefName);
  const { tpl, specs } = specsFor(root, target);
  if (!tpl) throw new AihubError(`no PR template for '${target}' in this repository`);
  const before = pr.description ?? "";
  const set = parseSets(o.set);
  const facts = await prFacts(ctx, pr, root, before, tpl.content);
  let todo = sectionsToFill(before, specs, facts.emptyText, o.section);
  if (o.section && !todo.length) throw new AihubError(`section "${o.section}" has no fields in the template of '${target}' (${tpl.source}); sections with fields: ${specs.map((s) => s.heading).join(", ") || "none"}`);
  // a --set for a field of a section that is already full: that section too
  for (const s of specs) if (!todo.includes(s) && s.fields.some((f) => Object.keys(set).some((k) => k.toLowerCase() === f.name.toLowerCase()))) todo = [...todo, s];
  if (!todo.length) return o.json ? JSON.stringify({ pr: pr.pullRequestId, changed: [] }) : `PR !${pr.pullRequestId}: every template field is filled already (see aihub pr template --pr ${pr.pullRequestId})`;
  let filled: ReturnType<typeof fillDescription>;
  try {
    filled = fillDescription(before, todo, facts, { set, overwrite: o.overwrite });
  } catch (e) {
    throw new AihubError((e as Error).message);
  }
  let description = tpl.blockHeadings?.length ? markLast(filled.description, tpl.blockHeadings) : keepMarkedLast(filled.description);
  const changed = filled.results.filter((r) => r.after !== undefined);
  const lines = resultLines(filled.results);
  const head = `${o.dryRun ? "dry-run: " : ""}PR !${pr.pullRequestId} -> ${target}, template ${tpl.source}`;
  const perSection = todo.map((s) => [`## ${s.heading}`, ...lines.filter((_, i) => filled.results[i].section === s.heading)].join("\n"));
  if (o.dryRun || !changed.length) {
    if (o.json) return JSON.stringify({ pr: pr.pullRequestId, dryRun: !!o.dryRun, results: filled.results, description });
    return [head, ...perSection, ...(changed.length ? [] : ["nothing to write"])].join("\n");
  }
  const lang = teamLanguage(loadTeam(root), tpl.content, description);
  const fit = splitOverflow(description, lang);
  description = fit.description;
  await client.patch(`${client.repoPath()}/pullrequests/${pr.pullRequestId}`, { description });
  const after: string[] = [];
  if (fit.overflow) after.push(`description over 4000 characters, the rest is in a PR comment: ${await (await import("./prGold.js")).postOverflow(client, pr.pullRequestId, fit.overflow, lang)}`);
  // a PR validation that failed on the old text does not run again by itself: requeued (or the command, with --no-requeue)
  try {
    const { evaluations, prRequeue } = await import("./policy.js");
    const failed = (await evaluations(client, pr.pullRequestId)).filter((p) => p.status === "rejected" || p.status === "broken");
    if (failed.length) after.push(o.noRequeue ? `${failed.map((p) => p.name).join(", ")} failed on the old description: run it again with 'aihub pr requeue --pr ${pr.pullRequestId}'` : (await prRequeue(ctx, { pr: String(pr.pullRequestId) })).replace(/^PR !\d+: /, ""));
  } catch {
    /* the checks are a convenience */
  }
  if (o.json) return JSON.stringify({ pr: pr.pullRequestId, url: client.prUrl(pr.pullRequestId), results: filled.results, after });
  return [`${head}: updated ${client.prUrl(pr.pullRequestId)}`, ...perSection, ...after].join("\n");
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
