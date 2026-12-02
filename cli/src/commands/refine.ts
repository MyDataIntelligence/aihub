import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { num, parse } from "../lib/args.js";
import type { Ctx } from "../lib/context.js";
import { AihubError } from "../lib/errors.js";
import { reopenCommand } from "../lib/idleChats.js";
import type { ApiRunner } from "../lib/opencodeApi.js";
import * as R from "../lib/refinement.js";
import * as C from "../lib/refineContext.js";
import { INLINE_MAX } from "./chat.js";

export const USAGE =
  "aihub refine <sub> --id <story> [--json]   (the refinement of a story the user reviews line by line; kept on this PC, never in a repository; it belongs to the opencode chat that wrote it, and comments go to that chat only)\n" +
  "  the agent:  ask   (how to write the next version, and the user's open comments)   |   write --file <refinement.json>   (the next version; lines keep their ids, the sent comments become processed)\n" +
  "  reading:    show [--check-session]   |   list [--local]   (your stories with the state of their refinement; --local: without Azure DevOps)\n" +
  "              context [--expand pr:<n>|story:<n>|all] [--refresh] [--budget <characters>]   (the feature above the story, its sister stories, their branches and pull requests, how it was done and tested before, the repositories, wiki pages and pipelines: a short text with sources, read-only; ask and request give it to the agent by themselves)\n" +
  '  the review: comment --item <line id|sec-<section>> --kind change|add|remove|note (--text "<t>" | --text-file <f>) [--quote "<words>" | --quote-file <f>]   |   comment --remove <comment id>\n' +
  '              verdict --item <id> --verdict approve|reject|none   |   answer --item <question id> (--text "<t>" | --text-file <f>)\n' +
  "  to the chat: request [--session <id> | --new-chat [--folder <dir>]] [--title <t>] [--state <s>]   (asks the chat to write the first version)\n" +
  '              send   (the open comments, to the chat of this refinement)   |   take-back   |   approve [--note "<t>" | --note-file <f>]   (starts the story run in that chat)   |   reopen\n' +
  "  the chat:   session (--resume | --attach <session> | --new-chat [--folder <dir>])   (only when the user chooses: a closed or missing chat is never replaced by itself)";

const SUBS = ["ask", "write", "show", "context", "list", "comment", "verdict", "answer", "request", "send", "take-back", "approve", "reopen", "session"];

function textOf(v: Record<string, unknown>, flag: string): string | undefined {
  const file = v[`${flag}-file`] as string | undefined;
  if (file !== undefined) {
    try {
      return readFileSync(file, "utf8").replace(/^﻿/, "").replace(/\r\n/g, "\n").trim();
    } catch (e) {
      throw new AihubError(`--${flag}-file ${file}: ${(e as Error).message}`);
    }
  }
  return typeof v[flag] === "string" ? (v[flag] as string) : undefined;
}

/** `{story, refs, comments}` for the page, with what happened to the message when one was sent. */
const jsonOf = (r: R.Refinement, extra: Record<string, unknown> = {}) => JSON.stringify({ ...R.viewOf(r), ...extra });

/** The comments that went along with a delivery are sent; a delivery that failed marks them not delivered, with the reason. */
function markSent(r: R.Refinement, list: R.Comment[], d: R.Delivery, now: number): void {
  for (const c of list) {
    if (d.delivered) {
      c.status = "sent";
      c.sentAt = new Date(now).toISOString();
      delete c.reason;
    } else {
      c.status = "not_delivered";
      c.reason = REASON[d.reason];
    }
  }
}

/**
 * A message to the chat of the refinement, with the state it leads to. The state is written first: the chat may answer (write
 * the next version) before this command ends, and that write must stay. Not delivered: the state goes back and the comments
 * say why. The answer is the refinement as it is on disk afterwards.
 */
