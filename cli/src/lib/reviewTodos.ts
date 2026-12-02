import type { AdoClient } from "./ado.js";
import { getThreads } from "./comments.js";
import type { Ctx } from "./context.js";
import { changeSonarStore, readSonarStore, rememberSonar, sonarOf, sonarSettings, type SonarFinding } from "./sonar.js";
import { loadTeamNear } from "./team.js";
import { change, listWhenOn, readList, TEXT_MAX, type TodoItem, type TodoList } from "./todo.js";

/**
 * Review threads and the chat's to-do list (lib/todo.ts). The list is on only when the user asked for one in this chat. On:
 * every open thread of the branch's pull request is one point with the reviewer's words, the file and the line. `aihub status`,
 * `aihub pr update` and `aihub wait --pr` take the threads along (status and wait read them anyway; pr update reads them once);
 * `aihub comments reply` closes the point of a resolved thread and lets the point of an answered question wait for the
 * reviewer. A new reply on such a thread opens it again. Off (the usual case): nothing is kept; the same commands name the
 * open threads in one short line and the agent works them down with `aihub comments get` and reports at the end.
 * No git process; a file is written only when something changed. A SonarCloud/SonarQube comment (lib/sonar.ts) is a point
 * too, marked "sonar <rule>"; its Quality Gate summary is no point, only named. aihub remembers the Sonar rules per
 * repository (for the guidelines) and the rules the user declined (a later finding of that rule: wontFix with that reason).
 */

export interface ReviewThread {
  threadId: number;
  status: string;
  file?: string;
  line?: number;
  comments: { author: string; text: string }[];
}

const OPEN = new Set(["active", "pending", ""]);
export const isOpenThread = (t: { status: string }) => OPEN.has(t.status);
const where = (t: ReviewThread) => (t.file ? `${t.file}${t.line ? `:${t.line}` : ""}` : "(general)");
const cut = (s: string, n: number) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** The point: which thread, where, and every comment in it word for word (a Sonar finding: rule, severity, message, link). */
export function reviewText(pr: number, t: ReviewThread, repo?: string, sonar?: SonarFinding): string {
  const words = sonar
    ? [`${sonar.rule ?? "?"}${sonar.severity ? ` ${sonar.severity}` : ""}: ${sonar.message}${sonar.link ? ` (${sonar.link})` : ""}`, ...t.comments.slice(1).map((c) => `${c.author}: ${c.text}`)].join("\n")
    : t.comments.map((c) => `${c.author}: ${c.text}`).join("\n");
  return `${sonar ? "sonar" : "review"} PR !${pr}${repo ? ` (${repo})` : ""} thread ${t.threadId} ${where(t)}: ${words}`.slice(0, TEXT_MAX);
}

export interface ReviewSync {
  pr: number;
  /** the chat has no to-do list: the numbers below are thread ids, nothing was kept */
  off?: boolean;
  added: number[];
  reopened: number[];
  closed: number[];
  /** the points that are Sonar findings (added or reopened) */
  sonar?: number[];
  /** Sonar points of a rule the user (or team.yaml sonar.wontFix) declined before, with the reason */
  declined?: { n: number; thread: number; rule: string; reason: string }[];
  /** the Quality Gate of the Sonar summary comment */
  gate?: string;
}

const pointOf = (pr: number, repo?: string) => (i: TodoItem) => i.review?.pr === pr && (i.review.repo ?? "") === (repo ?? "");

