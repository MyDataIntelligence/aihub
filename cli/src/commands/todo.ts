import { readFileSync } from "node:fs";
import { parse } from "../lib/args.js";
import type { Ctx } from "../lib/context.js";
import { AihubError } from "../lib/errors.js";
import { addTodos, clearTodos, fullText, listFor, listText, nextLine, nextTodo, readList, setTodo, showTodos, summaryOf, type TodoChange, type TodoList } from "../lib/todo.js";

export const TODO_USAGE =
  'aihub todo add "<the user\'s own words for one thing>" ["<the next thing>" ...] [--check "<how you test it>"]... [--file <list.md>] [--first] [--instead <n>] [--job T1] [--paths <files it changes>] | list [--all] [--json] | next | start <n> [--paths <files it changes>] | done <n> [<n> ...] [--note "<result>"] | wait <n> --why "<what it waits for>" | drop <n> --why "<why>" | clear   [--id <story>|task-<slug> | --list <name>] [--json]\n' +
  "    The to-do list of this chat: every thing the user asks is one point, in the user's own words and in the order asked. More than one thing in a message, or a big one: add them all first, show the list once, then work it down without asking. A message of the user while you work is added (never replaces a point; --instead <n> only when the user says \"instead of\"; --first when the user says \"first this\"). Every answer is the whole list and the next step. End a turn only when no point is open: done (with the result), wait (a run, the user's answer) or drop (the user said so). --paths on add or start: the guidelines for those files come with the answer (once per task; aihub commit checks them after).\n" +
  "    The list belongs to the story (or free task) of this folder, else to the folder; it survives a summary and a new chat (aihub resume shows it) and is kept in the aihub config folder, never in a work folder. No git process, no network. A subagent's part: add the point with --job <its job>; the subagent itself writes its job (aihub jobs), not this list.";

/** `--file`: the list lines of a file ("- …", "1. …", "- [ ] …"), else its non-empty lines: one point each. */
function pointsOf(file: string): string[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8").replace(/^﻿/, "");
  } catch (e) {
    throw new AihubError(`--file ${file}: ${(e as Error).message}; or give the points as text: aihub todo add "<point>" "<point>"`);
  }
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const list = lines.map((l) => /^(?:[-*]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)(.+)$/.exec(l)?.[1]).filter((x): x is string => !!x);
  return list.length ? list : lines.filter((l) => l && !l.startsWith("#"));
}

