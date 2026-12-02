import { readFileSync } from "node:fs";
import { parse } from "../lib/args.js";
import { callerMode } from "../lib/chatMode.js";
import type { Ctx } from "../lib/context.js";
import { AihubError } from "../lib/errors.js";
import { addTodos, changeText, chatListOf, clearTodos, dropAll, fullText, LIST_EMPTY, listFor, listText, nextLine, nextTodo, readList, setTodo, summaryOf, takeTodos, type TodoChange, type TodoList } from "../lib/todo.js";

export const TODO_USAGE =
  'aihub todo add "<the user\'s own words for one order>" ["<the next order>" ...] [--check "<how you test it>"]... [--file <list.md>] [--first] [--instead <n>] [--job T1] [--paths <files it changes>] | list [--all] [--json] | done <n> [<n> ...] [--note "<result>"] | wait <n> --why "<what it waits for>" | drop <n> --why "<why>" | drop --all | take [--from <session>] | next | start <n> [--paths <files>] | clear   [--json]\n' +
  '    The to-do list of this chat. It is off until the user asks for one ("maak een takenlijst", "zet dit op een lijst", "plan dit eerst"); without a list one request is one task and a later message steers it. On: one point per order (a question, a confirmation, a correction or an image is no point; a correction changes the work on its point), every text is one point (no description as a second text). Close a point in one call: done <n> --note "<result>" (no start first; several: done 2 3). An answer is the head, the points it touched and the next step; the whole list: list. "Negeer de taken": drop --all (the list is off again). --paths on add or start: the guidelines for those files come with the answer.\n' +
  "    The list is of this chat only (its session id; without one there is no list): a new chat starts empty. The open points of an earlier chat come along only when the user asks: take (or aihub resume). Kept in the aihub config folder, never in a work folder. No git process, no network. A subagent has no list (it writes its job: aihub jobs).";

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
 * aihub todo add|list|done|wait|drop|take|next|start|clear: the to-do list of this chat (lib/todo.ts), only when the user asked
 * for one. `add` and `list` answer with the whole list, a change with the head and the points it touched; every answer ends
 * with one line with the next step.
 */
export async function run(argv: string[], ctx: Ctx): Promise<void> {
  const [sub, ...rest] = argv;
  // "show" is what an agent tries first: the same as list
  if (sub === "show") return run(["list", ...rest], ctx);
  if (!sub || !["add", "list", "next", "start", "done", "wait", "drop", "clear", "take"].includes(sub)) throw new AihubError(`usage: ${TODO_USAGE}`);
  const p = parse(
    rest,
    {
      from: { type: "string" }, check: { type: "string", multiple: true }, file: { type: "string" }, first: { type: "boolean" }, instead: { type: "string" },
      job: { type: "string" }, note: { type: "string" }, why: { type: "string" }, reason: { type: "string" }, all: { type: "boolean" }, json: { type: "boolean" }, paths: { type: "string", multiple: true },
    },
    true,
  );
  const v = p.values;
  // a read without a chat (no session id) is a fact, not an error: there is no list
  if (sub === "list" && !chatListOf(ctx)) return void ctx.out(v.json ? JSON.stringify({ list: null, total: 0, done: 0, open: 0, waiting: 0, items: [] }) : LIST_EMPTY);
  if (sub === "add" || sub === "take") {
    const off = callerMode(ctx);
    if (off) throw new AihubError(`aihub is off for this chat (the user said: "${off.words.slice(0, 80)}"): no to-do list. Do the request with your own tools and say what was done`);
  }
  const ref = listFor(ctx);
  // `whole`: the list itself (add, list); else the head and the points the change touched
  const answer = (l: TodoList, lines: string[] = [], extra: Record<string, unknown> = {}, whole = true) => {
    if (v.json) return void ctx.out(JSON.stringify({ list: l.key, label: l.label, rev: l.rev, ...summaryOf(l), items: l.items, ...extra }));
    const body = v.all ? fullText(l) : whole ? listText(l) : changeText(l, (extra.touched as number[] | undefined) ?? []);
    ctx.out([...lines, body, nextLine(l)].filter(Boolean).join("\n"));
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
  const said = async (c: TodoChange, lines: string[] = [], whole = false) => {
    const g = await rules();
    return answer(c.list, [...c.notes.map((n) => `note: ${n}`), ...lines, ...g], { touched: c.touched, changed: c.changed, ...(g.length ? { guidelines: g.join("\n") } : {}) }, whole);
  };

  if (sub === "list") return answer(readList(ref));
  if (sub === "take") {
    const t = takeTodos(ctx, v.from);
    if (!t) return void ctx.out(v.json ? JSON.stringify({ taken: 0 }) : `no earlier chat has open points${v.from ? ` (chat ${v.from})` : ""}: nothing was taken over\n${nextLine(readList(ref))}`);
    return said(t.change, [`taken over ${t.change.touched.length} point(s) of the earlier chat ${t.from}; they are closed there`], true);
  }
  if (sub === "drop" && v.all) {
    const n = dropAll(ctx, ref);
    return void ctx.out(v.json ? JSON.stringify({ dropped: n, list: null }) : `the to-do list of this chat is gone (${n} point(s) that were not closed): off again. Go on with what the user asks now, without a list.`);
  }
  if (sub === "add") {
    const texts = [...p.positionals, ...(v.file ? pointsOf(v.file) : [])];
    const instead = v.instead === undefined ? undefined : numbers([v.instead], "add --instead")[0];
    const before = readList(ref).items.some((i) => i.state === "doing" || i.state === "done");
    const c = addTodos(ctx, ref, { texts, checks: v.check, job: v.job, first: v.first, instead });
    const n = c.touched.length;
    // the plan: shown once; a point added while the work runs is said in one line and replaces nothing
    const line = !n ? [] : before ? [`added ${c.touched.join(", ")}${instead ? ` instead of ${instead}` : ", nothing replaced"}: tell the user in one line and go on`] : ["plan: show this list to the user once, as it is, then work it down; what the user says on the way goes first"];
    return said(c, line, !before);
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
  if (!why) throw new AihubError(sub === "wait" ? `what does it wait for? aihub todo wait ${ns.join(" ")} --why "<the run, or the question to the user>"` : `why is it dropped? aihub todo drop ${ns.join(" ")} --why "<the user's words>" (only the user drops a point; "negeer de taken": aihub todo drop --all; a point you cannot finish waits: aihub todo wait)`);
  return said(setTodo(ctx, ref, ns, sub === "wait" ? "waiting" : "dropped", { note: why }));
}