function sendToChat(env: NodeJS.ProcessEnv, r: R.Refinement, text: string, mine: R.Comment[], status: R.RefinementStatus, now: number, api?: ApiRunner): { r: R.Refinement; d: R.Delivery } {
  const before = { status: r.status, requestedAt: r.requestedAt };
  markSent(r, mine, { delivered: true, session: r.session?.id ?? "" }, now);
  r.status = status;
  if (status === "waiting_agent") r.requestedAt = new Date(now).toISOString();
  R.saveRefinement(env, r, now);
  const d = R.deliver(env, r, text, api);
  if (d.delivered) return { r: R.readRefinement(env, r.storyId) ?? r, d };
  r.status = before.status;
  if (before.requestedAt) r.requestedAt = before.requestedAt;
  else delete r.requestedAt;
  markSent(r, mine, d, now);
  for (const c of mine) delete c.sentAt;
  R.saveRefinement(env, r, now);
  return { r, d };
}

const REASON: Record<R.DeliveryReason, string> = { noSession: "no chat chosen", sessionClosed: "the chat is closed", sessionGone: "the chat no longer exists", opencodeUnreachable: "opencode did not answer" };

/** Title, state and the first lines of a story the caller did not name (one read of Azure DevOps; nothing when it cannot be read). */
async function storyFacts(ctx: Ctx, id: number): Promise<{ title?: string; state?: string; description?: string }> {
  try {
    const core = await import("../lib/stories/core.js");
    const read = await import("../lib/stories/read.js");
    const it = await read.storyShow(await core.storiesForItem(ctx, core.storiesOf(ctx, {}, false), id), id);
    const first = it.sections.find((x) => x.markdown.trim())?.markdown.replace(/\s+/g, " ").trim() ?? "";
    return { title: it.title, state: it.state, description: first.length > 300 ? `${first.slice(0, 299)}…` : first };
  } catch {
    return {};
  }
}

/** The context package of a story, read from Azure DevOps (or the one read less than two minutes ago). */
async function contextOf(ctx: Ctx, id: number, refresh = false): Promise<C.RefineContext> {
  const kept = refresh ? undefined : C.freshContext(ctx.env, id, (ctx.now ?? Date.now)());
  if (kept) return kept;
  const core = await import("../lib/stories/core.js");
  return C.refineContext(await core.storiesForItem(ctx, core.storiesOf(ctx, { refresh }, false), id), id, { refresh });
}

/** The same for the agent's instructions: a story whose context cannot be read is refined from the story alone, and says so. */
async function contextBlock(ctx: Ctx, id: number): Promise<{ text: (budget: number) => string; pointer: string }> {
  try {
    const c = await contextOf(ctx, id);
    return { text: (budget) => `${C.contextText(c, budget)}\n${C.USE_CONTEXT}`, pointer: `Read the context of the feature first (one call, a short text): aihub refine context --id ${id}. ${C.USE_CONTEXT}` };
  } catch (e) {
    const line = `The context of the feature (sister stories, earlier pull requests) could not be read: ${String((e as Error).message).split("\n")[0].replace(/^aihub:\s*/, "")}. Refine from the story alone and say so in one risk line.`;
    return { text: () => line, pointer: line };
  }
}

/** Your stories from Azure DevOps with the refinements of this PC; when Azure DevOps cannot be read, the refinements alone. */
async function list(ctx: Ctx, local: boolean): Promise<{ stories: unknown[]; comments: unknown[]; problem?: string }> {
  const mine = R.listRefinements(ctx.env);
  const rows = new Map<number, ReturnType<typeof R.viewOf>["story"]>();
  let problem: string | undefined;
  if (!local) {
    try {
      const core = await import("../lib/stories/core.js");
      const read = await import("../lib/stories/read.js");
      const got = await read.storyList(core.storiesOf(ctx, {}), { view: "mine" });
      for (const it of got.items) rows.set(it.id, R.viewOf(R.openRefinement(ctx.env, it.id, { title: it.title, state: it.state }, (ctx.now ?? Date.now)())).story);
    } catch (e) {
      problem = `Your stories could not be read from Azure DevOps (${String((e as Error).message).split("\n")[0].replace(/^aihub:\s*/, "")}); these are the stories refined on this PC.`;
    }
  }
  // a story refined here that is not (or no longer) assigned to the user stays in the list
  for (const r of mine) if (!rows.has(r.storyId)) rows.set(r.storyId, R.viewOf(r).story);
  const order = (s: { status: string }) => ["waiting_user", "waiting_agent", "running", "ready", "new"].indexOf(s.status);
  const stories = [...rows.values()].sort((a, b) => order(a) - order(b) || b.number - a.number);
  return { stories, comments: mine.flatMap((r) => R.viewOf(r).comments), ...(problem ? { problem } : {}) };
}

