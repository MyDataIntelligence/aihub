import { readFileSync } from "node:fs";
import { parse } from "../lib/args.js";
import type { Ctx } from "../lib/context.js";
import { AihubError } from "../lib/errors.js";
import { handoff } from "../lib/standup.js";

/**
 * aihub handoff [--to <name>] [--clipboard] [--wiki [--wiki-page <path>]] [--json]: my open work as a short markdown note (read-only unless --wiki).
 * aihub handoff --new-chat [--id <story>] [--text "..." | --text-file <file>] [--json]: a handoff for a new chat (local only) and the one line to paste there.
 */
/** The user's words for going on in a new chat (Dutch and English). */
const NEW_CHAT = /\b(nieuwe?\s+(sessie|chat|gesprek)|new\s+(chat|session|conversation))\b/i;

export async function run(argv: string[], ctx: Ctx): Promise<void> {
  const v = parse(argv, {
    to: { type: "string" }, clipboard: { type: "boolean" }, wiki: { type: "boolean" }, "wiki-page": { type: "string" }, json: { type: "boolean" },
    "new-chat": { type: "boolean" }, id: { type: "string" }, text: { type: "string" }, "text-file": { type: "string" },
  }).values;
  // "handoff --to 'nieuwe sessie'" is the new chat of the user himself, not a note for a colleague
  if (v["new-chat"] || (v.to && NEW_CHAT.test(v.to))) {
    const { handOver, shownPath } = await import("../lib/newChat.js");
    const id = v.id ? Number(/(\d+)/.exec(v.id)?.[1]) : undefined;
    if (v.id && !id) throw new AihubError(`--id ${v.id}: expected a story id`);
    let text = v.text;
    if (v["text-file"]) {
      try {
        text = readFileSync(v["text-file"], "utf8");
      } catch (e) {
        throw new AihubError(`--text-file ${v["text-file"]}: ${(e as Error).message}`);
      }
    }
    const h = handOver(ctx, { id, text });
    if (v.json) return void ctx.out(JSON.stringify({ file: h.file, line: h.line, text: h.text, pausedGoal: h.pausedGoal ?? null }));
    ctx.out(h.line);
    ctx.out(`(${shownPath(h.file)})`);
    ctx.out(`(agent: this chat is handed off${h.pausedGoal !== undefined ? " and its goal is paused" : ""}: finish the step you are on, give the line above to the user word for word and end your turn; start no new work in this chat)`);
    return;
  }
  ctx.out(await handoff(ctx, { to: v.to, clipboard: v.clipboard, wiki: v.wiki, wikiPage: v["wiki-page"], json: v.json }));
}
