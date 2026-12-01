import { getPr, type AdoClient } from "./ado.js";
import { teamLanguage } from "./language.js";
import { repoClient, type Ctx } from "./context.js";
import { AihubError } from "./errors.js";
import { fallbackKindOf, editSection, overflowTitle, parseSections, splitOverflow } from "./templates.js";
import { resolvePr } from "./pr.js";
import { getThreads } from "./comments.js";
import { shellSafeText } from "./prNoise.js";
import { loadTeam, readUtf8 } from "./team.js";

/**
 * The "gold standard" PR helpers: a detail comment as a CLOSED thread linked from a section (`aihub pr comment`), and an honest
 * row in the PR test table from a real run (`aihub pr tests add`).
 */

// ---- pr copy ---------------------------------------------------------------------------------------------------------------

/**
 * `aihub pr copy --from A --to B`: the work moved to a new PR (a new branch or set). B gets A's description (shortened, the
 * rest in one closed comment, as `pr update`) and every comment thread of A, also the resolved ones, as they are: the first
 * comment starts the thread, the others are its replies, with the thread's status. Copying again adds only what is new (a
 * thread whose first comment B has already).
 */
export async function prCopy(ctx: Ctx, o: { from: string; to: string; json?: boolean }): Promise<string> {
  const { root, client } = repoClient(ctx);
  const from = await resolvePr(ctx, client, root, o.from);
  const to = await resolvePr(ctx, client, root, o.to);
  if (from.pullRequestId === to.pullRequestId) throw new AihubError("--from and --to are the same pull request");
  const lang = teamLanguage(loadTeam(root), undefined, from.description ?? "");
  const fit = splitOverflow(from.description ?? "", lang);
  await client.patch(`${client.repoPath()}/pullrequests/${to.pullRequestId}`, { description: fit.description });
  const overflow = fit.overflow ? await postOverflow(client, to.pullRequestId, fit.overflow, lang) : undefined;
  const path = (id: number) => `${client.repoPath()}/pullrequests/${id}/threads`;
  const have = new Set((await client.list<{ comments?: { content?: string }[] }>(path(to.pullRequestId)).catch(() => [])).map((t) => (t.comments?.[0]?.content ?? "").trim()));
  const own = `**${overflowTitle(lang)}**`;
  let copied = 0;
  let skipped = 0;
  for (const t of await getThreads(client, from.pullRequestId, undefined, true)) {
    const [first, ...replies] = t.comments;
    if (!first) continue;
    // aihub's own overflow comment: skipped only when the description above was split again here (then it has a new one);
    // otherwise it holds the rest of the shortened description and goes along
    if (overflow && first.text.startsWith(own)) continue;
    if (have.has(first.text)) {
      skipped++;
      continue;
    }
    const thread = await client.post<{ id: number }>(path(to.pullRequestId), { comments: [{ parentCommentId: 0, content: first.text, commentType: 1 }], status: t.status || "active" });
    for (const r of replies) await client.post(`${path(to.pullRequestId)}/${thread.id}/comments`, { parentCommentId: 1, content: r.text, commentType: 1 });
    copied++;
  }
  const url = client.prUrl(to.pullRequestId);
  if (o.json) return JSON.stringify({ from: from.pullRequestId, to: to.pullRequestId, url, threads: copied, alreadyThere: skipped, ...(overflow ? { overflow } : {}) });
  return `PR !${to.pullRequestId} has the description of PR !${from.pullRequestId} and ${copied} comment thread(s)${skipped ? ` (${skipped} were there already)` : ""}: ${url}${overflow ? `; the description was over 4000 characters, the rest is in a PR comment: ${overflow}` : ""}`;
}

// ---- pr comment --------------------------------------------------------------------------------------------------------

export interface CommentOpts {
  pr?: string;
  title?: string;
  text?: string;
  bodyFile?: string;
  closed?: boolean;
  linkSection?: string;
  json?: boolean;
}

export const threadUrl = (prUrl: string, threadId: number): string => `${prUrl}?_a=overview&discussionId=${threadId}`;