/**
 * aihub refine: the refinement of a story as a review. The agent writes versions (`ask`, `write`); the user approves,
 * rejects or comments per line (`comment`, `verdict`, `answer`); `send` and `approve` go to the chat that wrote it.
 */
export async function run(argv: string[], ctx: Ctx, api?: ApiRunner): Promise<void> {
  const [sub, ...rest] = argv;
  if (!sub || !SUBS.includes(sub)) throw new AihubError(`usage: ${USAGE}`);
  const { values: v, positionals } = parse(
    rest,
    {
      id: { type: "string" },
      json: { type: "boolean" },
      file: { type: "string" },
      "check-session": { type: "boolean" },
      expand: { type: "string" },
      refresh: { type: "boolean" },
      budget: { type: "string" },
      local: { type: "boolean" },
      item: { type: "string" },
      kind: { type: "string" },
      text: { type: "string" },
      "text-file": { type: "string" },
      quote: { type: "string" },
      "quote-file": { type: "string" },
      remove: { type: "string" },
      verdict: { type: "string" },
      session: { type: "string" },
      "new-chat": { type: "boolean" },
      folder: { type: "string" },
      title: { type: "string" },
      state: { type: "string" },
      note: { type: "string" },
      "note-file": { type: "string" },
      resume: { type: "boolean" },
      attach: { type: "string" },
    },
    true,
  );
  try {
    await answer(sub, v, positionals, ctx, api);
  } catch (e) {
    // a program that reads --json gets the reason as JSON too
    if (v.json) ctx.out(JSON.stringify({ error: { message: String((e as Error).message).replace(/^aihub:\s*/, "") } }));
    throw e;
  }
}

