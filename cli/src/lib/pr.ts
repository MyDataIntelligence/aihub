import { pushIfNeededAsync } from "./parallel.js";
import { closedPrLine,
  type AdoClient,
  branchRef,
  findActivePr,
  getPr,
  getWorkItemPrIds,
  getWorkItemTitle,
  repoDefaultBranch,
  shortBranch,
  type PullRequest,
} from "./ado.js";
import { repoClient, type Ctx } from "./context.js";
import { AihubError } from "./errors.js";
import {
  commitsSince,
  currentBranch,
  mergeBase,
  workItemFromBranch,
  git,
} from "./git.js";
import { refTemplateSource, resolvePrTemplate } from "./prTemplate.js";
import { compose, DEFAULT_EMPTY, emptyFor, codeKindOf, splitOverflow, editSection, keepMarkedLast, markLast, headingsMatch, normHeading, resultKindOf, mergeSections, parseSections, renderSections, resolveTemplate, templateSourceText, type CodeValues } from "./templates.js";
import { CONTEXT_RE, notesText, readNotes, unwovenNotes, weaveNotes, type Note } from "./notes.js";
import { loadTeam, readUtf8 } from "./team.js";
import { prTitle } from "./prTitle.js";
import { checkActionSections } from "./prActions.js";
import { checkNoise, FROM_COMMITS_MARK, isNoisyLine, noisyLines, shellSafeText } from "./prNoise.js";
import { notRunLine, pendingFunctionalTest, pendingHint } from "./prPendingTest.js";
import { devOnlyUserActions } from "./prUserActions.js";
import { describePr } from "./prDescription.js";
import { teamLanguage } from "./language.js";
import { impactWarning } from "./prImpact.js";
import { cutElsewhereNote, derivedNote, targetFor } from "./baseBranch.js";

export interface CreateOpts {
  title?: string;
  /** Short prose for the first template section (the summary/context), inline instead of a body file. */
  summaryText?: string;
  bodyFile?: string;
  target?: string;
  draft?: boolean;
  workItem?: number;
  dryRun?: boolean;
  noNotes?: boolean;
  /** skip the check of the sections that list actions for the reader */
  asIs?: boolean;
  /** create it although not every acceptance criterion of the story is proven */
  anyway?: boolean;
  json?: boolean;
  /** what the change is (fix, feat, docs): for the change type and release level of the template */
  kind?: string;
  /** filled here: `note:` lines the caller prints under the result (with --json the result carries them as `note`) */
  notes?: string[];
}

export function parsePrRef(ref: string): number {
  const m = /pullrequest\/(\d+)/i.exec(ref) ?? /^!?(\d+)$/.exec(ref.trim());
  if (!m) throw new AihubError(`'${ref}' is not a pull request number or URL`);
  return Number(m[1]);
}

/** The Changes section when the agent wrote none: the commit subjects in plain words (no `type(scope):`, no hash), marked as aihub's own. */
export function changesText(commits: { sha: string; subject: string }[], diff?: string): string | undefined {
  if (!commits.length) return undefined;
  const plain = [...new Set(commits.map((c) => plainSubject(c.subject)).filter(Boolean))].map((s) => `- ${s}`).join("\n");
  return `${FROM_COMMITS_MARK}\n${plain}${diff ? `\n\n${diff}` : ""}`;
}