/** What did not fit in the description (templates.ts splitOverflow) as one closed PR comment; a later call replaces it, never a second one. */
export async function postOverflow(client: AdoClient, prId: number, overflow: string, lang?: string): Promise<string> {
  const head = `**${overflowTitle(lang)}**`;
  const content = `${head}\n\n${overflow}`;
  const path = `${client.repoPath()}/pullrequests/${prId}/threads`;
  const threads = await client.list<{ id: number; comments?: { id: number; content?: string }[] }>(path).catch(() => []);
  const old = threads.find((t) => t.comments?.[0]?.content?.startsWith(head));
  if (old) {
    await client.patch(`${path}/${old.id}/comments/${old.comments![0].id}`, { content });
    return threadUrl(client.prUrl(prId), old.id);
  }
  const thread = await client.post<{ id: number }>(path, { comments: [{ parentCommentId: 0, content, commentType: 1 }], status: "closed" });
  return threadUrl(client.prUrl(prId), thread.id);
}

export async function prComment(ctx: Ctx, o: CommentOpts): Promise<string> {
  if (!o.title?.trim()) throw new AihubError('aihub pr comment needs --title "<what the detail is about>"');
  const body = o.bodyFile ? readUtf8(o.bodyFile) : (o.text ?? "");
  if (!body.trim()) throw new AihubError("aihub pr comment needs --text <markdown> or --body-file <file>");
  const { root, client } = repoClient(ctx);
  const pr = await resolvePr(ctx, client, root, o.pr);
  const id = pr.pullRequestId;
  const thread = await client.post<{ id: number }>(`${client.repoPath()}/pullrequests/${id}/threads`, {
    comments: [{ parentCommentId: 0, content: `**${o.title.trim()}**\n\n${body.trim()}`, commentType: 1 }],
    status: o.closed ? "closed" : "active",
  });
  const url = threadUrl(client.prUrl(id), thread.id);
  let linked: string | undefined;
  if (o.linkSection) {
    const description = editSection(pr.description ?? "", o.linkSection, { append: `Details: [${o.title.trim()}](${url})` });
    await client.patch(`${client.repoPath()}/pullrequests/${id}`, { description });
    linked = o.linkSection;
  }
  return o.json
    ? JSON.stringify({ pr: id, threadId: thread.id, status: o.closed ? "closed" : "active", url, linkedSection: linked })
    : `PR !${id}: ${o.closed ? "closed " : ""}thread ${thread.id} posted: ${url}${linked ? `\nlinked from the '${linked}' section` : ""}`;
}

// ---- pr tests add ---------------------------------------------------------------------------------------------------------

export type Outcome = "pass" | "fail" | "partial";

export interface Evidence {
  name: string;
  result: Outcome;
  link: string;
  durationMs?: number;
  /** short extra, e.g. "12/12 tests" */
  detail?: string;
  /** what the test checked, e.g. "rows of gold.orders for 2026-11-27, column customer_id not empty" */
  checked?: string;
  /** what should come out */
  expected?: string;
  /** what really came out: numbers, values, deviations */
  actual?: string;
  /** the acceptance criterion this proves (number or short text) */
  criterion?: string;
  /** link to the closed detail comment (query and outcome) */
  details?: string;
}

const WORDS: Record<string, Record<Outcome, string>> = {
  en: { pass: "pass", fail: "fail", partial: "partial" },
  nl: { pass: "geslaagd", fail: "mislukt", partial: "deels geslaagd" },
};

