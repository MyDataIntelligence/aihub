import { parse } from "../lib/args.js";
import type { Ctx } from "../lib/context.js";
import { AihubError } from "../lib/errors.js";
import { resumeText } from "../lib/newChat.js";

/** aihub resume [--id <story>] [--json]: the handoff of the previous chat and where the work stands now; local only, few tokens. */
export async function run(argv: string[], ctx: Ctx): Promise<void> {
  const v = parse(argv, { id: { type: "string" }, json: { type: "boolean" } }).values;
  const id = v.id ? Number(/(\d+)/.exec(v.id)?.[1]) : undefined;
  if (v.id && !id) throw new AihubError(`--id ${v.id}: expected a story id`);
  const r = resumeText(ctx, { id });
  ctx.out(v.json ? JSON.stringify({ handoffFile: r.file ?? null, handoff: r.handoff ?? null, now: r.now ?? null, todo: r.todo ?? null }) : r.text);
}