/** Puts the open threads on the list, opens a point again on a new reply, closes the point of a thread resolved on the PR. */
export function syncReviewTodos(ctx: Ctx, pr: number, threads: ReviewThread[], repo?: string): ReviewSync {
  const out: ReviewSync = { pr, added: [], reopened: [], closed: [] };
  // a subagent never writes the main agent's list
  if (ctx.env.AIHUB_JOB?.trim()) return out;
  const ref = listWhenOn(ctx);
  const mine = pointOf(pr, repo);
  // nothing open and no point of this PR: no lock, no write
  if (!threads.some(isOpenThread) && !(ref && readList(ref).items.some(mine))) return out;
  // Sonar: which threads are the bot's (by its name or by the comment's form); no file read without threads
  const settings = threads.length ? sonarSettings(loadTeamNear(ctx.cwd)) : undefined;
  const sonar = new Map<number, SonarFinding>();
  for (const t of threads) {
    const f = settings && sonarOf(t, settings);
    if (f) sonar.set(t.threadId, f);
  }
  const gate = [...sonar.values()].find((f) => f.kind === "gate");
  if (gate) out.gate = gate.gate;
  const declined: Record<string, string> = sonar.size ? { ...readSonarStore(ctx.cwd, ctx.env).declined, ...settings!.wontFix } : {};
  if (!repo && sonar.size) {
    try {
      changeSonarStore(ctx.cwd, ctx.env, (s) => rememberSonar(s, pr, threads.filter((t) => sonar.has(t.threadId)).map((t) => ({ threadId: t.threadId, file: t.file, finding: sonar.get(t.threadId)! }))));
    } catch {
      /* the memory of rules is a convenience */
    }
  }
  const noteSonar = (n: number, t: ReviewThread) => {
    const f = sonar.get(t.threadId);
    if (!f) return;
    (out.sonar ??= []).push(n);
    if (f.rule && declined[f.rule] !== undefined) (out.declined ??= []).push({ n, thread: t.threadId, rule: f.rule, reason: declined[f.rule] });
  };
  if (!ref) {
    // no list in this chat: the open threads by their ids, nothing written
    out.off = true;
    for (const t of threads) {
      if (!isOpenThread(t) || !t.comments.length || sonar.get(t.threadId)?.kind === "gate") continue;
      out.added.push(t.threadId);
      noteSonar(t.threadId, t);
    }
    return out;
  }
  change(ctx, ref, (l, c, now) => {
    for (const t of threads) {
      const open = isOpenThread(t);
      const item = l.items.find((i) => mine(i) && i.review!.thread === t.threadId);
      const finding = sonar.get(t.threadId);
      // the Quality Gate summary is a status, not something to fix
      if (finding?.kind === "gate") continue;
      if (!item) {
        if (!open || !t.comments.length) continue;
        const added: TodoItem = {
          n: l.next++,
          text: reviewText(pr, t, repo, finding),
          state: "open",
          review: { pr, thread: t.threadId, seen: t.comments.length, ...(repo ? { repo } : {}), ...(finding ? { sonar: finding.rule ?? "?" } : {}) },
          addedAt: now,
        };
        l.items.push(added);
        c.touched.push(added.n);
        out.added.push(added.n);
        noteSonar(added.n, t);
        continue;
      }
      const fresh = t.comments.slice(item.review!.seen);
      if (fresh.length) item.review = { ...item.review!, seen: t.comments.length };
      if (!open) {
        if (item.state === "open" || item.state === "doing" || item.state === "waiting") {
          Object.assign(item, { state: "done", note: `thread ${t.status} on the PR`, closedAt: now });
          c.touched.push(item.n);
          out.closed.push(item.n);
        }
        continue;
      }
      if (fresh.length && (item.state === "done" || item.state === "waiting")) {
        const last = fresh[fresh.length - 1];
        item.state = "open";
        item.note = cut(`new reply, ${last.author}: ${last.text}`, 300);
        delete item.closedAt;
        c.touched.push(item.n);
        out.reopened.push(item.n);
        noteSonar(item.n, t);
      }
    }
  });
  return out;
}

/** What the agent does with the points, in one line; empty when nothing changed. */
export function reviewLine(s: ReviewSync): string {
  const parts: string[] = [];
  const isSonar = new Set(s.sonar ?? []);
  if (s.off) {
    // no to-do list: one short line per kind, with the thread ids
    const no = new Set((s.declined ?? []).map((d) => d.n));
    const todo = [...isSonar].filter((n) => !no.has(n));
    if (todo.length) parts.push(`sonar: ${todo.length} Sonar finding(s) on PR !${s.pr} (thread ${todo.join(", ")}). Without asking: a small fix, aihub commit --type fix --subject "<what>" --push, then aihub comments reply --pr ${s.pr} --reply "<thread>:fixed:fixed in <sha>: <what changed>". A false positive stays open: one line to the user (only on their word: "<thread>:wontFix:<reason>").`);
    for (const d of s.declined ?? []) parts.push(`sonar: thread ${d.thread} (${d.rule}): the user declined this rule before${d.reason ? ` (${d.reason})` : ""}: aihub comments reply --pr ${s.pr} --reply "${d.thread}:wontFix:${d.reason || "<reason>"}"`);
    if (s.gate) parts.push(`sonar: Quality Gate ${s.gate} on PR !${s.pr}`);
    const people = s.added.filter((n) => !isSonar.has(n));
    if (people.length) parts.push(`review: ${people.length} open thread(s) on PR !${s.pr} (thread ${people.join(", ")}): aihub comments get, then fix, commit, reply and resolve them without asking (skill review).`);
    return parts.join("\n");
  }
  if (isSonar.size) {
    const no = new Set((s.declined ?? []).map((d) => d.n));
    const todo = [...isSonar].filter((n) => !no.has(n));
    if (todo.length)
      parts.push(
        `sonar: ${todo.length} Sonar finding(s) of PR !${s.pr} are to-do point(s) ${todo.join(", ")}. Without asking: a small fix on this branch, aihub commit --type fix --subject "<what>" --push, then reply and resolve: aihub comments reply --pr ${s.pr} --reply "<thread>:fixed:fixed in <sha>: <what changed>". A false positive: do not close it; tell the user in one line why and let them decide (only on their word: --reply "<thread>:wontFix:<reason>").`,
      );
    for (const d of s.declined ?? []) parts.push(`sonar: point ${d.n} (${d.rule}): the user declined this rule before${d.reason ? ` (${d.reason})` : ""}: aihub comments reply --pr ${s.pr} --reply "${d.thread}:wontFix:${d.reason || "<reason>"}"`);
  }
  if (s.gate) parts.push(`sonar: Quality Gate ${s.gate} on PR !${s.pr}`);
  const added = s.added.filter((n) => !isSonar.has(n));
  const people = [...added, ...s.reopened.filter((n) => !isSonar.has(n))];
  if (people.length) {
    const ns = people.join(", ");
    parts.push(
      `review: ${added.length ? `${added.length} open thread(s) of PR !${s.pr} are to-do point(s)` : `new reply on PR !${s.pr}`} ${ns} (the reviewer's words; aihub todo list). Work them down without asking: fix and commit, then reply with what changed and the commit and resolve: aihub comments reply --pr ${s.pr} --reply "<thread>:fixed:<what changed> (commit <sha>)". A question or disagreement: answer and leave it open (--reply "<thread>::<answer>"), or ask the user in one line. Take the reviewer's choice unless it clashes with the story or an earlier choice of the user.`,
    );
  }
  if (s.closed.length) parts.push(`review: thread(s) resolved on PR !${s.pr}: point(s) ${s.closed.join(", ")} done`);
  return parts.join("\n");
}

