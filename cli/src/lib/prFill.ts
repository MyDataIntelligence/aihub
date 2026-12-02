import { codeKindOf, editSection, headingsMatch, LAST_MARK, normHeading, parseSections } from "./templates.js";
import { isDevOnlyFile, userActionValues } from "./prUserActions.js";
import { isNothing } from "./prActions.js";

/**
 * The fields of a PR template section ("Release metadata (required for feature/* -> staging)": `- Change type: <feature|fix>`,
 * `- Release summary: <one sentence>`, `- Required user actions: None|<...>`), their allowed values (from the template's own
 * text, comments and option lists, and from the PR-validation script that checks them) and a suggested value from the branch,
 * the commits, the changed files, the story and the PR text. One rule for `aihub pr template`, `aihub pr fill` and `pr create`:
 * the agent never has to search the template itself. No value is invented: a field with a fixed list only gets one of its values.
 */

export interface FieldSpec {
  /** "Change type" */
  name: string;
  /** the literal values a reviewer or a validation accepts ("feature", "bugfix", "None") */
  allowed: string[];
  /** free text is accepted too (`<one sentence>`, `None|<...>`) */
  free: boolean;
  /** what the free text should be ("one sentence", "gedrag") */
  hint?: string;
  /** where the allowed values come from: "template", a validation file path, or both */
  source?: string;
  /** the template line up to and including the colon ("- **Change type**:"), kept when the field is filled */
  key: string;
}

export interface SectionSpec {
  heading: string;
  /** the heading says "required"/"verplicht", or it is the block of a branch template */
  required: boolean;
  fields: FieldSpec[];
}

export interface Suggestion {
  value: string;
  why: string;
  alternatives: string[];
}

export interface Facts {
  branch: string;
  commits: string[];
  files: string[];
  storyId?: number;
  storyTitle?: string;
  prTitle?: string;
  /** the PR description as it is (or as pr create composed it) */
  description: string;
  nl: boolean;
  emptyText?: string;
  /** what the author says the change is (aihub commit --pr --type fix): weighs more than the branch prefix, which is often forced */
  kind?: string;
}

const stripComments = (s: string) => s.replace(/<!--[\s\S]*?-->/g, "");
const commentsOf = (s: string) => [...s.matchAll(/<!--([\s\S]*?)-->/g)].map((m) => m[1].trim());
const cleanValue = (v: string) =>
  v
    .trim()
    .replace(/^[`'"*_]+|[`'"*_.;]+$/g, "")
    .trim();
const fieldNorm = (n: string) => normHeading(n.replace(/[*_`]/g, ""));

/** "- **Change type**: <a|b>" -> the key part, the name and the value; undefined for a line that is no field. */
export function fieldLine(line: string): { key: string; name: string; value: string } | undefined {
  const bare = line.replace(/<!--[\s\S]*?-->/g, "");
  if (/https?:\/\//i.test(bare.split(":")[0] + ":")) return undefined;
  const m = /^(\s*(?:[-*+]\s+(?:\[[ xX]\]\s+)?)?(?:\*\*|__)?)([A-Za-zÀ-ÿ][^:\n<>|]{1,58}?)((?:\*\*|__)?\s*:\s*(?:\*\*|__)?)(?!\/)(.*)$/.exec(line);
  if (!m) return undefined;
  const name = m[2].replace(/[*_]+$/, "").trim();
  if (name.split(/\s+/).length > 6 || /^(https?|note|nb|let op|tip|example|voorbeeld)$/i.test(name)) return undefined;
  return { key: (m[1] + m[2] + m[3]).replace(/\s+$/, ""), name, value: m[4] };
}

/** The values a piece of text offers: `<a|b|c>`, `a | b`, `None|<...>`, "one of: a, b or c", `` `a`, `b` ``. */
export function valuesIn(text: string): { allowed: string[]; free: boolean; hint?: string } {
  const t = text.trim();
  if (!t) return { allowed: [], free: false };
  const lead = /(?:must be\s+)?(?:one of|either|allowed(?: values)?|valid(?: values)?|options?|choose(?: from| one)?|pick(?: one)?|kies(?: uit| één| een)?|toegestaan(?:e waarden)?|één van|een van|mogelijke waarden|waarden|values?)\s*[:=-]?\s*(.+)$/i.exec(t);
  const ticks = [...t.matchAll(/`([^`\n]{1,40})`/g)].map((m) => m[1]);
  if (ticks.length >= 2) return { allowed: uniq(ticks.map(cleanValue)), free: false };
  const body = lead ? lead[1] : t;
  const unwrapped = /^<([^<>]*\|[^<>]*)>$/.exec(body)?.[1] ?? body;
  const parts = unwrapped.split(/\s*\|\s*|\s*,\s*(?:(?:or|of|and|en)\s+)?|\s*\/\s*|\s+(?:or|of)\s+/i).map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2) {
    const ph = /^[<[]([^<>\]]+)[>\]]$/.exec(t);
    return ph ? { allowed: [], free: true, hint: ph[1].trim() } : { allowed: [], free: false };
  }
  // without a lead word, a comma list is prose ("Impact: what changes, for whom"): only a | list or a <...> list counts
  if (!lead && !/\|/.test(unwrapped)) {
    const ph = /^[<[]([^<>\]]+)[>\]]$/.exec(t);
    return ph ? { allowed: [], free: true, hint: ph[1].trim() } : { allowed: [], free: false };
  }
  const allowed: string[] = [];
  let free = false;
  let hint: string | undefined;
  for (const p of parts) {
    const ph = /^[<[]([^<>\]]*)[>\]]$/.exec(p);
    if (ph || p === "..." || p === "…") {
      free = true;
      hint = ph?.[1]?.replace(/^\.\.\.$/, "").trim() || hint;
      continue;
    }
    const v = cleanValue(p);
    if (v && v.length <= 40 && v.split(/\s+/).length <= 4) allowed.push(v);
    else free = true;
  }
  return { allowed: uniq(allowed), free, ...(hint ? { hint } : {}) };
}

