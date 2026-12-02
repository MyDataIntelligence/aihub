import type { AdoClient } from "./ado.js";
import { getThreads } from "./comments.js";
import type { Ctx } from "./context.js";
import { change, listFor, readList, TEXT_MAX, type TodoItem, type TodoList } from "./todo.js";

/**
 * Review threads become to-do points: every open thread of the branch's pull request is one point with the reviewer's words,
 * the file and the line, on the chat's to-do list (lib/todo.ts). `aihub status`, `aihub pr update` and `aihub wait --pr` take
 * the threads along (status and wait read them anyway; pr update reads them once); `aihub comments reply` closes the point of a
 * resolved thread and lets the point of an answered question wait for the reviewer. A new reply on such a thread opens it again.
 * No git process; a file is written only when something changed.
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

/** The point: which thread, where, and every comment in it word for word. */
export function reviewText(pr: number, t: ReviewThread, repo?: string): string {
  const words = t.comments.map((c) => `${c.author}: ${c.text}`).join("\n");
  return `review PR !${pr}${repo ? ` (${repo})` : ""} thread ${t.threadId} ${where(t)}: ${words}`.slice(0, TEXT_MAX);
}

export interface ReviewSync {
  pr: number;
  added: number[];
  reopened: number[];
  closed: number[];
}

const pointOf = (pr: number, repo?: string) => (i: TodoItem) => i.review?.pr === pr && (i.review.repo ?? "") === (repo ?? "");

/** Puts the open threads on the list, opens a point again on a new reply, closes the point of a thread resolved on the PR. */
export function syncReviewTodos(ctx: Ctx, pr: number, threads: ReviewThread[], repo?: string): ReviewSync {
  const out: ReviewSync = { pr, added: [], reopened: [], closed: [] };
  // a subagent never writes the main agent's list
  if (ctx.env.AIHUB_JOB?.trim()) return out;
  const ref = listFor(ctx);
  const mine = pointOf(pr, repo);
  // nothing open and no point of this PR: no lock, no write
  if (!threads.some(isOpenThread) && !readList(ref).items.some(mine)) return out;
  change(ctx, ref, (l, c, now) => {
    for (const t of threads) {
      const open = isOpenThread(t);
      const item = l.items.find((i) => mine(i) && i.review!.thread === t.threadId);
      if (!item) {
        if (!open || !t.comments.length) continue;
        const added: TodoItem = { n: l.next++, text: reviewText(pr, t, repo), state: "open", review: { pr, thread: t.threadId, seen: t.comments.length, ...(repo ? { repo } : {}) }, addedAt: now };
        l.items.push(added);
        c.touched.push(added.n);
        out.added.push(added.n);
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
      }
    }
  });
  return out;
}

/** What the agent does with the points, in one line; empty when nothing changed. */
export function reviewLine(s: ReviewSync): string {
  const parts: string[] = [];
  if (s.added.length || s.reopened.length) {
    const ns = [...s.added, ...s.reopened].join(", ");
    parts.push(
      `review: ${s.added.length ? `${s.added.length} open thread(s) of PR !${s.pr} are to-do point(s)` : `new reply on PR !${s.pr}`} ${ns} (the reviewer's words; aihub todo list). Work them down without asking: fix and commit, then reply with what changed and the commit and resolve: aihub comments reply --pr ${s.pr} --reply "<thread>:fixed:<what changed> (commit <sha>)". A question or disagreement: answer and leave it open (--reply "<thread>::<answer>"), or ask the user in one line. Take the reviewer's choice unless it clashes with the story or an earlier choice of the user.`,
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
    const ref = listFor(ctx);
    const mine = pointOf(pr, repo);
    if (!readList(ref).items.some((i) => mine(i) && replies.some((r) => r.threadId === i.review!.thread))) return;
    change(ctx, ref, (l, c, now) => {
      for (const r of replies) {
        const item = l.items.find((i) => mine(i) && i.review!.thread === r.threadId);
        if (!item) continue;
        // the agent's own reply is no new reply of the reviewer
        if (r.text) item.review = { ...item.review!, seen: item.review!.seen + 1 };
        if (r.status && r.status !== "active") Object.assign(item, { state: "done", note: cut(`${r.status}${r.text ? `: ${r.text}` : ""}`, 300), closedAt: item.closedAt ?? now });
        else if (r.text) {
          Object.assign(item, { state: "waiting", note: cut(`answered, waits for the reviewer: ${r.text}`, 300) });
          delete item.closedAt;
        } else continue;
        c.touched.push(item.n);
      }
    });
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
  const what = (i?: TodoItem) => (!i ? "not on the to-do list" : `point ${i.n} ${i.state}${i.note ? `: ${i.note}` : ""}`);
  return [
    `PR !${pr}: ${open} open review thread(s)${rows.length > open ? `, ${rows.length - open} resolved` : ""}`,
    ...rows.map(({ t, item }) => `[${t.threadId}] ${t.status} ${where(t)} ${cut(`${t.comments[0]?.author ?? "?"}: ${t.comments[0]?.text ?? ""}`, 100)} -> ${what(item)}`),
  ].join("\n");
}
