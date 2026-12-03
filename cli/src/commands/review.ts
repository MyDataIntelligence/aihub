import type { Ctx } from "../lib/context.js";
import { AihubError } from "../lib/errors.js";
import { optInt, parseFlags } from "../lib/cliargs.js";
import { prComplete, prExplain, reviewPost, reviewPostPicked, reviewPrepare, reviewShow } from "../lib/review.js";

export const PR_EXTRA_SUBS = ["explain", "complete", "threads"];

function need(v: unknown, flag: string): string {
  if (typeof v !== "string" || !v) throw new AihubError(`${flag} is required`);
  return v;
}

/** aihub review show|post */
export async function run(argv: string[], ctx: Ctx): Promise<void> {
  const [sub, ...rest] = argv;
  const v = parseFlags(rest, {
    pr: { type: "string" },
    "comments-file": { type: "string" },
    "findings-file": { type: "string" },
    pick: { type: "string" },
    "max-files": { type: "string" },
    "max-diff-lines": { type: "string" },
    "no-diff": { type: "boolean" },
    json: { type: "boolean" },
  });
  if (sub === "show") {
    ctx.out(
      await reviewShow(ctx, {
        pr: need(v.pr, "--pr"),
        maxFiles: optInt(v["max-files"], "--max-files"),
        maxDiffLines: optInt(v["max-diff-lines"], "--max-diff-lines"),
        noDiff: !!v["no-diff"],
        json: !!v.json,
      }),
    );
  } else if (sub === "prepare") {
    ctx.out(await reviewPrepare(ctx, { pr: need(v.pr, "--pr"), maxFiles: optInt(v["max-files"], "--max-files"), maxDiffLines: optInt(v["max-diff-lines"], "--max-diff-lines"), json: !!v.json }));
  } else if (sub === "post" && !v["comments-file"]) {
    ctx.out(await reviewPostPicked(ctx, { pr: need(v.pr, "--pr"), findingsFile: v["findings-file"] as string | undefined, pick: v.pick as string | undefined, json: !!v.json }));
  } else if (sub === "post") {
    ctx.out(await reviewPost(ctx, { pr: need(v.pr, "--pr"), commentsFile: need(v["comments-file"], "--comments-file"), json: !!v.json }));
  } else throw new AihubError("usage: aihub review show|prepare --pr <n|url> | review post --pr <n> [--pick 1,3,5] [--findings-file f] | review post --pr <n> --comments-file <file.yaml>");
}

/**
 * aihub pr threads [--todo] [--pr <n>] [--json]: the review threads of the branch's pull request (open, and resolved ones that
 * were a to-do point) and what happened to each: its point and the point's state and note. Takes new threads onto the list.
 */
async function prThreadsTodo(ctx: Ctx, o: { pr?: string; json?: boolean }): Promise<string> {
  const [{ repoClient }, { resolvePr }, { getThreads }, rt, { chatListOf, readList }] = await Promise.all([
    import("../lib/context.js"),
    import("../lib/pr.js"),
    import("../lib/comments.js"),
    import("../lib/reviewTodos.js"),
    import("../lib/todo.js"),
  ]);
  const { root, client } = repoClient(ctx);
  const pr = (await resolvePr(ctx, client, root, o.pr)).pullRequestId;
  const threads = await getThreads(client, pr, undefined, true);
  const line = rt.reviewLine(rt.syncReviewTodos(ctx, pr, threads));
  const mine = chatListOf(ctx);
  const list = readList(mine ?? { key: "", label: "", file: "" });
  if (o.json) {
    const point = (id: number) => list.items.find((i) => i.review?.pr === pr && !i.review.repo && i.review.thread === id);
    const rows = threads.map((t) => ({ threadId: t.threadId, status: t.status, file: t.file, line: t.line, point: point(t.threadId) })).filter((x) => rt.isOpenThread(x) || x.point);
    return JSON.stringify({ pr, threads: rows.map((x) => ({ ...x, point: x.point ? { n: x.point.n, state: x.point.state, note: x.point.note } : undefined })) });
  }
  return [rt.threadsTodoText(pr, threads, list), line].filter(Boolean).join("\n");
}

/** aihub pr explain|complete (the other pr subcommands live in commands/pr.ts). */
export async function runPrExtra(argv: string[], ctx: Ctx): Promise<void> {
  const [sub, ...rest] = argv;
  const v = parseFlags(rest, {
    pr: { type: "string" },
    auto: { type: "boolean" },
    // the default now; still accepted so older skill texts and scripts keep working
    "delete-source": { type: "boolean" },
    "keep-branch": { type: "boolean" },
    squash: { type: "boolean" },
    todo: { type: "boolean" },
    json: { type: "boolean" },
  });
  if (sub === "threads") return void ctx.out(await prThreadsTodo(ctx, { pr: v.pr as string | undefined, json: !!v.json }));
  if (sub === "explain") return void ctx.out(await prExplain(ctx, { pr: v.pr as string | undefined, json: !!v.json }));
  if (sub !== "complete") throw new AihubError("usage: aihub pr explain [--pr <n>] | pr complete --pr <n> [--auto] [--squash] [--keep-branch]");
  ctx.out(await prComplete(ctx, { pr: need(v.pr, "--pr"), auto: !!v.auto, keepBranch: !!v["keep-branch"], squash: !!v.squash, json: !!v.json }));
}