const uniq = (xs: string[]) => xs.filter((x, i) => x && xs.findIndex((y) => y.toLowerCase() === x.toLowerCase()) === i);

/** The fields of one template section, with the allowed values its text, comments and option lists give. */
export function parseTemplateSection(heading: string, body: string, block = false): SectionSpec {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const fields: FieldSpec[] = [];
  const allComments = commentsOf(body);
  for (let i = 0; i < lines.length; i++) {
    const f = fieldLine(lines[i]);
    if (!f) continue;
    const valueNoComment = stripComments(f.value).trim();
    let got = valuesIn(valueNoComment);
    // an option list under the field: indented items or checkboxes without a colon, until an empty line or the next field
    const opts: string[] = [];
    for (let j = i + 1; j < lines.length && lines[j].trim(); j++) {
      if (fieldLine(lines[j]) && !/^\s{2,}/.test(lines[j])) break;
      const o = /^\s*(?:[-*+]\s+)?(?:\[[ xX]\]\s+)?([^:<>\n]{1,40})$/.exec(stripComments(lines[j]));
      if (o && (/^\s{2,}/.test(lines[j]) || /\[[ xX]\]/.test(lines[j]))) opts.push(cleanValue(o[1]));
      else if (!/^\s*<!--/.test(lines[j])) break;
    }
    if (opts.length >= 2) got = { allowed: uniq([...got.allowed, ...opts]), free: got.free, hint: got.hint };
    // a comment on the line, or a comment in the section that names the field
    if (!got.allowed.length) {
      const own = commentsOf(f.value);
      const named = allComments.filter((c) => c.toLowerCase().includes(f.name.toLowerCase()));
      for (const c of [...own, ...named]) {
        const v = valuesIn(c.replace(new RegExp(`^.*?${escapeRe(f.name)}\\s*[:\\-]?\\s*`, "i"), ""));
        if (v.allowed.length >= 2 || (v.allowed.length && v.free)) {
          got = { allowed: v.allowed, free: got.free || v.free, hint: got.hint ?? v.hint };
          break;
        }
        if (!got.hint && v.hint) got = { ...got, free: true, hint: v.hint };
      }
    }
    fields.push({ name: f.name, key: f.key, allowed: got.allowed, free: got.free || !got.allowed.length, ...(got.hint ? { hint: got.hint } : {}), ...(got.allowed.length ? { source: "template" } : {}) });
  }
  return { heading, required: block || /\b(required|verplicht|mandatory)\b/i.test(heading), fields };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Every section of a template that has fields (a plain prose section has none). */
export function templateSpecs(template: string, blockHeadings: string[] = []): SectionSpec[] {
  return parseSections(template)
    .sections.filter((s) => !codeKindOf(s.heading))
    .map((s) => parseTemplateSection(s.heading, s.body, blockHeadings.some((b) => headingsMatch(b, s.heading))))
    .filter((s) => s.fields.length);
}

/**
 * The allowed values a PR-validation script (pipeline YAML, PowerShell, Python, JS) checks for a field: a list literal
 * (`@('feature','bugfix')`, `["feature", "bugfix"]`), the values of a map (`{"fixed": "Fixed", ...}`) or a regex alternation
 * (`(feature|bugfix)`) close below the line that names the field. A list that names fields (`("release_summary", "impact")`,
 * `others` are the template's other field names) is no list of values. Undefined when the file says nothing clear about it.
 */
export function rulesIn(text: string, field: string, others: string[] = []): string[] | undefined {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const name = field.toLowerCase();
  const nameRe = new RegExp(escapeRe(name).replace(/\s+/g, "[\\s_-]*"), "i");
  const key = (v: string) => v.toLowerCase().replace(/[\s_-]+/g, "_");
  const fieldKeys = new Set([field, ...others].map(key));
  const names = (vals: string[]) => vals.some((v) => fieldKeys.has(key(v)));
  for (let i = 0; i < lines.length; i++) {
    if (!nameRe.test(lines[i])) continue;
    const win = lines.slice(i, i + 8).join("\n");
    const map = /\{([^{}]*)\}?/.exec(win.slice(win.search(nameRe)));
    const pairs = map ? [...map[1].matchAll(/["']([^"'\n]{1,40})["']\s*:\s*["']([^"'\n]{1,40})["']/g)] : [];
    if (pairs.length >= 2 && !names(pairs.flatMap((m) => [m[1], m[2]]))) {
      const vals = uniq(pairs.map((m) => m[2].trim()));
      if (vals.length >= 2) return vals;
    }
    const lit = /[[(]\s*((?:["'][^"'\n]{1,40}["']\s*,\s*)+["'][^"'\n]{1,40}["'])\s*,?\s*[\])]/.exec(win);
    if (lit) {
      const all = [...lit[1].matchAll(/["']([^"'\n]{1,40})["']/g)].map((m) => m[1].trim());
      // `("Change type", "Added", "added")` in a test, `("release_summary", "impact", ...)`: names, or one value twice
      const vals = uniq(all.filter((v) => !nameRe.test(v)));
      if (vals.length >= 2 && !names(all.filter((v) => !nameRe.test(v)))) return vals;
    }
    const after = win.slice(win.search(nameRe) + name.length);
    const alt = /\((?:\?:|\?i\))?\s*([A-Za-z][\w .-]{0,30}(?:\s*\|\s*[A-Za-z][\w .-]{0,30})+)\s*\)/.exec(after);
    if (alt) {
      const vals = alt[1].split("|").map((v) => v.trim()).filter((v) => v && !nameRe.test(v) && !/[\\^$]/.test(v));
      if (vals.length >= 2) return uniq(vals);
    }
  }
  return undefined;
}