/** "3", "#3", "3," -> 3. */
function numbers(args: string[], sub: string): number[] {
  const parts = args.flatMap((a) => a.split(",")).map((a) => a.trim().replace(/^#/, "")).filter(Boolean);
  const bad = parts.filter((a) => !/^\d+$/.test(a) || Number(a) < 1);
  if (!parts.length) throw new AihubError(`which point? aihub todo ${sub} <n> (the number in aihub todo list)`);
  if (bad.length) throw new AihubError(`'${bad[0]}' is no point number: aihub todo ${sub} <n> [<n> ...] takes the numbers of aihub todo list${sub === "start" ? '; files go in one --paths "a,b"' : ""}`);
  return parts.map(Number);
}

/**
 * aihub todo add|list|next|start|done|wait|drop|clear: the to-do list of the main agent (lib/todo.ts). Every answer is the whole
 * list and one line with the next step, so the model sees the list at every change without a second call.
 */
export async function run(argv: string[], ctx: Ctx): Promise<void> {
  const [sub, ...rest] = argv;
  // "show" is what an agent tries first: the same as list
  if (sub === "show") return run(["list", ...rest], ctx);
  if (!sub || !["add", "list", "next", "start", "done", "wait", "drop", "clear"].includes(sub)) throw new AihubError(`usage: ${TODO_USAGE}`);
  const p = parse(
    rest,
    {
      id: { type: "string" }, list: { type: "string" }, check: { type: "string", multiple: true }, file: { type: "string" }, first: { type: "boolean" }, instead: { type: "string" },
      job: { type: "string" }, note: { type: "string" }, why: { type: "string" }, reason: { type: "string" }, all: { type: "boolean" }, json: { type: "boolean" }, paths: { type: "string", multiple: true },
    },
    true,
  );
  const v = p.values;
  const ref = listFor(ctx, { id: v.id, list: v.list });
  const answer = (l: TodoList, lines: string[] = [], extra: Record<string, unknown> = {}) => {
    if (v.json) return void ctx.out(JSON.stringify({ list: l.key, label: l.label, rev: l.rev, ...summaryOf(l), items: l.items, ...extra }));
    ctx.out([...lines, v.all ? fullText(l) : listText(l), nextLine(l)].join("\n"));
  };
  // --paths: the files this point will change; their guidelines come with the answer, so no separate guidelines show
  // `start 4 --paths a.py b.py`: a file after --paths is a path, not a point number
  const loose = v.paths?.length && sub === "start" ? p.positionals.filter((x) => !/^#?\d+,?$/.test(x)) : [];
  const planned = [...(v.paths ?? []), ...loose].flatMap((x) => String(x).split(",")).map((x) => x.trim()).filter(Boolean);
  const rules = async (): Promise<string[]> => {
    if (!planned.length || (sub !== "add" && sub !== "start")) return [];
    try {
      return [(await import("../lib/guidelines.js")).guidelinesShow(ctx, { paths: planned })];
    } catch (e) {
      return [`guidelines: ${(e as Error).message}`];
    }
  };
  const said = async (c: TodoChange, lines: string[] = []) => {
    const g = await rules();
    return answer(c.list, [...c.notes.map((n) => `note: ${n}`), ...lines, ...g], { touched: c.touched, changed: c.changed, ...(g.length ? { guidelines: g.join("\n") } : {}) });
  };

  if (sub === "list") return said(showTodos(ctx, ref));
  if (sub === "add") {
    const texts = [...p.positionals, ...(v.file ? pointsOf(v.file) : [])];
    const instead = v.instead === undefined ? undefined : numbers([v.instead], "add --instead")[0];
    const before = readList(ref).items.some((i) => i.state === "doing" || i.state === "done");
    const c = addTodos(ctx, ref, { texts, checks: v.check, job: v.job, first: v.first, instead });
    const n = c.touched.length;
    // the plan: shown once; a point added while the work runs is said in one line and replaces nothing
    const line = !n ? [] : before ? [`added ${c.touched.join(", ")}${instead ? ` instead of ${instead}` : ", nothing replaced"}: tell the user in one line and go on`] : n > 1 ? ["plan: show this list to the user once, as it is, then work it down in this order without asking"] : [];
    return said(c, line);
  }
  if (sub === "next") {
    const c = nextTodo(ctx, ref);
    const item = c.list.items.find((i) => i.n === c.touched[0]);
    return said(c, item ? [`now ${item.n}, the user's words: ${item.text}${item.check ? `\ncheck: ${item.check}` : ""}`] : []);
  }
  if (sub === "clear") {
    const c = clearTodos(ctx, ref);
    return answer(c.list, [`removed ${c.removed} closed point(s)`], { removed: c.removed });
  }
  const ns = numbers(p.positionals.filter((x) => !loose.includes(x)), sub);
  if (sub === "start") {
    const c = setTodo(ctx, ref, ns, "doing", { job: v.job });
    const item = c.list.items.find((i) => i.n === ns[0]);
    return said(c, item ? [`now ${item.n}, the user's words: ${item.text}${item.check ? `\ncheck: ${item.check}` : ""}`] : []);
  }
  if (sub === "done") return said(setTodo(ctx, ref, ns, "done", { note: v.note ?? v.why ?? v.reason }));
  // --reason is what an agent types for --why
  const why = (v.why ?? v.reason ?? v.note)?.trim();
  if (!why) throw new AihubError(sub === "wait" ? `what does it wait for? aihub todo wait ${ns.join(" ")} --why "<the run, or the question to the user>"` : `why is it dropped? aihub todo drop ${ns.join(" ")} --why "<the user's words>" (only the user drops a point; a point you cannot finish waits: aihub todo wait)`);
  return said(setTodo(ctx, ref, ns, sub === "wait" ? "waiting" : "dropped", { note: why }));
}