/** "feat(pr): Shorter text (#12)" -> "Shorter text": the subject without the conventional-commit prefix and trailing PR refs. */
export function plainSubject(subject: string): string {
  const s = subject.replace(/^\w+(?:\([^)]*\))?!?:\s*/, "").replace(/(?:\s*\(#\d+\))+\s*$/, "").trim();
  return s ? s[0].toUpperCase() + s.slice(1) : "";
}

export function commitList(commits: { sha: string; subject: string }[]): string {
  return commits.map((c) => `- ${c.subject} (${c.sha})`).join("\n");
}

export async function createPr(ctx: Ctx, o: CreateOpts): Promise<string> {
  const { root, client } = repoClient(ctx);
  const branch = currentBranch(root);
  const team = loadTeam(root);

  // --target, else team.yaml (the branches.targets rule for this branch, then defaultTarget), else the branch this one was
  // cut from (local git; unsure = one question before anything is made)
  const derived = o.target ? undefined : targetFor(ctx, root, branch, team, client.remote.repo);
  const target = o.target ?? derived?.target ?? (await repoDefaultBranch(client)) ?? "main";
  if (target === branch) throw new AihubError(`you are on the target branch '${branch}'; check out a feature branch first`);
  // a rule chose the target while the branch was cut from another branch: one note, the pull request is made all the same
  const elsewhere = cutElsewhereNote(ctx, root, branch, team, derived);
  if (elsewhere && !o.json) o.notes?.push(`note: ${elsewhere}`);

  const wi = o.workItem ?? workItemFromBranch(branch);
  // the story and the branch's open pull request side by side (two round trips became one)
  const existingP = o.dryRun ? Promise.resolve(undefined) : findActivePr(client, branch);
  existingP.catch(() => undefined); // awaited below, after the work item: its failure still stops the command there
  const wiTitle = wi ? await getWorkItemTitle(client, wi) : undefined;
  // the branch point once: the commits, the changed files and the impact warning all start from it
  const base = mergeBase(root, target);
  const commits = commitsSince(root, base);
  // the summary's first sentence names what the PR does: the title when there is no story (and for a {summary} pattern)
  const summaryLine = o.summaryText?.trim() ? (await import("./prFill.js")).summarySentence(`## s\n${o.summaryText}`, []) : undefined;
  let title = prTitle({ given: o.title, pattern: team?.pullRequest?.title, storyId: wi, storyTitle: wiTitle, branch, firstCommit: commits[0]?.subject, summary: summaryLine });

  const existing = await existingP;
  const linkedIds = wi ? (await getWorkItemPrIds(client, wi)).filter((id) => id !== existing?.pullRequestId) : [];
  const code: CodeValues = {
    story: wi ? `AB#${wi}` : undefined,
    commits: commits.length ? commitList(commits) : undefined,
    linked: linkedIds.length ? linkedIds.map((i) => `- !${i}`).join("\n") : undefined,
  };

  const tpl = resolvePrTemplate(target, refTemplateSource(root), team);
  const tplSource = templateSourceText(tpl, target);
  // Private branch notes (aihub note add) are woven into the context section as plain prose.
  const notesRead = o.noNotes ? [] : readNotes(root, branch);
  const { notes, dropped: noteNoise } = withoutNoise(notesRead);
  const tplHeadings = tpl ? parseSections(tpl.content).sections.map((s) => s.heading) : [];
  let given = o.bodyFile ? readUtf8(o.bodyFile) : "";
  if (o.summaryText?.trim()) {
    const first = tplHeadings[0];
    given = first ? `## ${first}\n${o.summaryText.trim()}\n\n${given}` : `${o.summaryText.trim()}\n\n${given}`;
  }
  given = shellSafeText(given, "created", o.asIs);
  const body = weaveNotes(given, tplHeadings, notes);
  // an empty test section names the functional test this branch still needs (Robot suite, integration pipeline, the story)
  const nlTeam = teamLanguage(team, tpl?.content) === "nl";
  const files = changedSince(root, base);
  const pending = pendingFunctionalTest(root, team, { files, branch, storyId: wi, nl: nlTeam });
  // one rule for every PR description (also a PR made without a clone): prDescription.ts
  const d = await describePr(ctx, client, team, {
    tpl,
    given: body,
    noiseText: given,
    code,
    // the test section holds only functional tests the team really did (pipeline, Robot, Fabric, a check by hand): never a
    // local unit-test or lint run (the user: "NOOIT unit tests erin"); without one it says so honestly
    // no diff size: numbers of files are not for the reviewer (the user: "geen aantallen bestanden")
    fallback: { changes: changesText(commits), tests: notRunLine(nlTeam, pending) },
    asIs: o.asIs,
    storyId: wi,
    draft: o.draft,
    anyway: o.anyway,
    plainExtra: [code.story, code.commits && `## Commits\n\n${code.commits}`].filter(Boolean).join("\n\n"),
  });
  for (const h of d.dropped) ctx.err(`warning: section "${h}" is not in the team template; left out`);
  let description = d.description;
  const emptyText = d.emptyText;
  const filled = d.filled;
  const by = (k: string) => d.filled.filter((f) => f.by === k).map((f) => f.heading);
  let summary = tpl
    ? [
        by("body").length ? `body: ${by("body").join(", ")}` : "",
        by("code").length ? `code: ${by("code").join(", ")}` : "",
        by("empty").length ? `${emptyText}: ${by("empty").join(", ")}` : "",
        by("extra").length ? `extra: ${by("extra").join(", ")}` : "",
        d.dropped.length ? `left out (not in the team template): ${d.dropped.join(", ")}` : "",
      ]
        .filter(Boolean)
        .concat(tplSource)
        .join("; ")
    : tplSource;
  // a template section nobody filled that is not optional and not filled by code (the release metadata of a branch template):
  // said with the command that fills it, so the PR is not reported as ready while it is empty
  let requiredEmpty = by("empty").filter((h) => !codeKindOf(h) && !/\b(optional|optioneel)\b/i.test(h));
  // its fields (Change type, Release summary, Required user actions) are filled at once from the branch, commits, files, story
  // and the summary, only with allowed values (template + PR validation); what cannot be derived stays required and empty
  if (requiredEmpty.length && tpl) {
    const { fillOnCreate } = await import("./prFillRun.js");
    const f = fillOnCreate(description, tpl, root, target, { branch, commits: commits.map((c) => c.subject), files, storyId: wi, storyTitle: wiTitle, prTitle: title, description, nl: nlTeam, emptyText, ...(o.kind ? { kind: o.kind } : {}) }, requiredEmpty);
    description = f.description;
    requiredEmpty = f.stillEmpty;
    if (f.note) summary = [summary, f.note].filter(Boolean).join("; ");
  }
  // team.yaml pullRequest.titleReleaseLevel: the release level in the title ("[Release minor] ..."), from the change type;
  // a level the title already has stays (a mismatch is one line)
  if (team?.pullRequest?.titleReleaseLevel?.enabled !== false) {
    const { titleOnWrite } = await import("./prFillRun.js");
    const t = titleOnWrite(root, target, tpl, title, { branch, commits: commits.map((c) => c.subject), files, storyId: wi, storyTitle: wiTitle, prTitle: title, description, nl: nlTeam, emptyText, ...(o.kind ? { kind: o.kind } : {}) });
    title = t.title;
    if (t.note) summary = [summary, t.note].filter(Boolean).join("; ");
  }
  if (requiredEmpty.length) summary = [summary, `required and empty: ${requiredEmpty.map((h) => `${h} (fill with: aihub pr fill --section "${h}"; a value: --set "<field>=<value>"; prose: aihub pr update --section "${h}" --replace-file <file>)`).join(", ")}`].filter(Boolean).join("; ");
  // the story's acceptance criteria with their test status: "N/M proven" on top; not all proven stops here (nothing written)
  // unless the user chose --draft or --anyway
  const crit = d.criteria;
  if (crit) {
    summary = [summary, `criteria ${crit.status.proven}/${crit.status.total} proven`].filter(Boolean).join("; ");
    if (crit.status.proven < crit.status.total && !o.dryRun && !o.draft && !o.anyway) throw (await import("./e2e/prSection.js")).notProvenError(crit.status, wi!, crit.lang);
  }  if (noteNoise.length) summary = [summary, `left out of the branch notes (technical detail, not for the reviewer): ${noteNoise.length} line(s)`].filter(Boolean).join("; ");
  if (pending && testsNotRun(description)) summary = [summary, pendingHint(pending)].filter(Boolean).join("; ");
  const devOnly = o.asIs ? undefined : devOnlyUserActions(description, files, emptyText);
  if (devOnly) summary = [summary, devOnly].filter(Boolean).join("; ");
  const note = derivedNote(derived);
  if (note) summary = [summary, note].filter(Boolean).join("; ");
  const warn = impactWarning(root, base, team, description);
  if (warn) summary = [summary, warn].filter(Boolean).join("; ");
  // over the Azure DevOps cap: shortened, the rest goes to one PR comment once the PR exists
  const lang = teamLanguage(team, tpl?.content);
  const fit = splitOverflow(description, lang);
  description = fit.description;
  const postRest = async (id: number) => (fit.overflow ? `description over 4000 characters, the rest is in a PR comment: ${await (await import("./prGold.js")).postOverflow(client, id, fit.overflow, lang)}` : undefined);
  if (fit.overflow && o.dryRun) summary = [summary, "description over 4000 characters: the rest would go to a PR comment"].join("; ");

  if (o.dryRun) {
    return o.json
      ? JSON.stringify({ dryRun: true, title, target, source: branch, workItem: wi, workItemTitle: wiTitle, template: tpl?.path, templateSource: tpl?.source, description, filled, emptyText, requiredEmpty, commits: commits.length, ...(elsewhere ? { note: elsewhere } : {}) })
      : `dry-run: '${title}' ${branch} -> ${target} (${summary})\n${description}`;
  }

  if (existing) {
    const upd: Record<string, unknown> = { description };
    if (o.title) upd.title = o.title;
    if (o.draft !== undefined) upd.isDraft = o.draft;
    await client.patch(`${client.repoPath()}/pullrequests/${existing.pullRequestId}`, upd);
    const rest = await postRest(existing.pullRequestId);
    if (rest) summary = [summary, rest].join("; ");
    return line(o, { id: existing.pullRequestId, url: client.prUrl(existing.pullRequestId), action: "updated", summary, requiredEmpty, ...(elsewhere ? { note: elsewhere } : {}) }, `PR !${existing.pullRequestId} updated`, client, summary);
  }

  await pushIfNeededAsync(root, branch);
  const created = await client.post<PullRequest>(`${client.repoPath()}/pullrequests`, {
    sourceRefName: branchRef(branch),
    targetRefName: branchRef(target),
    title,
    description,
    isDraft: !!o.draft,
    ...(wi ? { workItemRefs: [{ id: String(wi) }] } : {}),
  });
  // side by side on the new PR: the story link (Azure DevOps can drop it when several PRs link the same story at once,
  // --all-repos; checked, else added), aihub's own title (not --title: remembered, so pr update/fill keep it in line with the
  // PR later) and the overflow comment
  const { rememberTitle } = await import("./prTitleCurrent.js");
  const [linkNote, , rest] = await Promise.all([wi ? ensureStoryLink(client, created, wi, ctx.sleep) : undefined, o.title ? undefined : rememberTitle(client, created.pullRequestId, title), postRest(created.pullRequestId)]);
  const after = [...(linkNote ? [linkNote] : []), ...(rest ? [rest] : []), ...(await runAfterCreate(ctx, team, created.pullRequestId, wi, target))];
  // the size of the diff and its whitespace-only lines, so the agent takes those out (commit --pr says it in its own line)
  const { diffSize, diffSizeLine } = await import("./diffSize.js");
  const size = o.json ? "" : `; ${diffSizeLine(diffSize(root, base))}`;
  return line(o, { id: created.pullRequestId, url: client.prUrl(created.pullRequestId), action: "created", summary, afterCreate: after, requiredEmpty, ...(elsewhere ? { note: elsewhere } : {}) }, `PR !${created.pullRequestId} created`, client, summary + (after.length ? `; after create: ${after.join("; ")}` : "") + size);
}

/**
 * The PR's link to its story, made sure: Azure DevOps sets it from workItemRefs, but drops it now and then when several PRs link
 * the same work item at the same moment (live: 1 of 3 PRs of `pr create --all-repos` had no story). Missing: added on the work
 * item (a conflict is tried again, three times); still missing: said in the answer, never silent.
 */
export async function ensureStoryLink(client: AdoClient, pr: PullRequest, story: number, sleep?: (ms: number) => Promise<void>): Promise<string | undefined> {
  const wait = sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const linked = async () => (await client.list<{ id: string }>(`${client.repoPath()}/pullRequests/${pr.pullRequestId}/workitems`)).some((r) => String(r.id) === String(story));
  try {
    if (await linked()) return undefined;
  } catch {
    return undefined; // the links cannot be read here: nothing to check (Azure DevOps set them from workItemRefs)
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      if (attempt && (await linked())) return `story AB#${story} linked (again)`;
      const repo = (pr as { repository?: { id?: string; project?: { id?: string } } }).repository;
      if (!repo?.id || !repo.project?.id) return `story AB#${story} not linked: the pull request has no repository id`;
      await client.jsonPatch("PATCH", `wit/workitems/${story}`, [
        { op: "add", path: "/relations/-", value: { rel: "ArtifactLink", url: `vstfs:///Git/PullRequestId/${repo.project.id}%2F${repo.id}%2F${pr.pullRequestId}`, attributes: { name: "Pull Request" } } },
      ]);
    } catch (e) {
      if (attempt === 2) return `story AB#${story} not linked: ${(e as Error).message.split("\n")[0]}`;
    }
    await wait(500 * (attempt + 1));
  }
  return `story AB#${story} not linked after 3 tries; link it with aihub story link --id ${story}`;
}

function line(o: { json?: boolean }, j: { id: number; url: string; action: string; summary: string; afterCreate?: string[]; requiredEmpty?: string[]; note?: string }, text: string, c: AdoClient, summary: string): string {
  return o.json ? JSON.stringify(j) : `${text}: ${c.prUrl(j.id)} (${summary})`;
}

/**
 * team.yaml pullRequest.afterCreate: set the story state and ask for auto-complete once a NEW pull request exists. A failure never undoes the PR;
 * it is reported in the result. Auto-complete is only requested when the target branch has a blocking policy (policies stay required: without
 * one Azure DevOps would merge the PR at once), and it never bypasses a policy.
 */
async function runAfterCreate(ctx: Ctx, team: ReturnType<typeof loadTeam>, id: number, story: number | undefined, target: string): Promise<string[]> {
  const cfg = team.pullRequest?.afterCreate;
  if (!cfg) return [];
  const notes: string[] = [];
  const { client } = repoClient(ctx);
  if (cfg.storyState) {
    if (!story) notes.push(`story state '${cfg.storyState}' skipped: no story linked`);
    else {
      try {
        const { setWorkItemState } = await import("./workitems.js");
        await setWorkItemState(client, story, cfg.storyState);
        notes.push(`story AB#${story} -> ${cfg.storyState}`);
      } catch (e) {
        notes.push(`story state not set: ${(e as Error).message.split("\n")[0]}`);
      }
    }
  }
  if (cfg.autoComplete) {
    try {
      const { hasBlockingPolicy } = await import("./policy.js");
      if (!(await hasBlockingPolicy(client, branchRef(target)))) notes.push(`auto-complete not requested: '${target}' has no blocking policy, it would merge at once (complete it yourself when it is ready)`);
      else {
        const { prComplete } = await import("./review.js");
        notes.push((await prComplete(ctx, { pr: String(id), auto: true })).replace(/ \(https?:[^)]*\)$/, "").replace(/^PR !\d+: /, ""));
      }
    } catch (e) {
      notes.push(`auto-complete not set: ${(e as Error).message.split("\n")[0]}`);
    }
  }
  return notes;
}