/** The validation rules win: they are what the pipeline really checks. Said in `source`. */
export function withRules(specs: SectionSpec[], files: { path: string; text: string }[]): SectionSpec[] {
  return specs.map((s) => ({
    ...s,
    fields: s.fields.map((f) => {
      for (const file of files) {
        const vals = rulesIn(file.text, f.name, specs.flatMap((x) => x.fields.map((y) => y.name)).filter((n) => n !== f.name));
        if (!vals) continue;
        const keepNone = f.allowed.filter((a) => /^(none|geen|n\.?v\.?t\.?|n\/a)$/i.test(a) && !vals.some((v) => v.toLowerCase() === a.toLowerCase()));
        // a field the template left free (no list) is fixed by the validation; `None|<...>` stays free
        return { ...f, allowed: uniq([...vals, ...keepNone]), free: f.allowed.length ? f.free : false, source: f.source ? `template + ${file.path}` : file.path };
      }
      return f;
    }),
  }));
}

// ---- the values in a PR ------------------------------------------------------

/** The value a field has in a description section ("" when empty or still the template's placeholder). */
export function currentValue(sectionBody: string, field: FieldSpec, emptyText?: string): string {
  for (const line of sectionBody.split("\n")) {
    const f = fieldLine(line);
    if (!f || fieldNorm(f.name) !== fieldNorm(field.name)) continue;
    const v = stripComments(f.value).trim();
    return isPlaceholder(v, emptyText) ? "" : v;
  }
  return "";
}

