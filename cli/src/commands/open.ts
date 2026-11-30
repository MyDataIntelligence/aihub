import { parse } from "../lib/args.js";
import type { Ctx } from "../lib/context.js";
import { openEvent, openInVscode } from "../lib/open.js";

/**
 * aihub open --event ID | --last | --url aihub://open?event=ID [--print]: back to the session a watch event belongs to.
 * aihub open vscode [--folder <dir>]: this chat in a VS Code window on that folder (only when the user asks for it).
 */
export async function run(argv: string[], ctx: Ctx): Promise<void> {
  if (argv[0] === "vscode") {
    const o = parse(argv.slice(1), { folder: { type: "string" } }).values;
    return void ctx.out(openInVscode(ctx, { folder: o.folder as string | undefined }));
  }
  const v = parse(argv, { event: { type: "string" }, last: { type: "boolean" }, url: { type: "string" }, print: { type: "boolean" } }).values;
  ctx.out(openEvent(ctx, { event: v.event, last: v.last, url: v.url, print: v.print }));
}
