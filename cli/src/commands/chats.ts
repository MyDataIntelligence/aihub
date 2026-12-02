import { parse } from "../lib/args.js";
import type { Ctx } from "../lib/context.js";
import { AihubError } from "../lib/errors.js";
import { trace } from "../lib/trace.js";
import { closeIdle, idleMinutesSetting, look, readClosed, SETTING, type ClosedChat, type Deps, type JudgeOpts, type Verdict } from "../lib/idleChats.js";

export const USAGE =
  "aihub chats close-idle [--dry-run] [--minutes <n>] [--keep-pid <pid>]... [--json]   (closes the opencode chats on screen that did nothing for a while: the handoff of each is written first, the conversation stays in opencode's session list; never the chat that runs this, a chat that works, waits for an answer, has a subagent, a chat of its own, open to-do points or a story run, and never the background service)" +
  " | list [--json]   (every chat on screen with what it does and whether it would be closed, and the chats that were closed with the command that shows each again)";

const name = (v: { title?: string; session?: string; directory?: string }) => `"${(v.title ?? "new chat").slice(0, 50)}"${v.directory ? ` in ${v.directory}` : ""}${v.session ? ` (${v.session})` : ""}`;
const row = (v: Verdict) => `  ${v.close ? "close" : "keep "} ${name(v)}: ${v.reason}, ${v.memMb} MB, pid ${v.pid}`;
const closedRow = (c: ClosedChat) => `  ${name(c)}, closed ${c.closedAt.slice(0, 16).replace("T", " ")} UTC: ${c.reopen}`;

/**
 * aihub chats close-idle | list. `--auto` (the opencode plugin, when a chat passed the idle time): the user's setting decides
 * (`closeIdleChatsAfterMinutes` in <config home>/settings.json, 0 = never) and the chat used last stays open.
 */
export async function run(argv: string[], ctx: Ctx, deps: Deps = {}): Promise<void> {
  const [sub, ...rest] = argv;
  if (sub !== "close-idle" && sub !== "list") throw new AihubError(`usage: ${USAGE}`);
  const v = parse(rest, { "dry-run": { type: "boolean" }, minutes: { type: "string" }, "keep-pid": { type: "string", multiple: true }, auto: { type: "boolean" }, json: { type: "boolean" } }).values;
  const now = (ctx.now ?? Date.now)();
  const setting = idleMinutesSetting(ctx.env);
  const minutes = v.minutes === undefined ? setting || 30 : Number(v.minutes);
  if (!Number.isFinite(minutes) || minutes < 0) throw new AihubError(`--minutes ${v.minutes}: give a number of minutes, e.g. --minutes 30`);
  const keepPids = (v["keep-pid"] ?? []).map(Number);
  if (keepPids.some((p) => !Number.isInteger(p) || p <= 0)) throw new AihubError("--keep-pid: give the process id of the chat to keep, e.g. --keep-pid 1234 (aihub chats list shows them)");
  const o: JudgeOpts = { now, minutes, env: ctx.env, ownSession: ctx.env.OPENCODE_SESSION_ID || undefined, keepPids, keepUsedLast: !!v.auto };

  if (sub === "list") {
    const l = look(o, deps);
    const closed = readClosed(ctx.env)?.closed ?? [];
    if (v.json) return void ctx.out(JSON.stringify({ minutes, auto: setting, chats: l.verdicts, closed }));
    ctx.out(l.verdicts.length ? `${l.verdicts.length} opencode ${l.verdicts.length === 1 ? "chat" : "chats"} on screen (idle chats close after ${minutes} min${setting ? "" : `; closing by itself is off, ${SETTING} in settings.json`}):` : "no opencode chat is on screen");
    l.verdicts.forEach((x) => ctx.out(row(x)));
    if (closed.length) {
      ctx.out("closed by aihub (the conversation is still in opencode; the command shows it again):");
      closed.forEach((c) => ctx.out(closedRow(c)));
    }
    return;
  }

  if (v.auto && !setting) return void (v.json ? ctx.out(JSON.stringify({ minutes: 0, chats: [], closed: [] })) : ctx.out(`closing idle chats by itself is off (${SETTING} is 0 in settings.json)`));
  // the global dry run (the router sets it) counts too: a dry run never ends a program
  if (v["dry-run"] || trace.dryRun) {
    const l = look(o, deps);
    if (v.json) return void ctx.out(JSON.stringify({ dryRun: true, minutes, chats: l.verdicts, closed: [] }));
    const n = l.verdicts.filter((x) => x.close).length;
    ctx.out(l.verdicts.length ? `dry run: ${n} of ${l.verdicts.length} opencode ${l.verdicts.length === 1 ? "chat" : "chats"} would be closed (idle for ${minutes} min or more); nothing was closed` : "no opencode chat is on screen");
    l.verdicts.forEach((x) => ctx.out(row(x)));
    return;
  }
  const { writeHandoff } = await import("../lib/newChat.js");
  const r = closeIdle(o, { ...deps, handoff: deps.handoff ?? ((directory) => writeHandoff({ ...ctx, cwd: directory }).file) });
  if (v.json) return void ctx.out(JSON.stringify({ minutes, chats: r.verdicts, closed: r.closed, ...(r.note ? { line: r.note.line, freedMb: r.note.freedMb } : {}) }));
  if (!r.verdicts.length) return void ctx.out("no opencode chat is on screen");
  ctx.out(r.note ? r.note.line : `no idle chat to close (idle for ${minutes} min or more)`);
  r.closed.forEach((c) => ctx.out(closedRow(c)));
  r.verdicts.filter((x) => !x.close).forEach((x) => ctx.out(row(x)));
}