const isPlaceholder = (v: string, emptyText?: string) =>
  !v || v === "-" || /^<[^>]*>$/.test(v) || /\|\s*<[^>]*>/.test(v) || /^<[^>]*\|/.test(v) || (!!emptyText && v.toLowerCase() === emptyText.toLowerCase()) || /^n\.?v\.?t\.?$/i.test(v);

// ---- suggestions ----------------------------------------------------------------

type Cls = "feature" | "fix" | "docs" | "tech";
const CLASS_OF: [Cls, RegExp][] = [
  ["feature", /^(feat|feature|features|new|nieuw|new feature|enhancement|improvement|verbetering|functionaliteit|functional|functioneel|story|user story|change|wijziging)$/i],
  ["fix", /^(fix|fixes|bugfix|bug|bug fix|hotfix|defect|herstel|correctie|patch)$/i],
  ["docs", /^(docs?|documentation|documentatie)$/i],
  ["tech", /^(chore|refactor|refactoring|ci|cicd|ci\/cd|build|test|tests|tech|technical|technisch|tech debt|maintenance|onderhoud|infra|infrastructure|config|configuration|configuratie|perf|performance|style|dependencies|deps)$/i],
];
export const classOfValue = (v: string): Cls | undefined => CLASS_OF.find(([, re]) => re.test(v.trim()) || re.test(v.trim().split(/[\s/_-]+/)[0]))?.[0];
const COMMIT_CLASS: Record<string, Cls> = { feat: "feature", feature: "feature", fix: "fix", bugfix: "fix", hotfix: "fix", docs: "docs", doc: "docs", chore: "tech", refactor: "tech", ci: "tech", build: "tech", test: "tech", perf: "tech", style: "tech" };
const isDocFile = (f: string) => /\.(md|mdx|rst|txt|adoc)$/i.test(f) || /^docs?\//i.test(f);

export const kindOfField = (name: string): "type" | "summary" | "impact" | "actions" | "story" | undefined => {
  const n = name.toLowerCase();
  if (/(change|wijziging|release)\s*-?\s*(type|soort|categor)|^(type|soort|categor(y|ie))\b|wijzigingstype|type\s+(of\s+)?(change|wijziging)/.test(n)) return "type";
  if (userActionValues(`## x\n- ${name}: x`).length) return "actions";
  if (/(summary|samenvatting|release ?notes?|omschrijving|description|beschrijving)/.test(n)) return "summary";
  if (/(impact|gedrag|behaviou?r|effect|gevolg)/.test(n)) return "impact";
  if (/(work ?item|werk ?item|story|ticket|issue)/.test(n)) return "story";
  return undefined;
};