/** One read of the PR's threads (open and resolved), then the list: for `pr update` and `wait --pr`. Never fails the command. */
export async function reviewTodosFor(ctx: Ctx, client: AdoClient, pr: number, repo?: string): Promise<string> {
  try {
    return reviewLine(syncReviewTodos(ctx, pr, await getThreads(client, pr, undefined, true), repo));
  } catch {
    return "";
  }
}

/** After `aihub comments reply`: a resolved thread closes its point, an answer that leaves the thread open makes it wait. */
export function markReplied(ctx: Ctx, pr: number, replies: { threadId: number; text?: string; status?: string }[], repo?: string): void {
  if (ctx.env.AIHUB_JOB?.trim()) return;
  try {
    const ref = listWhenOn(ctx);
    const mine = pointOf(pr, repo);
    if (!ref) {
      // no list: only a declined Sonar rule is remembered (the rule of the thread is in the Sonar memory of the repository)
      const seen = repo ? {} : readSonarStore(ctx.cwd, ctx.env).seen;
      const no = replies.flatMap((r) => (r.status === "wontFix" && seen[`${pr}/${r.threadId}`]?.rule && seen[`${pr}/${r.threadId}`].rule !== "?" ? [[seen[`${pr}/${r.threadId}`].rule, r.text ?? ""] as [string, string]] : []));
      if (no.length) changeSonarStore(ctx.cwd, ctx.env, (st) => (no.forEach(([rule, why]) => (st.declined[rule] = why)), true));
      return;
    }
    if (!readList(ref).items.some((i) => mine(i) && replies.some((r) => r.threadId === i.review!.thread))) return;
    const declined: [string, string][] = [];
    change(ctx, ref, (l, c, now) => {
      for (const r of replies) {
        const item = l.items.find((i) => mine(i) && i.review!.thread === r.threadId);
        if (!item) continue;
        // the agent's own reply is no new reply of the reviewer
        if (r.text) item.review = { ...item.review!, seen: item.review!.seen + 1 };
        // the user declined a Sonar rule: the next finding of that rule gets the same answer
        const rule = item.review!.sonar;
        if (r.status === "wontFix" && rule && rule !== "?" && !repo) declined.push([rule, r.text ?? ""]);
        if (r.status && r.status !== "active") Object.assign(item, { state: "done", note: cut(`${r.status}${r.text ? `: ${r.text}` : ""}`, 300), closedAt: item.closedAt ?? now });
        else if (r.text) {
          Object.assign(item, { state: "waiting", note: cut(`answered, waits for the reviewer: ${r.text}`, 300) });
          delete item.closedAt;
        } else continue;
        c.touched.push(item.n);
      }
    });
    if (declined.length) changeSonarStore(ctx.cwd, ctx.env, (s) => (declined.forEach(([rule, why]) => (s.declined[rule] = why)), true));
  } catch {
    /* the list is a convenience; the reply itself is posted */
  }
}

/** `aihub pr threads --todo`: per thread that is open or has a point, its state on the PR and what happened to it. */
export function threadsTodoText(pr: number, threads: ReviewThread[], list: TodoList, repo?: string): string {
  const mine = pointOf(pr, repo);
  const rows = threads
    .map((t) => ({ t, item: list.items.find((i) => mine(i) && i.review!.thread === t.threadId) }))
    .filter((x) => isOpenThread(x.t) || x.item);
  const open = rows.filter((x) => isOpenThread(x.t)).length;
  if (!rows.length) return `PR !${pr}: no open review thread`;
  const what = (i?: TodoItem) => (!i ? "" : ` -> point ${i.n} ${i.state}${i.note ? `: ${i.note}` : ""}`);
  return [
    `PR !${pr}: ${open} open review thread(s)${rows.length > open ? `, ${rows.length - open} resolved` : ""}`,
    ...rows.map(({ t, item }) => `[${t.threadId}] ${t.status} ${where(t)} ${cut(`${t.comments[0]?.author ?? "?"}: ${t.comments[0]?.text ?? ""}`, 100)}${what(item)}`),
  ].join("\n");
}
