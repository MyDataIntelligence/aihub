import { parse } from "../lib/args.js";
import type { Ctx } from "../lib/context.js";
import { AihubError } from "../lib/errors.js";
import { budgetLine, budgetState, changeBudget, parsePercent, setBudget } from "../lib/budget.js";
import { where } from "../lib/newChat.js";

export const BUDGET_USAGE =
  "usage: aihub budget [show] [--json] | set <percent> | raise | off\n" +
  "  show     this chat's use as a % of the monthly GitHub Copilot allowance, the limit and how it is measured\n" +
  "  set      this chat's limit, e.g. aihub budget set 5% (default: chatBudgetPercentOfMonthlyCopilot in <config home>/settings.json)\n" +
  "  raise    after the limit was reached and the user said \"ga door\": the limit once more by the same step\n" +
  "  off      no limit for this chat (\"ga door zonder grens\")";

/** aihub budget [show|set <n%>|raise|off] [--json] */
export async function run(argv: string[], ctx: Ctx): Promise<void> {
  const p = parse(argv, { json: { type: "boolean" } }, true);
  const [sub = "show", value] = p.positionals;
  if (sub === "set") {
    if (!value) throw new AihubError("aihub budget set needs the limit, e.g. aihub budget set 5%");
    return void ctx.out(await setBudget(ctx, parsePercent(value)));
  }
  if (sub === "raise" || sub === "off") return void ctx.out(await changeBudget(ctx, sub));
  if (sub !== "show") throw new AihubError(BUDGET_USAGE);
  const r = await budgetState(ctx, { fresh: true });
  if (p.values.json) return void ctx.out(JSON.stringify({ budget: r.b ?? null, state: r.s ?? null }));
  let nl = false;
  try {
    nl = where(ctx).lang === "nl";
  } catch {
    /* English */
  }
  ctx.out(budgetLine(r.s, nl));
}