export interface UpdateOpts {
  pr?: string;
  bodyFile?: string;
  section?: string;
  appendFile?: string;
  appendText?: string;
  replaceFile?: string;
  replaceText?: string;
  title?: string;
  draft?: boolean;
  target?: string;
  noNotes?: boolean;
  asIs?: boolean;
  json?: boolean;
}

export async function resolvePr(ctx: Ctx, client: AdoClient, root: string, ref?: string): Promise<PullRequest> {
  if (ref) return getPr(client, parsePrRef(ref));
  const branch = currentBranch(root);
  const pr = await findActivePr(client, branch);
  if (!pr) throw new AihubError(`no active pull request for branch '${branch}'; pass --pr <number|url> or run 'aihub pr create'`);
  return getPr(client, pr.pullRequestId);
}

export async function updatePr(ctx: Ctx, o: UpdateOpts): Promise<string> {
  const { root, client } = repoClient(ctx);
  const pr = await resolvePr(ctx, client, root, o.pr);
  const closed = closedPrLine(pr.pullRequestId, pr.status);
  if (closed) throw new AihubError(`PR !${pr.pullRequestId} is ${closed}`);
  let description = pr.description ?? "";
  const changed: string[] = [];
  // the headings the team template of the target has, plus those the PR already has: nothing else is added (no own headings)
  const tplOfTarget = resolvePrTemplate(shortBranch(pr.targetRefName), refTemplateSource(root), loadTeam(root));
  const knownHeadings = [...parseSections(description).sections.map((s) => s.heading), ...(tplOfTarget ? parseSections(tplOfTarget.content).sections.map((s) => s.heading) : [])];
  // the team's own heading for a section of the same kind ("Functionele tests" -> the template's "Testen"), else the heading itself
  const teamHeading = (h: string) => knownHeadings.find((k) => headingsMatch(k, h)) ?? (resultKindOf(h) ? knownHeadings.find((k) => resultKindOf(k) === resultKindOf(h)) : undefined);
  const known = (h: string) => teamHeading(h) !== undefined;
  // each text read once, from the option or its file; a text a shell changed (PowerShell backticks) is put back or refused first
  const given = (t: string | undefined) => (t === undefined ? undefined : shellSafeText(t, "updated", o.asIs));
  const appendText = given(o.appendText ?? (o.appendFile ? readUtf8(o.appendFile) : undefined));
  const replaceText = given(o.replaceText ?? (o.replaceFile ? readUtf8(o.replaceFile) : undefined));
  const bodyText = given(o.bodyFile ? readUtf8(o.bodyFile) : undefined);
  let leftOut = 0;
  if (!o.asIs) for (const t of [bodyText, appendText, replaceText]) if (t) checkNoise(t, "updated");
  if (bodyText !== undefined) {
    let patch = bodyText;
    const parsed = parseSections(bodyText);
    if (!o.asIs && parsed.sections.length) {
      // a same-kind section ("Functionele tests") takes the team heading only when the body has no section of that heading itself
      const own = new Set(parsed.sections.filter((s) => knownHeadings.some((k) => headingsMatch(k, s.heading))).map((s) => normHeading(knownHeadings.find((k) => headingsMatch(k, s.heading))!)));
      const kept = parsed.sections.filter((s) => {
        if (knownHeadings.some((k) => headingsMatch(k, s.heading))) return true;
        const t = teamHeading(s.heading);
        return !!t && !own.has(normHeading(t));
      });
      for (const s of parsed.sections.filter((x) => !kept.includes(x))) ctx.err(`warning: section "${s.heading}" is not in the team template; left out`);
      leftOut = parsed.sections.length - kept.length;
      patch = renderSections(kept.map((s) => ({ ...s, heading: teamHeading(s.heading) ?? s.heading })));
    }
    if (patch.trim()) {
      description = mergeSections(description, patch);
      changed.push("body");
    }
  }
  if (!o.noNotes && (o.bodyFile || o.section)) {
    // private branch notes join the context section as plain prose, once
    const fresh = unwovenNotes(description, withoutNoise(readNotes(root, shortBranch(pr.sourceRefName))).notes);
    if (fresh.length) {
      const heading = parseSections(description).sections.map((s) => s.heading).find((h) => CONTEXT_RE.test(h)) ?? "Context";
      description = editSection(description, heading, { append: notesText(fresh) });
      changed.push("context");
    }
  }
  if (o.section) {
    if (!o.asIs && !known(o.section)) throw new AihubError(`section "${o.section}" is not in the team template or in this PR; use one of its headings (or --as-is)`);
    if (appendText === undefined && replaceText === undefined) throw new AihubError("--section needs --append-text, --append-file, --replace-text or --replace-file");
    description = editSection(description, o.section, replaceText !== undefined ? { replace: replaceText } : { append: appendText! });
    changed.push(`section ${o.section}`);
  } else if (appendText !== undefined || replaceText !== undefined) {
    throw new AihubError("--append-*/--replace-* need --section <heading>");
  }

  if (!o.asIs && changed.length) {
    const team = loadTeam(root);
    const touched = [...(o.section ? [o.section] : []), ...(bodyText !== undefined ? parseSections(bodyText).sections.map((s) => s.heading) : [])];
    checkActionSections({ description, only: touched, configured: team.pullRequest?.actionSections, emptyText: emptyFor(team), verb: "updated" });
  }
  const patch: Record<string, unknown> = {};
  if (changed.length) {
    // the block of the target's branch template stays last, also in a PR made before this rule (it gets its marker now)
    description = tplOfTarget?.blockHeadings?.length ? markLast(description, tplOfTarget.blockHeadings) : keepMarkedLast(description);
  }
  // over the Azure DevOps cap: shortened, the rest goes to one PR comment (posted after the patch)
  const lang = teamLanguage(loadTeam(root), tplOfTarget?.content, description);
  const fit = changed.length ? splitOverflow(description, lang) : { description };
  if (changed.length) patch.description = fit.description;
  if (o.title) (patch.title = o.title), changed.push("title");
  // the title follows what the PR does now: aihub's own title is written again (team pattern, story, summary, release
  // level); a title written by hand keeps its words (only the level is added, and aihub says what it would give)
  let ownTitle: string | undefined;
  if (!o.asIs && changed.length && !o.title) try {
    const { titleForPr } = await import("./prFillRun.js");
    const source = shortBranch(pr.sourceRefName);
    const storyId = workItemFromBranch(source);
    // three reads side by side: the PR's commits from Azure DevOps (one HTTP call, oldest first: no extra git process per
    // update, pr-update-speed), the story's title and the title aihub stored on the PR
    const { aihubTitleOf } = await import("./prTitleCurrent.js");
    const [commitList, storyTitle, stored] = await Promise.all([
      client.list<{ comment?: string }>(`${client.repoPath()}/pullRequests/${pr.pullRequestId}/commits`).catch(() => []),
      storyId ? getWorkItemTitle(client, storyId).catch(() => undefined) : undefined,
      aihubTitleOf(client, pr.pullRequestId),
    ]);
    const commits = commitList.map((c) => String(c.comment ?? "").split("\n")[0]).filter(Boolean).reverse();
    const local = { commits, files: [] as string[] };
    const team = loadTeam(root);
    const t = await titleForPr(client, root, { pr, tpl: tplOfTarget, target: shortBranch(pr.targetRefName), oldDescription: pr.description ?? "", stored: { value: stored }, facts: { branch: source, ...local, storyId, storyTitle, prTitle: pr.title, description: String(patch.description ?? description), nl: lang === "nl", emptyText: emptyFor(team) } });
    if (t.changed) patch.title = t.title;
    if (t.note) changed.push(t.note);
    if (t.owned) ownTitle = t.title;
  } catch (e) {
    // the title is a convenience: a clone without a checkout or commits never stops the update
    if (e instanceof Error && /is not allowed for/.test(e.message)) throw e;
  }
  if (o.draft !== undefined) (patch.isDraft = o.draft), changed.push(o.draft ? "draft" : "ready");
  if (o.target) (patch.targetRefName = branchRef(o.target)), changed.push(`target ${shortBranch(branchRef(o.target))}`);
  if (!changed.length && leftOut) throw new AihubError("nothing updated: every section of the body is not in the team template (see the warnings)");
  if (!changed.length) throw new AihubError("nothing to update: pass --body-file, --section, --title, --draft or --target");

  await client.patch(`${client.repoPath()}/pullrequests/${pr.pullRequestId}`, patch);
  // after the write, side by side: the stored title, the overflow comment, the checks and the review threads
  const rememberP = ownTitle ? (await import("./prTitleCurrent.js")).rememberTitle(client, pr.pullRequestId, ownTitle) : undefined;
  const overflowP = fit.overflow ? (await import("./prGold.js")).postOverflow(client, pr.pullRequestId, fit.overflow, lang) : undefined;
  overflowP?.catch(() => undefined); // awaited below: a failure still fails the command there
  const url = client.prUrl(pr.pullRequestId);
  // a check that failed on the old description (a PR-validation pipeline reads it) does not run again by itself
  const rerunP = (async (): Promise<string[]> => {
    if (patch.description === undefined) return [];
    try {
      const { evaluations } = await import("./policy.js");
      return (await evaluations(client, pr.pullRequestId, projectIdOf(pr))).filter((p) => p.status === "rejected" || p.status === "broken").map((p) => p.name);
    } catch {
      return []; // the checks are a convenience
    }
  })();
  // new review threads become to-do points (one read of the threads), read once the overflow comment is there
  const reviewP = (async () => {
    await overflowP?.catch(() => undefined);
    return (await import("./reviewTodos.js")).reviewTodosFor(ctx, client, pr.pullRequestId);
  })();
  await rememberP;
  if (overflowP) changed.push(`description over 4000 characters, the rest is in a PR comment: ${await overflowP}`);
  const [rerun, review] = await Promise.all([rerunP, reviewP]);
  // facts, no stop: noise that was already in the PR (an older text) and a test section that is still empty are said, once
  const final = String(patch.description ?? description);
  const noise = o.asIs ? [] : noisySections(final);
  let pending: ReturnType<typeof pendingFunctionalTest>;
  let devOnly: string | undefined;
  if (!o.asIs) {
    // the changed files of the branch, when it is checked out here (else nothing is said about them)
    const team = loadTeam(root);
    let files: string[] = [];
    try {
      if (currentBranch(root) === shortBranch(pr.sourceRefName)) files = changedSince(root, mergeBase(root, shortBranch(pr.targetRefName)));
    } catch {
      /* no checkout of the branch (an empty clone, a detached HEAD): nothing to say about its files */
    }
    if (testsNotRun(final)) pending = pendingFunctionalTest(root, team, { files, branch: shortBranch(pr.sourceRefName), storyId: workItemFromBranch(shortBranch(pr.sourceRefName)), nl: lang === "nl" });
    devOnly = devOnlyUserActions(final, files, emptyFor(team));
  }
  if (o.json) return JSON.stringify({ id: pr.pullRequestId, url, changed, ...(review ? { review } : {}), ...(rerun.length ? { failedBeforeUpdate: rerun } : {}), ...(noise.length ? { noise } : {}), ...(pending ? { testsPending: pending } : {}), ...(devOnly ? { userActions: devOnly } : {}) });
  const again = rerun.length ? `\n${rerun.join(", ")} failed on the old description: run it again with 'aihub pr requeue --pr ${pr.pullRequestId}'` : "";
  const noiseLine = noise.length ? `\n${noiseText(noise, pr.pullRequestId)}` : "";
  const pendingLine = pending ? `\n${pendingHint(pending)}` : "";
  const devLine = devOnly ? `\n${devOnly}` : "";
  return `PR !${pr.pullRequestId} updated: ${url} (${changed.join(", ")})${again}${noiseLine}${pendingLine}${devLine}${review ? `\n${review}` : ""}`;
}