export function duration(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "-";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

const cell = (s: string): string => s.replace(/\|/g, "\\|").replace(/\n/g, " ").trim();
const rowCells = (line: string): string[] => line.trim().replace(/^\|/, "").replace(/\|$/, "").split(/(?<!\\)\|/).map((c) => c.trim());
const isSeparator = (line: string): boolean => /^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?$/.test(line.trim());
const isPlaceholderRow = (cells: string[]): boolean => cells.every((c) => c === "" || /^-+$/.test(c) || /^<[^>]*>$/.test(c));

type Role = "name" | "result" | "link" | "duration" | "checked" | "expected" | "actual" | "other";

/** Which column of a header holds what; unknown headers are filled with "-". */
function columnRole(h: string): Role {
  const t = h.toLowerCase();
  if (/gecontroleerd|checked|controle/.test(t)) return "checked";
  if (/verwacht|expected/.test(t)) return "expected";
  if (/werkelijk|actual/.test(t)) return "actual";
  if (/duur|duration|tijd|time/.test(t)) return "duration";
  if (/link|bewijs|evidence|url|run/.test(t)) return "link";
  if (/result|resultaat|status|uitkomst|outcome/.test(t)) return "result";
  if (/test|naam|name|scenario|check/.test(t)) return "name";
  return "other";
}

const NOT_RUN = /^(not run( yet)?|nog niet uitgevoerd)\.?$/i;

/** The columns of the "Functionele tests" table of the PR gold standard. */
export const GOLD_HEADER: Record<"nl" | "en", string[]> = {
  nl: ["Test", "Wat gecontroleerd", "Verwacht", "Werkelijk", "Bewijs"],
  en: ["Test", "What was checked", "Expected", "Actual", "Evidence"],
};

/**
 * Adds (or refreshes, matched by link) one row with what was checked and the real outcome to the test table: the gold-standard
 * columns (test · what was checked · expected · actual · evidence). An older table of the PR gets the missing columns ("-" in its
 * rows); a template placeholder row goes. The table lives in the team's test section, else a new "Tests" section.
 */
export function addResultRow(description: string, ev: Evidence, lang: string | undefined): { description: string; heading: string; replaced: boolean } {
  const L = lang === "nl" ? "nl" : "en";
  const w = WORDS[L];
  const parsed = parseSections(description);
  const sec = parsed.sections.find((s) => fallbackKindOf(s.heading) === "tests") ?? parsed.sections.find((s) => /test|validatie|verification|verificatie/i.test(s.heading));
  const heading = sec?.heading ?? "Tests";
  const lines = (sec?.body ?? "").split("\n");
  const first = lines.findIndex((line, index) => line.trim().startsWith("|") && isSeparator(lines[index + 1] ?? ""));
  let last = first;
  if (first >= 0) while (last + 1 < lines.length && lines[last + 1].trim().startsWith("|")) last++;
  const oldHeader = first >= 0 ? rowCells(lines[first]) : [];
  const oldRoles = oldHeader.map(columnRole);
  // the gold columns, keeping the names the PR already uses for the roles it has
  const want: Role[] = ["name", "checked", "expected", "actual", "link"];
  const header = want.map((r, i) => (oldRoles.includes(r) ? oldHeader[oldRoles.indexOf(r)] : GOLD_HEADER[L][i]));
  const outcome = ev.result === "pass" ? "" : ` (${w[ev.result]})`;
  const evidence = [`[${L === "nl" ? "run" : "run"}](${ev.link})`, ev.details ? `[details](${ev.details})` : "", ev.durationMs !== undefined ? duration(ev.durationMs) : ""].filter(Boolean).join(" · ");
  const checked = `${ev.checked ?? "-"}${ev.criterion ? ` (${L === "nl" ? "criterium" : "criterion"} ${ev.criterion})` : ""}`;
  const row = `| ${[cell(ev.name), cell(checked), cell(ev.expected ?? "-"), cell(`${ev.actual ?? (ev.detail ?? w[ev.result])}${ev.actual ? outcome : ""}`), evidence].join(" | ")} |`;
  // the rows of an older table, moved into the gold columns
  const old = first >= 0 ? lines.slice(first + 2, last + 1) : [];
  let replaced = false;
  const rows: string[] = [];
  for (const l of old) {
    const cells = rowCells(l);
    if (isPlaceholderRow(cells)) continue;
    if (l.includes(`](${ev.link})`)) {
      rows.push(row);
      replaced = true;
      continue;
    }
    const by = (r: Role) => (oldRoles.includes(r) ? cells[oldRoles.indexOf(r)] ?? "-" : "-");
    const actual = by("actual") !== "-" ? by("actual") : by("result");
    rows.push(`| ${[by("name"), by("checked"), by("expected"), actual, by("link")].join(" | ")} |`);
  }
  if (!replaced) rows.push(row);
  const table = [`| ${header.join(" | ")} |`, `|${header.map(() => "---").join("|")}|`, ...rows];
  const before = (first >= 0 ? lines.slice(0, first) : lines).filter((l) => !NOT_RUN.test(l.trim()));
  const after = first >= 0 ? lines.slice(last + 1) : [];
  const body = [...before, ...(before.some((l) => l.trim()) ? [""] : []), ...table, ...after].join("\n").trim();
  return { description: editSection(description, heading, { replace: body }), heading, replaced };
}

/** Adds (or refreshes, matched by link) one evidence row in the test table of the description; creates the table when there is none. */
export function addTestRow(description: string, ev: Evidence, lang: string | undefined): { description: string; heading: string; replaced: boolean } {
  if (ev.checked || ev.actual) return addResultRow(description, ev, lang);
  const w = WORDS[lang === "nl" ? "nl" : "en"];
  const nl = lang === "nl";
  const parsed = parseSections(description);
  // "Tests", "Testen", "Functionele tests", "Validatie": the first section about testing
  const sec = parsed.sections.find((s) => fallbackKindOf(s.heading) === "tests") ?? parsed.sections.find((s) => /test|validatie|verification|verificatie/i.test(s.heading));
  const heading = sec?.heading ?? "Tests";
  const result = `${w[ev.result]}${ev.detail ? ` (${ev.detail})` : ""}`;
  const body = sec?.body ?? "";
  const lines = body.split("\n");
  const first = lines.findIndex((line, index) => {
    if (!line.trim().startsWith("|") || !isSeparator(lines[index + 1] ?? "")) return false;
    const roles = rowCells(line).map(columnRole);
    return roles.includes("result") && (roles.includes("name") || roles.includes("link"));
  });
  const linkText = `[${cell(ev.name)}](${ev.link})`;

  if (first < 0) {
    const kept = body.replace(/^\s*(?:not run(?: yet)?|nog niet uitgevoerd)\.?\s*$/i, "").trimEnd();
    const table = [`| Test | ${nl ? "Resultaat" : "Result"} | ${nl ? "Duur" : "Duration"} |`, "|---|---|---|", `| ${linkText} | ${cell(result)} | ${duration(ev.durationMs)} |`];
    return { description: editSection(description, heading, { replace: [...(kept ? [kept, ""] : []), ...table].join("\n") }), heading, replaced: false };
  }
  let last = first;
  while (last + 1 < lines.length && lines[last + 1].trim().startsWith("|")) last++;
  const tableLines = lines.slice(first, last + 1);
  const header = rowCells(tableLines[0]);
  const roles = header.map(columnRole);
  const hasLinkCol = roles.includes("link");
  const make = (): string => {
    const cells = roles.map((r) => (r === "name" ? (hasLinkCol ? cell(ev.name) : linkText) : r === "result" ? cell(result) : r === "link" ? `[run](${ev.link})` : r === "duration" ? duration(ev.durationMs) : "-"));
    if (!roles.includes("name")) cells[0] = linkText;
    return `| ${cells.join(" | ")} |`;
  };
  const body2 = tableLines.slice(isSeparator(tableLines[1] ?? "") ? 2 : 1);
  let replaced = false;
  const out = [tableLines[0], ...(isSeparator(tableLines[1] ?? "") ? [tableLines[1]] : [`|${header.map(() => "---").join("|")}|`])];
  for (const l of body2) {
    const cells = rowCells(l);
    if (isPlaceholderRow(cells)) continue; // the template's "<test that was really run>" row or a bare "-" row
    if (l.includes(`](${ev.link})`)) {
      out.push(make());
      replaced = true;
    } else out.push(l);
  }
  if (!replaced) out.push(make());
  const before = lines.slice(0, first).filter((l) => !NOT_RUN.test(l.trim()));
  const after = lines.slice(last + 1);
  return { description: editSection(description, heading, { replace: [...before, ...out, ...after].join("\n").trim() }), heading, replaced };
}

// ---- evidence sources --------------------------------------------------------------------------------------------------------

export async function evidenceFromBuild(client: AdoClient, id: number, label: string): Promise<Evidence> {
  const b = await client.get<{ id: number; buildNumber?: string; status?: string; result?: string; startTime?: string; finishTime?: string; definition?: { name?: string }; _links?: { web?: { href?: string } } }>(`build/builds/${id}`);
  if (b.status !== "completed") throw new AihubError(`run ${id} is still ${b.status ?? "unknown"}: only a finished run can be recorded as a test result (aihub pipeline follow --run ${id})`);
  const result: Outcome = b.result === "succeeded" ? "pass" : b.result === "partiallySucceeded" ? "partial" : "fail";
  const url = b._links?.web?.href ?? `${client.remote.orgUrl}/${encodeURIComponent(client.remote.project)}/_build/results?buildId=${id}`;
  const ms = b.startTime && b.finishTime ? Date.parse(b.finishTime) - Date.parse(b.startTime) : undefined;
  let detail: string | undefined;
  try {
    const runs = await client.get<{ value?: { totalTests?: number; passedTests?: number }[] }>("test/runs", { buildUri: `vstfs:///Build/Build/${id}` });
    const total = (runs.value ?? []).reduce((a, r) => a + (r.totalTests ?? 0), 0);
    const passed = (runs.value ?? []).reduce((a, r) => a + (r.passedTests ?? 0), 0);
    if (total > 0) detail = `${passed}/${total} tests`;
  } catch {
    /* no test run data: the build result stands alone */
  }
  return { name: `${label ? `${label} ` : ""}${b.definition?.name ?? "pipeline"} #${b.buildNumber ?? id}`.trim(), result, link: url, durationMs: ms, detail };
}

export async function evidenceFromFabricJob(ctx: Ctx, ref: string): Promise<Evidence> {
  const [wsName, itemName, jobId] = ref.split("/");
  if (!wsName || !itemName || !jobId) throw new AihubError("--from-fabric-job takes <workspace>/<item>/<job id>");
  const { makeClient } = await import("../commands/fabric.js");
  const client = makeClient(ctx, {});
  const ws = (await client.workspaces()).find((w) => w.displayName.toLowerCase() === wsName.toLowerCase() || w.id.toLowerCase() === wsName.toLowerCase());
  if (!ws) throw new AihubError(`workspace '${wsName}' not found`);
  const item = await client.resolveItem(ws.id, itemName);
  const job = await client.jobStatus(ws.id, item.id, jobId);
  const st = String(job.status ?? "").toLowerCase();
  if (!["completed", "failed", "cancelled", "deduped"].includes(st)) throw new AihubError(`job ${jobId} is still ${job.status ?? "unknown"}: only a finished job can be recorded as a test result`);
  const ms = job.startTimeUtc && job.endTimeUtc ? Date.parse(`${job.endTimeUtc.replace(/Z?$/, "Z")}`) - Date.parse(`${job.startTimeUtc.replace(/Z?$/, "Z")}`) : undefined;
  return {
    name: `Fabric ${item.type ?? "job"} ${item.displayName}`,
    result: st === "completed" ? "pass" : "fail",
    link: `https://app.fabric.microsoft.com/groups/${ws.id}/list?experience=data-engineering`,
    durationMs: ms,
    detail: `${ws.displayName}, job ${jobId.slice(0, 8)}${st !== "completed" ? `, ${job.failureReason?.errorCode ?? st}` : ""}`,
  };
}

export interface TestsAddOpts {
  pr?: string;
  fromRun?: string;
  fromRobot?: string;
  fromFabricJob?: string;
  /** a test without a run in Azure DevOps or Fabric: its evidence link (a query result, a screenshot, a report) */
  link?: string;
  /** with --link: pass | fail | partial (default pass) */
  result?: string;
  name?: string;
  /** what the test checked */
  checked?: string;
  expected?: string;
  /** the real outcome: numbers, values, deviations */
  actual?: string;
  criterion?: string;
  /** the query and its outcome: posted as a closed comment, linked from the row */
  detailsFile?: string;
  /** a status and a link without what was checked and what came out (only when the user wants it) */
  asIs?: boolean;
  /** a unit-test or lint row, only when the user asks for it */
  unit?: boolean;
  json?: boolean;
}

/** A test result needs what was checked and what really came out; a status and a link alone are not enough (PR gold standard). */
export const NEEDS_FACTS =
  'a test result says what was checked and what really came out: add --checked "<what>" --actual "<real numbers or values>" (and --expected "<what should>"; --details-file q.md for the query and its outcome). A status and a link alone are not a test result; --as-is only when the user wants that.';

/** A unit-test or lint run: never a row in the PR's test table (only functional tests the team really did), unless --unit. */
export const UNIT_OR_LINT = /\b(pytest|py\.?test|unit ?tests?|unittest|vitest|jest|mocha|ruff|mypy|flake8|pylint|eslint|tsc|lint(ing)?|yamllint|yaml[- ]?valid\w*|black|isort|prettier)\b/i;

export async function prTestsAdd(ctx: Ctx, o: TestsAddOpts): Promise<string> {
  const said = [o.name, o.checked].filter(Boolean).join(" ");
  if (!o.unit && UNIT_OR_LINT.test(said))
    throw new AihubError(
      `"${said.slice(0, 80)}" is a unit-test or lint run: the PR's test table holds only functional tests the team really did (a pipeline or Robot run, a Fabric job, a query or check by hand, with its evidence). Leave it out; no functional test yet: the table says "not run yet". Only when the user asks for this row: --unit.`,
    );
  const given = [o.fromRun, o.fromRobot, o.fromFabricJob, o.link].filter(Boolean);
  if (given.length !== 1) throw new AihubError("pass exactly one of --from-run <build id>, --from-robot <build id>, --from-fabric-job <workspace>/<item>/<job> or --link <url> --name <test>");
  if (o.link && !o.name?.trim()) throw new AihubError("--link needs --name \"<test>\"");
  if (!o.asIs && !(o.checked?.trim() && o.actual?.trim())) throw new AihubError(NEEDS_FACTS);
  // inline text through a PowerShell string: lost backticks are put back or refused before anything is written
  o = { ...o, ...Object.fromEntries((["checked", "expected", "actual"] as const).filter((k) => o[k]).map((k) => [k, shellSafeText(o[k]!, "updated", o.asIs)])) };
  const { root, client } = repoClient(ctx);
  const team = loadTeam(root);
  const pr = await resolvePr(ctx, client, root, o.pr);
  let ev: Evidence;
  if (o.link) {
    const r = (o.result ?? "pass").toLowerCase();
    if (!["pass", "fail", "partial"].includes(r)) throw new AihubError("--result must be pass, fail or partial");
    ev = { name: o.name!.trim(), result: r as Outcome, link: o.link.trim() };
  } else if (o.fromFabricJob) ev = await evidenceFromFabricJob(ctx, o.fromFabricJob);
  else {
    const id = Number(o.fromRun ?? o.fromRobot);
    if (!Number.isInteger(id) || id <= 0) throw new AihubError("the run id must be a number (see aihub pipeline runs)");
    ev = await evidenceFromBuild(client, id, o.fromRobot ? "Robot" : "");
  }
  if (o.name) ev.name = o.name;
  if (o.checked?.trim()) ev.checked = o.checked.trim();
  if (o.expected?.trim()) ev.expected = o.expected.trim();
  if (o.actual?.trim()) ev.actual = o.actual.trim();
  if (o.criterion?.trim()) ev.criterion = o.criterion.trim();
  // the detail (query and outcome) as a closed thread; the row links to it
  if (o.detailsFile) {
    const text = readUtf8(o.detailsFile).trim();
    if (text) {
      const thread = await client.post<{ id: number }>(`${client.repoPath()}/pullrequests/${pr.pullRequestId}/threads`, {
        comments: [{ parentCommentId: 0, content: `**Test: ${ev.name}**\n\n${text}`, commentType: 1 }],
        status: "closed",
      });
      ev.details = threadUrl(client.prUrl(pr.pullRequestId), thread.id);
    }
  }
  const full = await getPr(client, pr.pullRequestId);
  const lang = teamLanguage(team, full.description);
  const out = addTestRow(full.description ?? "", ev, lang);
  const fit = splitOverflow(out.description, lang);
  await client.patch(`${client.repoPath()}/pullrequests/${pr.pullRequestId}`, { description: fit.description });
  const overflow = fit.overflow ? await postOverflow(client, pr.pullRequestId, fit.overflow, lang) : undefined;
  return o.json
    ? JSON.stringify({ pr: pr.pullRequestId, section: out.heading, replaced: out.replaced, evidence: ev, ...(overflow ? { overflow } : {}) })
    : `PR !${pr.pullRequestId}: test row ${out.replaced ? "refreshed" : "added"} in '${out.heading}': ${ev.name}: ${ev.actual ? `${ev.checked} -> ${ev.actual}` : ev.result}${ev.detail ? ` (${ev.detail})` : ""}, ${duration(ev.durationMs)}, ${ev.link}${ev.details ? `; details: ${ev.details}` : ""}${overflow ? `; description over 4000 characters, the rest is in a PR comment: ${overflow}` : ""}`;
}