async function answer(sub: string, v: Record<string, unknown>, positionals: string[], ctx: Ctx, api?: ApiRunner): Promise<void> {
  const now = (ctx.now ?? Date.now)();
  const env = ctx.env;
  if (sub === "list") {
    const l = await list(ctx, !!v.local);
    if (v.json) return void ctx.out(JSON.stringify(l));
    if (l.problem) ctx.out(l.problem);
    const rows = l.stories as ReturnType<typeof R.viewOf>["story"][];
    return void ctx.out(rows.length ? rows.map((s) => `${s.number}  ${s.status.replace("_", " ")}${s.currentVersion ? ` (v${s.currentVersion})` : ""}  ${s.title}`).join("\n") : "no stories assigned to you, and no refinement on this PC");
  }
  const id = num(v.id ?? positionals[0], "--id");
  if (!id) throw new AihubError(`aihub refine ${sub} needs the story: --id <number>`);
  const own = env.OPENCODE_SESSION_ID?.trim() || undefined;
  const save = (r: R.Refinement) => R.saveRefinement(env, r, now);
  // a new chat works in --folder, else in the folder the command runs in
  const folderOf = () => {
    const folder = resolve(ctx.cwd, (v.folder as string | undefined) ?? ".");
    if (!existsSync(folder)) throw new AihubError(`--folder ${v.folder} does not exist`);
    return folder;
  };

  switch (sub) {
    case "show": {
      const r = R.needRefinement(env, id);
      const session = v["check-session"] && r.session ? R.sessionState(env, r.session, api) : undefined;
      if (v.json) return void ctx.out(jsonOf(r, session ? { sessionState: session } : {}));
      ctx.out(R.showText(r));
      // the context read for this story goes along while it is being refined (a local file, no request)
      const kept = r.status === "ready" || r.status === "running" ? undefined : C.storedContext(env, id);
      if (kept) ctx.out(`${C.contextText(kept, 3500)}\n${C.USE_CONTEXT}`);
      if (session) ctx.out(`chat ${session.title ? `"${session.title}" ` : ""}(${session.id}): ${session.state}${session.detail ? `, ${session.detail}` : ""}`);
      return;
    }
    case "context": {
      const c = await contextOf(ctx, id, !!v.refresh);
      if (v.json) return void ctx.out(JSON.stringify(c));
      const what = String(v.expand ?? "").trim().toLowerCase();
      if (!what) return void ctx.out(C.contextText(c, v.budget ? Math.max(1000, num(v.budget, "--budget") ?? C.CONTEXT_BUDGET) : C.CONTEXT_BUDGET));
      const m = /^(pr|story|feature)(?::!?#?(\d+))?$/.exec(what);
      if (what === "all") {
        const { saveOutput } = await import("../lib/aihubDir.js");
        const all = C.fullText(c);
        const file = saveOutput(ctx.cwd, `refine-context-${id}.txt`, all);
        return void ctx.out(file ? `the whole context of story ${id} (${all.length} characters, ${c.prs.length} pull requests, ${c.siblings.length} sister stories) is in ${file}; read or search only the part you need` : all);
      }
      if (!m || (m[1] !== "feature" && !m[2])) throw new AihubError("--expand is pr:<number>, story:<number>, feature or all");
      if (m[1] === "pr") return void ctx.out(C.expandPr(c, Number(m[2])));
      if (m[1] === "feature" && !c.feature) return void ctx.out(`story ${id} has no feature above it`);
      return void ctx.out(C.expandStory(c, m[1] === "feature" ? c.feature!.id : Number(m[2])));
    }
    case "ask": {
      const r = R.openRefinement(env, id, { title: v.title as string | undefined, state: v.state as string | undefined }, now);
      if (r.status === "ready" || r.status === "running") throw new AihubError(`refinement v${r.currentVersion} of story ${id} is approved; a new version needs the user to reopen it (aihub refine reopen --id ${id})`);
      if (r.session && own && r.session.id !== own) throw new AihubError(`the refinement of story ${id} belongs to another chat (${r.session.id}), which gets the user's comments. This chat takes it over only when the user says so: aihub refine session --id ${id} --attach ${own}`);
      if (!r.session && own) r.session = { id: own, boundAt: new Date(now).toISOString() };
      // the comments are in this answer: the chat has them now
      const mine = r.comments.filter(R.isUnsent);
      if (r.session) markSent(r, mine, { delivered: true, session: r.session.id }, now);
      const pending = r.comments.filter(R.isPending);
      r.status = "waiting_agent";
      r.requestedAt = new Date(now).toISOString();
      save(r);
      const lines = [...(pending.length ? [`The user's comments on v${r.currentVersion}:`, ...R.commentLines(r, pending)] : []), ...R.writeInstructions(r, (await contextBlock(ctx, id)).text(C.CONTEXT_BUDGET))];
      return void ctx.out(v.json ? jsonOf(r, { instructions: lines.join("\n") }) : lines.join("\n"));
    }
    case "write": {
      if (!v.file) throw new AihubError(`aihub refine write needs --file <refinement.json>; the form: ${R.versionForm()}`);
      let input: R.VersionInput;
      try {
        input = JSON.parse(readFileSync(v.file as string, "utf8").replace(/^﻿/, "")) as R.VersionInput;
      } catch (e) {
        throw new AihubError(`--file ${v.file} is not JSON (${(e as Error).message.split("\n")[0]}); the form: ${R.versionForm()}`);
      }
      const r = R.openRefinement(env, id, { title: v.title as string | undefined, state: v.state as string | undefined }, now);
      // a source must be in the context read for this story: a pull request or criterion the agent made up is not shown as one
      const madeUp = C.dropUnknownSources(C.storedContext(env, id), input.sections);
      const made = R.addVersion(r, input, own, now);
      save(r);
      const done = r.comments.filter((c) => c.processedInVersion === made.version).length;
      return void ctx.out(v.json ? jsonOf(r) : `refinement v${made.version} of story ${id} written (${made.sections.criteria?.length ?? 0} acceptance criteria${made.changes.length ? `, ${made.changes.length} changes` : ""}${done ? `, ${done} comment${done === 1 ? "" : "s"} processed` : ""}${madeUp.length ? `; ${madeUp.length} source${madeUp.length === 1 ? "" : "s"} left out, not in the context of the story (${[...new Set(madeUp)].slice(0, 5).join(", ")})` : ""}); the user reviews it line by line (the Refine page, or aihub refine show --id ${id}) and the comments come back into this chat: end your turn`);
    }
    case "comment": {
      const r = R.needRefinement(env, id);
      if (v.remove) R.removeComment(r, v.remove as string);
      else {
        if (!v.item) throw new AihubError("aihub refine comment needs --item <line id> (or --remove <comment id>)");
        R.addComment(r, { itemId: v.item as string, kind: (v.kind as string | undefined) ?? "change", text: textOf(v, "text") ?? "", quote: textOf(v, "quote") }, now);
      }
      save(r);
      return void ctx.out(v.json ? jsonOf(r) : v.remove ? `comment ${v.remove} removed` : `comment added on ${v.item}; send the open comments: aihub refine send --id ${id}`);
    }
    case "verdict": {
      const r = R.needRefinement(env, id);
      if (!v.item || !v.verdict) throw new AihubError("aihub refine verdict needs --item <id> --verdict approve|reject|none");
      R.setVerdict(r, v.item as string, v.verdict as string, now);
      save(r);
      return void ctx.out(v.json ? jsonOf(r) : `${v.item}: ${v.verdict}`);
    }
    case "answer": {
      const r = R.needRefinement(env, id);
      if (!v.item) throw new AihubError("aihub refine answer needs --item <question id>");
      R.answerQuestion(r, v.item as string, textOf(v, "text") ?? "", now);
      save(r);
      return void ctx.out(v.json ? jsonOf(r) : `answer kept for ${v.item}; send it: aihub refine send --id ${id}`);
    }
    case "request": {
      const r = R.openRefinement(env, id, { title: v.title as string | undefined, state: v.state as string | undefined, ...(v.title || R.readRefinement(env, id) ? {} : await storyFacts(ctx, id)) }, now);
      if (r.status === "ready" || r.status === "running") throw new AihubError(`refinement v${r.currentVersion} of story ${id} is approved; reopen it first: aihub refine reopen --id ${id}`);
      if (v.session) R.attachSession(r, v.session as string, now, api);
      else if (v["new-chat"]) R.newSession(r, folderOf(), now, api);
      const next = r.currentVersion + 1;
      const sent = sendToChat(env, r, R.requestText(r, await contextBlock(ctx, id), INLINE_MAX), [], "waiting_agent", now, api);
      return void ctx.out(v.json ? jsonOf(sent.r, { delivery: sent.d }) : sent.d.delivered ? `asked the chat ${sent.d.session} to write v${next} of story ${id}` : sent.d.message);
    }
    case "send": {
      const r = R.needRefinement(env, id);
      if (!R.currentOf(r)) throw new AihubError(`story ${id} has no refinement yet; ask for one: aihub refine request --id ${id}`);
      if (r.status === "ready" || r.status === "running") throw new AihubError(`refinement v${r.currentVersion} of story ${id} is approved; reopen it first: aihub refine reopen --id ${id}`);
      const mine = r.comments.filter(R.isUnsent);
      if (!mine.some((c) => c.kind !== "approve")) throw new AihubError(`nothing to send: add a comment or answer a question first (aihub refine comment --id ${id} --item <line id> --text "<what must change>")`);
      const next = r.currentVersion + 1;
      const sent = sendToChat(env, r, R.commentsText(r, mine, INLINE_MAX), mine, "waiting_agent", now, api);
      return void ctx.out(v.json ? jsonOf(sent.r, { delivery: sent.d }) : sent.d.delivered ? `${mine.length} comment${mine.length === 1 ? "" : "s"} sent to the chat ${sent.d.session}; it writes v${next}` : sent.d.message);
    }
    case "take-back": {
      const r = R.needRefinement(env, id);
      if (r.status !== "waiting_agent") throw new AihubError(`story ${id} is not with the agent (${r.status.replace("_", " ")}); nothing to take back`);
      r.status = r.currentVersion ? "waiting_user" : "new";
      for (const c of r.comments) if (c.status === "sent") c.status = "open";
      // the chat hears it when it can be reached; taking back does not depend on that
      save(r);
      const d = R.deliver(env, r, `Stop refining story ${id}: the user took it back. Write no new version until the user sends the comments again.`, api);
      return void ctx.out(v.json ? jsonOf(r, { delivery: d }) : `story ${id} taken back${d.delivered ? "; the chat was told to stop" : ""}`);
    }
    case "approve": {
      const r = R.needRefinement(env, id);
      if (r.status === "running") throw new AihubError(`story ${id} already runs from refinement v${r.agreedSummary?.version ?? r.currentVersion}; change it: aihub refine reopen --id ${id}`);
      if (r.status === "waiting_agent") throw new AihubError(`the agent is still writing v${r.currentVersion + 1} of story ${id}; wait for it, or take the story back first (aihub refine take-back --id ${id})`);
      // approved before, but the chat did not get it: the same agreement is sent again
      if (r.status !== "ready" || !r.agreedSummary) R.agree(r, textOf(v, "note") ?? "", now);
      const mine = r.comments.filter(R.isUnsent);
      const { r: after, d } = sendToChat(env, r, R.runText(r, INLINE_MAX), mine, "running", now, api);
      return void ctx.out(v.json ? jsonOf(after, { delivery: d }) : d.delivered ? `refinement v${r.currentVersion} of story ${id} approved; the story run starts in the chat ${d.session}` : `refinement v${r.currentVersion} of story ${id} is approved, but the run did not start: ${d.message}`);
    }
    case "reopen": {
      const r = R.needRefinement(env, id);
      if (r.status !== "ready" && r.status !== "running") throw new AihubError(`refinement v${r.currentVersion} of story ${id} is not approved (${r.status.replace("_", " ")}); nothing to reopen`);
      const ran = r.status === "running";
      r.status = "waiting_user";
      delete r.agreedSummary;
      // what went along as an instruction is an open comment again
      for (const c of r.comments) if (c.status === "sent") c.status = "open";
      save(r);
      const d = ran ? R.deliver(env, r, `Stop the run of story ${id}: the user reopened the refinement for changes. Finish the step you are in, start no new one, and say in one line where it stands.`, api) : undefined;
      return void ctx.out(v.json ? jsonOf(r, d ? { delivery: d } : {}) : `story ${id} reopened for changes${d?.delivered ? "; the chat was told to stop the run" : ""}`);
    }
    case "session": {
      const r = R.needRefinement(env, id);
      const chosen = [v.resume, v.attach, v["new-chat"]].filter(Boolean).length;
      if (chosen !== 1) throw new AihubError("aihub refine session needs one of --resume, --attach <session>, --new-chat --folder <dir>");
      if (v.resume) {
        if (!r.session) throw new AihubError(`the refinement of story ${id} has no chat to resume; choose one: --attach <session> or --new-chat --folder <dir>`);
        r.session.resumedAt = new Date(now).toISOString();
        save(r);
        const open = reopenCommand({ session: r.session.id, directory: r.session.folder });
        return void ctx.out(v.json ? jsonOf(r, { open }) : `the refinement of story ${id} goes on in its own chat ${r.session.id}; show it: ${open}`);
      }
      const from = r.session;
      if (v.attach) R.attachSession(r, v.attach as string, now, api);
      else R.newSession(r, folderOf(), now, api);
      save(r);
      const d = R.deliver(env, r, R.handoffText(r, from && from.id !== r.session!.id ? from : undefined), api);
      const open = reopenCommand({ session: r.session!.id, directory: r.session!.folder });
      return void ctx.out(v.json ? jsonOf(r, { delivery: d, open }) : `the refinement of story ${id} now belongs to the chat ${r.session!.id}${d.delivered ? " (it got the handoff)" : `; the handoff was not delivered: ${d.message}`}; show it: ${open}`);
    }
  }
}