/** The first sentence of the PR's summary (its first prose section that is no code section and no field block). */
export function summarySentence(description: string, skip: string[], second = false): string | undefined {
  for (const s of parseSections(description).sections) {
    if (codeKindOf(s.heading) || skip.some((h) => headingsMatch(h, s.heading))) continue;
    const text = stripComments(s.body).split(LAST_MARK).join("").replace(/^\s*[-*+]\s+/gm, "").replace(/[*_`#>]/g, "").replace(/\s+/g, " ").trim();
    if (!text || isNothing(text) || /^(not run yet|nog niet uitgevoerd)/i.test(text) || text.includes("|")) continue;
    const first = firstSentence(text);
    // the second sentence usually says what it means for the user ("Support finds ... without ..."): the impact
    if (second) return text.slice(first.length).trim() ? firstSentence(text.slice(first.length).trim()) : undefined;
    return first;
  }
  return undefined;
}

const firstSentence = (t: string) => {
  const m = /^(.{12,220}?[.!?])(\s|$)/.exec(t);
  const s = (m ? m[1] : t).trim();
  return s.length > 220 ? s.slice(0, 217).trimEnd() + "..." : s;
};

const stripConventional = (s: string) => s.replace(/^\w+(\([^)]*\))?!?:\s*/, "").trim();
const sentence = (s: string) => {
  const t = s.trim();
  return t ? t[0].toUpperCase() + t.slice(1) + (/[.!?]$/.test(t) ? "" : ".") : t;
};
const pickAllowed = (field: FieldSpec, wanted: string): string | undefined => field.allowed.find((a) => a.toLowerCase() === wanted.toLowerCase());
const noneValue = (field: FieldSpec, nl: boolean): string | undefined =>
  field.allowed.find((a) => /^(none|geen|n\.?v\.?t\.?|n\/a|nothing|niets)$/i.test(a)) ?? (field.free || !field.allowed.length ? (nl ? "Geen" : "None") : undefined);

/** One value per field: the most likely one, why in a few words, and the other allowed values. Undefined: nothing to go on. */
export function suggest(field: FieldSpec, facts: Facts, skipSections: string[] = []): Suggestion | undefined {
  const others = (v: string) => field.allowed.filter((a) => a.toLowerCase() !== v.toLowerCase()).slice(0, 4);
  const kind = kindOfField(field.name);
  const devOnly = facts.files.length > 0 && facts.files.every(isDevOnlyFile);
  if (kind === "type") {
    const score: Record<Cls, number> = { feature: 0, fix: 0, docs: 0, tech: 0 };
    const why: Record<Cls, string[]> = { feature: [], fix: [], docs: [], tech: [] };
    const prefix = /^([a-z]+)\//i.exec(facts.branch)?.[1]?.toLowerCase();
    const pc = prefix ? COMMIT_CLASS[prefix] ?? (prefix === "bug" ? "fix" : prefix === "tech" ? "tech" : undefined) : undefined;
    if (pc) (score[pc] += 2), why[pc].push(`branch ${facts.branch}`);
    const said = facts.kind ? COMMIT_CLASS[facts.kind.toLowerCase()] : undefined;
    if (said) (score[said] += 3), why[said].push(`the change is a ${facts.kind}`);
    const counts: Partial<Record<Cls, number>> = {};
    for (const c of facts.commits) {
      const t = /^(\w+)(\([^)]*\))?!?:/.exec(c)?.[1]?.toLowerCase();
      const cl = t ? COMMIT_CLASS[t] : undefined;
      if (cl) counts[cl] = (counts[cl] ?? 0) + 1;
    }
    for (const [cl, n] of Object.entries(counts) as [Cls, number][]) (score[cl] += n), why[cl].push(`${n} of ${facts.commits.length} commit(s) ${cl === "feature" ? "feat" : cl === "tech" ? "chore/refactor/ci/test" : cl}:`);
    if (facts.files.length && facts.files.every(isDocFile)) (score.docs += 3), why.docs.push("only documentation changed");
    else if (devOnly) (score.tech += 3), why.tech.push("only CI, tests or tooling changed");
    if (facts.storyTitle && /\b(bug|fout|defect|error|herstel|fix)\b/i.test(facts.storyTitle)) (score.fix += 1), why.fix.push("the story title names a bug");
    const ranked = (Object.keys(score) as Cls[]).filter((c) => score[c] > 0).sort((a, b) => score[b] - score[a]);
    const valueFor = (c: Cls) => (field.allowed.length ? field.allowed.find((a) => classOfValue(a) === c) : c);
    for (const c of ranked) {
      const v = valueFor(c);
      if (v) return { value: v, why: why[c].join(", "), alternatives: others(v) };
    }
    if (!field.allowed.length) return undefined;
    const fallback = field.allowed.find((a) => classOfValue(a) === "feature") ?? field.allowed[0];
    return { value: fallback, why: "no clear signal in the branch, commits or files; the most common value", alternatives: others(fallback) };
  }
  if (kind === "actions") {
    const elsewhere = userActionValues(facts.description).filter((v) => fieldNorm(v.key) !== fieldNorm(field.name) && !isNothing(v.value, facts.emptyText));
    if (devOnly || !elsewhere.length) {
      const v = noneValue(field, facts.nl);
      if (!v) return undefined;
      return { value: v, why: devOnly ? "only CI, tests or tooling changed: nothing for the users to do" : "the PR and the story name nothing users must do", alternatives: field.free ? [facts.nl ? "<wat gebruikers moeten doen>" : "<what users must do>"] : others(v) };
    }
    const v = elsewhere[0].value.replace(/\s+/g, " ").trim();
    return field.allowed.length && !field.free && !pickAllowed(field, v) ? undefined : { value: v, why: `from the PR's ${elsewhere[0].key}`, alternatives: noneValue(field, facts.nl) ? [noneValue(field, facts.nl)!] : [] };
  }
  if (kind === "story") {
    if (!facts.storyId) return undefined;
    return { value: `AB#${facts.storyId}`, why: "the story of the branch", alternatives: [] };
  }
  if (field.allowed.length && !field.free) {
    if (field.allowed.length === 1) return { value: field.allowed[0], why: "the only allowed value", alternatives: [] };
    return undefined;
  }
  if (kind === "summary") {
    const s = summarySentence(facts.description, skipSections);
    if (s) return { value: s, why: "the first sentence of the PR summary", alternatives: [] };
    if (facts.storyTitle) return { value: sentence(facts.storyTitle), why: "the story title", alternatives: [] };
    const c = facts.commits[0] ? stripConventional(facts.commits[0]) : facts.prTitle;
    return c ? { value: sentence(c), why: facts.commits[0] ? "the first commit" : "the PR title", alternatives: [] } : undefined;
  }
  if (kind === "impact") {
    if (devOnly) return { value: facts.nl ? "Geen gedragswijziging voor gebruikers; alleen CI, tests of tooling." : "No behaviour change for users; only CI, tests or tooling.", why: "only CI, tests or tooling changed", alternatives: [] };
    const own = parseSections(facts.description).sections.find((s) => /impact|gedrag|behaviou?r|wat verandert|what changes|gevolgen/i.test(s.heading) && !skipSections.some((h) => headingsMatch(h, s.heading)));
    const t = own ? stripComments(own.body).replace(/\s+/g, " ").trim() : "";
    if (t && !isNothing(t, facts.emptyText)) return { value: firstSentence(t), why: `from the PR's ${own!.heading}`, alternatives: [] };
    const two = summarySentence(facts.description, skipSections, true);
    if (two) return { value: two, why: "the second sentence of the PR summary", alternatives: [] };
    const s = summarySentence(facts.description, skipSections) ?? (facts.storyTitle ? sentence(facts.storyTitle) : undefined);
    return s ? { value: s, why: "the PR summary (no separate impact text): check it says what users notice", alternatives: [] } : undefined;
  }
  return undefined;
}

// ---- filling ------------------------------------------------------------------------

export interface FieldResult {
  section: string;
  field: string;
  before: string;
  after?: string;
  why?: string;
  alternatives?: string[];
  allowed: string[];
  free: boolean;
  source?: string;
}

/**
 * The new description: each empty field of the given sections filled with its suggestion (or the value the user set with
 * --set), the rest untouched. A value outside a fixed list is refused, never written.
 */
export function fillDescription(
  description: string,
  specs: SectionSpec[],
  facts: Facts,
  o: { set?: Record<string, string>; overwrite?: boolean } = {},
): { description: string; results: FieldResult[] } {
  let out = description;
  const results: FieldResult[] = [];
  const setFor = (name: string) => Object.entries(o.set ?? {}).find(([k]) => fieldNorm(k) === fieldNorm(name))?.[1];
  const skip = specs.map((s) => s.heading);
  for (const spec of specs) {
    const sec = parseSections(out).sections.find((s) => normHeading(s.heading) === normHeading(spec.heading)) ?? parseSections(out).sections.find((s) => headingsMatch(s.heading, spec.heading));
    const body = sec ? sec.body.split(LAST_MARK).join("").trim() : "";
    const lines = body ? body.split("\n") : [];
    const hasFieldLines = lines.some((l) => fieldLine(l) && spec.fields.some((f) => fieldNorm(f.name) === fieldNorm(fieldLine(l)!.name)));
    const newLines: string[] = hasFieldLines ? [...lines] : spec.fields.map((f) => `${f.key} `);
    let changed = !hasFieldLines;
    for (const f of spec.fields) {
      const before = currentValue(body, f, facts.emptyText);
      const given = setFor(f.name);
      const r: FieldResult = { section: spec.heading, field: f.name, before, allowed: f.allowed, free: f.free, ...(f.source ? { source: f.source } : {}) };
      let value: string | undefined;
      if (given !== undefined) {
        const ok = !f.allowed.length || f.free || f.allowed.some((a) => a.toLowerCase() === given.trim().toLowerCase());
        if (!ok) throw new Error(`"${given}" is not allowed for ${f.name}; allowed: ${f.allowed.join(", ")}`);
        value = pickAllowed(f, given.trim()) ?? given.trim();
        r.why = "set by you";
      } else if (!before || o.overwrite) {
        const s = suggest(f, { ...facts, description: out }, skip);
        if (s) (value = s.value), (r.why = s.why), (r.alternatives = s.alternatives);
      }
      if (value !== undefined && value !== before) {
        const idx = newLines.findIndex((l) => fieldLine(l) && fieldNorm(fieldLine(l)!.name) === fieldNorm(f.name));
        const comment = idx >= 0 ? (fieldLine(newLines[idx])!.value.match(/<!--[\s\S]*?-->/g) ?? []).join(" ") : "";
        const line = `${idx >= 0 ? fieldLine(newLines[idx])!.key : f.key} ${value}${comment ? ` ${comment}` : ""}`;
        if (idx >= 0) newLines[idx] = line;
        else newLines.push(line);
        // the option list under a filled field goes: the value says it now
        if (idx >= 0) while (newLines[idx + 1] !== undefined && /^\s{2,}(?:[-*+]\s+)?[^:]{1,40}$/.test(newLines[idx + 1]) && !fieldLine(newLines[idx + 1])) newLines.splice(idx + 1, 1);
        r.after = value;
        changed = true;
      }
      results.push(r);
    }
    if (changed) out = editSection(out, sec?.heading ?? spec.heading, { replace: newLines.map((l) => l.replace(/\s+$/, "")).join("\n") });
  }
  return { description: out, results };
}

/** The sections a description still has to fill: a required one (or the branch template's block) with an empty field. */
export function sectionsToFill(description: string, specs: SectionSpec[], emptyText?: string, only?: string): SectionSpec[] {
  const secs = parseSections(description).sections;
  return specs.filter((spec) => {
    if (only) return headingsMatch(only, spec.heading) || normHeading(only) === normHeading(spec.heading);
    const sec = secs.find((s) => headingsMatch(s.heading, spec.heading));
    const body = sec ? sec.body.split(LAST_MARK).join("") : "";
    return spec.fields.some((f) => !currentValue(body, f, emptyText)) && (spec.required || (!!sec && spec.fields.some((f) => f.allowed.length > 0)));
  });
}

/** "Change type: (empty) -> feature (branch feature/x; or: bugfix, chore)" per field, for the answer. */
export function resultLines(results: FieldResult[]): string[] {
  return results.map((r) => {
    const from = r.before ? r.before : "(empty)";
    if (r.after === undefined) {
      const opts = r.allowed.length ? `allowed: ${r.allowed.join(" | ")}${r.free ? " | <text>" : ""}` : "free text";
      return r.before ? `  ${r.field}: ${r.before} (kept)` : `  ${r.field}: still empty, no value to derive (${opts}); set it with --set "${r.field}=<value>"`;
    }
    const alt = r.alternatives?.length ? `; or: ${r.alternatives.join(", ")}` : "";
    return `  ${r.field}: ${from} -> ${r.after}${r.why ? ` (${r.why}${alt})` : ""}`;
  });
}
