import { readFileSync } from "node:fs";
import { parse } from "../lib/args.js";
import type { Ctx } from "../lib/context.js";
import { AihubError } from "../lib/errors.js";
import { handoff } from "../lib/standup.js";

/**
 * aihub handoff [--to <name>] [--clipboard] [--wiki [--wiki-page <path>]] [--json]: my open work as a short markdown note (read-only unless --wiki).
 * aihub handoff --new-chat [--id <story>] [--text "..." | --text-file <file>] [--json]: a handoff for a new chat (local only) and the one line to paste there.
 */
export async function run(argv: string[], ctx: Ctx): Promise<void> {
  const v = parse(argv, {
    to: { type: "string" }, clipboard: { type: "boolean" }, wiki: { type: "boolean" }, "wiki-page": { type: "string" }, json: { type: "boolean" },
    "new-chat": { type: "boolean" }, id: { type: "string" }, text: { type: "string" }, "text-file": { type: "string" },
  }).values;
  if (v["new-chat"]) {
    const { writeHandoff } = await import("../lib/newChat.js");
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
    const h = writeHandoff(ctx, { id, text });
    if (v.json) return void ctx.out(JSON.stringify({ file: h.file, line: h.line, text: h.text }));
    ctx.out(h.line);
    ctx.out(`(${h.file})`);
    return;
  }
  ctx.out(await handoff(ctx, { to: v.to, clipboard: v.clipboard, wiki: v.wiki, wikiPage: v["wiki-page"], json: v.json }));
}