/** Branch notes without the lines a reviewer does not need (counts, lint, files, refs): those stay private, the rest is woven in. */
export function withoutNoise(notes: Note[]): { notes: Note[]; dropped: string[] } {
  const dropped: string[] = [];
  const kept = notes
    .map((n) => {
      const lines = n.text.split("\n").filter((l) => {
        const bad = l.trim() !== "" && isNoisyLine(l.trim());
        if (bad) dropped.push(l.trim());
        return !bad;
      });
      return { ...n, text: lines.join("\n").trim() };
    })
    .filter((n) => n.text);
  return { notes: kept, dropped };
}

/** The project id of the PR's repository, from the PR itself (Azure DevOps returns it): no read of the repository. */
export const projectIdOf = (pr: PullRequest): string | undefined => (pr as { repository?: { project?: { id?: string } } }).repository?.project?.id || undefined;

/** The files this branch changed since the merge base (one git process; none without a base). */
export function changedSince(root: string, base: string): string[] {
  if (!base) return [];
  return git(root, ["diff", "--name-only", base, "HEAD"], { allowFail: true }).split("\n").map((s) => s.trim()).filter(Boolean);
}

/** Per section of a description the lines a reviewer does not need (the CLI's own code sections are not checked). */
export function noisySections(description: string): { section: string; lines: string[] }[] {
  return parseSections(description)
    .sections.map((s) => ({ section: s.heading, lines: noisyLines(`## ${s.heading}\n${s.body}\n`) }))
    .filter((s) => s.lines.length);
}

