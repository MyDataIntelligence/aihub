import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "../lib/args.js";
import { configHome } from "../lib/configHome.js";
import type { Ctx } from "../lib/context.js";
import { AihubError } from "../lib/errors.js";
import type { JobQuestion } from "../lib/jobs.js";
import { budgetFile } from "../lib/budget.js";
import { folderKey } from "../lib/newChat.js";
import { answerSession } from "../lib/opencodeApi.js";
import { answerValue } from "./jobs.js";
import { chatMode } from "../lib/chatMode.js";
import { headLine, readList, readPointer, summaryOf } from "../lib/todo.js";

const USAGE = "usage: aihub session status --folder <dir> [--folder <dir2> ...] [--json] | answer --folder <dir> [--session <subagent session>] [--choice <n> | --text-file <file>] [--json]";

interface AgentStatus {
  schema: 1;
  directory: string;
  session: string;
  state: "working" | "waiting" | "done" | "error";
  waitingFor?: "input" | "approval";
  /** chats of this folder that were not continued by themselves after a server restart (they waited, were left for hours, or are big) */
  notResumed?: { session: string; reason: "question" | "idle" | "big"; line: string; at: string }[];
  question?: JobQuestion;
  error?: string;
  last?: string;
  updatedAt: string;
  /** the chat is big: the plugin's suggestion of a new chat, again each time the chat grew by another 50K tokens */
  newChat?: { contextTokens: number; line: string };
  /** the subagents of this agent (opencode's subagent tool), newest first */
  children?: ChildStatus[];
}

interface ChildStatus {
  session: string;
  agent?: string;
  title?: string;
  state: "running" | "waiting" | "done" | "error";
  question?: JobQuestion;
  error?: string;
  last?: string;
  /** progress from opencode's tool events: the last tool with a short goal, the number of tool steps, when it last did something */
  action?: string;
  tools?: number;
  activeAt?: string;
  /** the job of the board it works on and its milestone notes (its own `aihub jobs update --note`), newest last */
  job?: string;
  board?: string;
  notes?: { at: string; text: string }[];
  startedAt: string;
  updatedAt: string;
}