/** One message: which section holds what, and the command that rewrites it; the agent fixes it before it gives the PR link. */
export function noiseText(noise: { section: string; lines: string[] }[], pr: number): string {
  const n = noise.reduce((a, s) => a + s.lines.length, 0);
  const cut = (l: string) => `"${l.length > 70 ? l.slice(0, 67) + "..." : l}"`;
  const per = noise.map((s) => `${s.section}: ${s.lines.slice(0, 2).map(cut).join("; ")}`).join(" | ");
  return `technical detail still in the PR (${n} line(s); not for the reviewer): ${per}. Rewrite in plain language what changes for the user, before you give the link: aihub pr update --pr ${pr} --section "${noise[0].section}" --replace-file s.md (a detail a reviewer needs: aihub pr comment --closed)`;
}

/** The test section holds nothing but the honest not-run line (or nothing): a functional test is still to be done. */
export function testsNotRun(description: string): boolean {
  const t = parseSections(description).sections.find((s) => resultKindOf(s.heading) === "tests" && !/acceptatiecriteria|acceptance criteria/i.test(s.heading));
  if (!t) return false;
  const body = t.body.replace(/<!--[\s\S]*?-->/g, "").trim();
  return !body || (/^(not run yet|nog niet uitgevoerd)\b/i.test(body) && !body.includes("|"));
}

export { git };