/** "45s", "4m", "1h 5m". */
export const ago = (ms: number): string => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ""}`;
};

/** A subagent quiet this long (no tool event) is marked quiet in the line. */
export const QUIET_MS = 3 * 60 * 1000;

/** One line per subagent for the user: what it is, how long it runs and how long it is quiet, its last action, steps and note. */
export function childLine(k: ChildStatus, nowMs: number): string {
  const name = `${k.agent ?? "subagent"}${k.title ? ` - ${k.title}` : ""}${k.job ? ` (${k.job})` : ""}`;
  if (k.question) return `  ${k.state} ${name}: ${k.question.text} (aihub session answer --session ${k.session})`;
  if (k.state === "done" || k.state === "error") return `  ${k.state} ${name}${k.error ? `: ${k.error}` : k.last ? `: ${k.last}` : ""}${k.tools ? ` · ${k.tools} steps` : ""}`;
  const start = Date.parse(k.startedAt);
  const active = Date.parse(k.activeAt ?? k.updatedAt);
  const quiet = Number.isFinite(active) ? nowMs - active : NaN;
  const time = [Number.isFinite(start) ? `running ${ago(nowMs - start)}` : "", Number.isFinite(quiet) && quiet >= 30_000 ? `quiet ${ago(quiet)}${quiet >= QUIET_MS ? " (!)" : ""}` : ""].filter(Boolean).join(", ");
  const note = k.notes?.length ? k.notes[k.notes.length - 1].text : undefined;
  return `  ${k.state} ${name}${[time, k.tools ? `${k.tools} steps` : "", k.action ? `last: ${k.action}` : "", note ? `note: ${note}` : !k.action && k.last ? k.last : ""].filter(Boolean).map((p) => ` · ${p}`).join("")}`;
}

/** The agent status the opencode 2.0 plugin keeps for a folder (`<config home>/sessions/<key>.agent.json`). */
export const agentStatusFile = (env: NodeJS.ProcessEnv, folder: string) => join(configHome(env), "sessions", `${folderKey(folder)}.agent.json`);

function readStatus(env: NodeJS.ProcessEnv, folder: string): AgentStatus | undefined {
  try {
    return JSON.parse(readFileSync(agentStatusFile(env, folder), "utf8").replace(/^\uFEFF/, "")) as AgentStatus;
  } catch {
    return undefined;
  }
}

/** The budget note of the chat in `folder` (`<config home>/sessions/<key>.budget.json`), when a budget is set. */
function readBudgetNote(env: NodeJS.ProcessEnv, folder: string): { level: string; limit: number; chatPercent?: number; monthPercent?: number; at: string } | undefined {
  try {
    const b = JSON.parse(readFileSync(budgetFile(env, folder), "utf8")) as { limit: number; state?: { level: string; chatPercent?: number; monthPercent?: number; at: string } };
    return b.state ? { ...b.state, limit: b.limit } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * aihub session status --folder <dir>: what the agent of that folder is doing (working, waiting with its question, done, error).
 * Several --folder in one call: a block per folder (--json: an array), so a look at several chats is one process.
 * aihub session answer --folder <dir> (--choice <n> | --text-file <file>): answers what it waits for, in its own session (a form
 * gets the value, a permission once or reject, else a message), then the status is working again. For the status bar.
 */
export async function run(argv: string[], ctx: Ctx): Promise<void> {
  const [sub, ...rest] = argv;
  if (sub !== "status" && sub !== "answer") throw new AihubError(USAGE);
  const v = parse(rest, { folder: { type: "string", multiple: true }, session: { type: "string" }, choice: { type: "string" }, "text-file": { type: "string" }, json: { type: "boolean" } }).values;
  const folders = (v.folder as string[] | undefined) ?? [];
  if (folders.length > 1) {
    if (sub !== "status") throw new AihubError("aihub session answer takes one --folder (the agent that waits)");
    const blocks: string[][] = [];
    for (const f of folders) {
      const out: string[] = [];
      await run(["status", "--folder", f, ...(v.json ? ["--json"] : [])], { ...ctx, out: (l) => out.push(l) });
      blocks.push(v.json ? out : [`${resolve(f)}:`, ...out.join("\n").split("\n").map((l) => `  ${l}`)]);
    }
    return void ctx.out(v.json ? `[${blocks.map((b) => b.join("")).join(",")}]` : blocks.map((b) => b.join("\n")).join("\n"));
  }
  const folder = resolve(folders[0] ?? ctx.cwd);
  const st = readStatus(ctx.env, folder);
  if (sub === "status") {
    // the chat budget of the folder (no request: what the last reading of the chat noted), so the bar can show it next to the status
    const budget = readBudgetNote(ctx.env, folder);
    // the to-do list of the chat of this folder's window, and only that one (a chat without a list shows none): local files only
    const point = readPointer(ctx.env, st?.session);
    const todoList = point ? readList({ key: point.key, label: point.label, file: point.file }) : undefined;
    const todo = todoList?.items.length ? { list: todoList.key, label: todoList.label, ...summaryOf(todoList) } : undefined;
    // "zonder aihub" in the chat of this window: said so, for the bar
    const off = chatMode(ctx.env, st?.session);
    if (v.json) return void ctx.out(JSON.stringify({ ...(st ?? { schema: 1, directory: folder, state: null }), ...(budget ? { budget } : {}), ...(todo ? { todo } : {}), ...(off ? { aihub: "off" } : {}) }));
    const extra = [
      ...(off ? [`aihub: off for this chat (the user said: "${off.words.slice(0, 80)}"; "met aihub" switches it on again)`] : []),
      ...(todoList && todo && todo.done < todo.total ? [`${headLine(todoList)}${todo.current ? `; now ${todo.current.n}: ${todo.current.text}` : ""}`] : []),
      ...(budget && budget.level !== "ok" && budget.level !== "off" ? [`budget ${budget.level}${budget.chatPercent !== undefined ? `: ${budget.chatPercent.toFixed(1)}% of the monthly Copilot allowance` : ""}, limit ${budget.limit}%`] : []),
      // the chat is big and still growing: the plugin's note (no model turn, nothing in the chat)
      ...(st?.newChat ? [st.newChat.line.replace(/^aihub: /, "new chat: ")] : []),
    ];
    if (!st) return void ctx.out(["no agent status for this folder", ...extra].join("\n"));
    const nowMs = (ctx.now ?? Date.now)();
    const kids = (st.children ?? []).filter((k) => k.state === "running" || k.state === "waiting");
    const ended = (st.children ?? []).filter((k) => k.state === "done" || k.state === "error");
    const head = [...(st.notResumed ?? []).map((n) => `not continued after the restart (${n.session}): ${n.line}`), `${st.state}${st.question ? `: ${st.question.text}` : st.error ? `: ${st.error}` : st.last ? `: ${st.last}` : ""}`].join("\n");
    const lines = [...kids, ...ended].map((k) => childLine(k, nowMs));
    return void ctx.out([kids.length ? `${head} (${kids.length} subagent${kids.length === 1 ? "" : "s"})` : head, ...lines, ...extra].join("\n"));
  }
  try {
    if (!st?.session) throw new AihubError(`no agent session known for ${folder} (the opencode 2.0 plugin writes it once the agent works there)`);
    const now = new Date((ctx.now ?? Date.now)()).toISOString();
    let next: AgentStatus;
    let r: ReturnType<typeof answerSession>;
    if (v.session && v.session !== st.session) {
      // a subagent's question: answered in its own session, which runs again
      const kid = st.children?.find((k) => k.session === v.session);
      if (!kid) throw new AihubError(`--session ${v.session} is not a subagent of the agent in ${folder}; aihub session status --folder <dir> --json lists them under children`);
      const a = answerValue(kid.question, v.choice, v["text-file"]);
      r = answerSession(kid.session, a.value, { choice: a.choice });
      const { question: _q, ...rest } = kid;
      next = { ...st, children: st.children!.map((k) => (k.session === kid.session ? { ...rest, state: "running" as const, updatedAt: now } : k)) };
    } else {
      const a = answerValue(st.question, v.choice, v["text-file"]);
      r = answerSession(st.session, a.value, { choice: a.choice });
      next = { ...st, state: "working", updatedAt: now };
      delete next.waitingFor;
      delete next.question;
    }
    const file = agentStatusFile(ctx.env, folder);
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(next) + "\n", "utf8");
    renameSync(tmp, file);
    ctx.out(v.json ? JSON.stringify({ ...r, folder }) : `answered (${r.kind}) in ${r.sessionID}`);
  } catch (e) {
    if (v.json) ctx.out(JSON.stringify({ ok: false, message: (e as Error).message.split("\n")[0] }));
    throw e;
  }
}
