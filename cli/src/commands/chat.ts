import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parse } from "../lib/args.js";
import { configHome } from "../lib/configHome.js";
import type { Ctx } from "../lib/context.js";
import { AihubError } from "../lib/errors.js";
import { addJob, boardFor, readJob, rememberBoard, setState, TASK_MAX, thisMachine, type Board, type Job, type Machine } from "../lib/jobs.js";
import { answerSession, checkSessionId, createSession, isRunning, lastAnswer, promptSession, sessionInfo, shellSafeJson, type ApiRunner, type SessionInfo } from "../lib/opencodeApi.js";
import { openInVscode } from "../lib/open.js";
import { parseDuration } from "../lib/pipeline.js";
import { agentStatusFile } from "./session.js";
import { WAIT_AGAIN_EXIT } from "./wait.js";

export const USAGE =
  'aihub chat start (--task "<task, word for word>" | --task-file <f>) --folder <worktree> [--title "<max 40>"] [--model provider/model] [--agent <name>] [--job T1 | --id <story> | --board <name>] [--criteria-file <f>] [--context-file <f>]... [--paths <files it changes>] [--vscode] [--json]   (a chat of its own next to this one: the user sees it in the session list of opencode, can type in it, and it lives on when this chat ends)' +
  ' | send [--session <id> | --job T1] (--text "<message>" | --text-file <f>)   (a message for it: it takes it in between its steps, or as the answer to its question)' +
  " | status [--session <id> | --job T1] [--json]   (running, waiting with its question, done or failed, and what it said last)" +
  " | result [--session <id> | --job T1] [--json]   (its last answer in full)" +
  " | wait [--session <id> | --job T1] [--max 100s]   (in the foreground until it is done or asks something; exit 6: not yet, run it again)" +
  " | open [--session <id> | --job T1]   (its folder in a VS Code window, the opencode terminal on this chat)" +
  " | list [--json]   (the chats started this way, newest first)";

/** What aihub keeps of a chat it started (`<config home>/sessions/chat-<session>.json`); the opencode plugin reads it when that chat ends. */
export interface ChatRecord {
  schema: 1;
  session: string;
  title: string;
  folder: string;
  /** the chat that started it: it hears the outcome by itself (the plugin sends it one line) while `notify` is on */
  startedBy?: string;
  notify: boolean;
  job?: string;
  board?: Board;
  /** when the last message of aihub went to it: it is done once it went idle after this */
  promptAt: number;
  startedAt: string;
}

const sessionsDir = (env: NodeJS.ProcessEnv) => join(configHome(env), "sessions");
export const chatFile = (env: NodeJS.ProcessEnv, session: string) => join(sessionsDir(env), `chat-${session}.json`);
/** A record nobody touched for this long is removed at the next start. */
export const RECORD_KEEP_MS = 7 * 24 * 3600_000;
/** A longer message goes as a file the service reads itself (one command line holds about 8000 characters on Windows). */
export const INLINE_MAX = 6000;

function readRecord(file: string): ChatRecord | undefined {
  try {
    const r = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as ChatRecord;
    return r.session ? r : undefined;
  } catch {
    return undefined;
  }
}

function writeRecord(env: NodeJS.ProcessEnv, r: ChatRecord): void {
  mkdirSync(sessionsDir(env), { recursive: true });
  writeFileSync(chatFile(env, r.session), JSON.stringify(r) + "\n", "utf8");
}

/** Every chat started this way, newest first; `prune`: records older than a week go. */
function records(env: NodeJS.ProcessEnv, now: number, prune = false): ChatRecord[] {
  let names: string[] = [];
  try {
    names = readdirSync(sessionsDir(env)).filter((n) => /^chat-ses_[A-Za-z0-9]+\.json$/.test(n));
  } catch {
    return [];
  }
  const out: ChatRecord[] = [];
  for (const n of names) {
    const file = join(sessionsDir(env), n);
    try {
      if (prune && now - statSync(file).mtimeMs > RECORD_KEEP_MS) {
        unlinkSync(file);
        continue;
      }
    } catch {
      continue;
    }
    const r = readRecord(file);
    if (r) out.push(r);
  }
  return out.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
}

const oneLine = (s: string | undefined, n: number) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const boardFlag = (b: Board) => (/^story (\d+)$/.exec(b.label) ? `--id ${b.label.slice(6)}` : `--board ${/\s/.test(b.label) ? `"${b.label}"` : b.label}`);

function readText(file: string, flag: string): string {
  try {
    const t = readFileSync(file, "utf8").replace(/^\uFEFF/, "").trim();
    if (!t) throw new Error("it is empty");
    return t;
  } catch (e) {
    throw new AihubError(`${flag} ${file}: ${(e as Error).message}`);
  }
}

/** The chat a command is about: --session, the session of --job, else the newest chat this chat started (else the newest of all). */
function target(ctx: Ctx, v: { session?: string; job?: string; id?: string; board?: string }, now: number): ChatRecord {
  const all = records(ctx.env, now);
  if (v.session) {
    const id = checkSessionId(v.session);
    return all.find((r) => r.session === id) ?? { schema: 1, session: id, title: id, folder: "", notify: false, promptAt: 0, startedAt: new Date(now).toISOString() };
  }
  if (v.job) {
    const hit = all.find((r) => r.job?.toLowerCase() === v.job!.toLowerCase() && (!(v.id || v.board) || r.board?.dir === boardFor(ctx, { id: v.id, board: v.board }).dir));
    if (hit) return hit;
    const j = readJob(boardFor(ctx, { id: v.id, board: v.board }), v.job);
    if (j?.session && /^ses_/.test(j.session)) return { schema: 1, session: j.session, title: j.task, folder: j.folder ?? "", notify: false, job: j.id, board: boardFor(ctx, { id: v.id, board: v.board }), promptAt: 0, startedAt: j.startedAt ?? j.createdAt };
    throw new AihubError(`no chat for the job ${v.job}; aihub chat list shows the chats, aihub chat start --job ${v.job} starts one`);
  }
  const mine = ctx.env.OPENCODE_SESSION_ID ? all.find((r) => r.startedBy === ctx.env.OPENCODE_SESSION_ID) : undefined;
  const r = mine ?? all[0];
  if (!r) throw new AihubError('no chat was started yet: aihub chat start --task "<the user\'s words>" --folder <worktree>');
  return r;
}

type State = "running" | "waiting" | "done" | "failed" | "new";

interface Now {
  state: State;
  /** what it waits for (from the folder's agent status), or how it failed */
  detail?: string;
}

/** The plugin's status file of the chat's folder, when it is about this chat and newer than aihub's last message to it. */
function fileState(ctx: Ctx, r: ChatRecord): Now | undefined {
  if (!r.folder) return undefined;
  try {
    const st = JSON.parse(readFileSync(agentStatusFile(ctx.env, r.folder), "utf8").replace(/^\uFEFF/, "")) as { session?: string; state?: string; updatedAt?: string; question?: { text?: string }; error?: string };
    if (st.session !== r.session || !(Date.parse(st.updatedAt ?? "") >= r.promptAt)) return undefined;
    if (st.state === "waiting") return { state: "waiting", detail: st.question?.text };
    if (st.state === "done") return { state: "done" };
    if (st.state === "error") return { state: "failed", detail: st.error };
    return { state: "running" };
  } catch {
    return undefined;
  }
}

/** The state from opencode itself (one request). */
function apiState(info: SessionInfo, r: ChatRecord): Now {
  if (isRunning(info)) return { state: "running" };
  // not idle since aihub's last message: that message did not start yet
  if (!info.time?.idle) return { state: r.promptAt ? "running" : "new" };
  if (info.time.idle < r.promptAt) return { state: "running" };
  return info.outcome && info.outcome !== "succeeded" ? { state: "failed", detail: info.outcome } : { state: "done" };
}

/** The job of a finished chat is closed with its last line when the chat did not do that itself. */
function closeJob(r: ChatRecord, ok: boolean, answer: string | undefined, now: number): void {
  if (!r.job || !r.board) return;
  const j = readJob(r.board, r.job);
  if (!j || j.state === "done" || j.state === "failed") return;
  try {
    setState(r.board, r.job, ok ? "done" : "failed", { last: oneLine(answer, 120) || (ok ? "done" : "stopped") }, now);
  } catch {
    /* the board is a convenience here: the outcome is printed anyway */
  }
}

class WaitAgain extends AihubError {
  readonly exitCode = WAIT_AGAIN_EXIT;
}

const WAIT_STEP_MS = 2000;
/** While waiting, opencode itself is asked at most this often (one process each); the status file in between costs none. */
const WAIT_API_MS = 30_000;

/**
 * aihub chat: a chat of its own next to the chat that runs the command, on the same opencode service (opencode 2.4 or later).
 * Unlike a subagent it is a top-level session: the user finds it in opencode's session list, can type in it and steer it, and
 * it lives on when the starting chat ends or is summarised. The starting chat sends it messages, reads its state and answer,
 * and hears the outcome by itself (the plugin `aihub-agent-status` sends one line when the chat ends).
 */
export async function run(argv: string[], ctx: Ctx, api?: ApiRunner, machine: Machine = thisMachine()): Promise<void> {
  const [sub, ...rest] = argv;
  if (!sub || !["start", "send", "status", "result", "wait", "open", "list"].includes(sub)) throw new AihubError(`usage: ${USAGE}`);
  const { values: v } = parse(rest, {
    task: { type: "string" },
    "task-file": { type: "string" },
    folder: { type: "string" },
    title: { type: "string" },
    model: { type: "string" },
    agent: { type: "string" },
    job: { type: "string" },
    id: { type: "string" },
    board: { type: "string" },
    "criteria-file": { type: "string" },
    "context-file": { type: "string", multiple: true },
    vscode: { type: "boolean" },
    session: { type: "string" },
    text: { type: "string" },
    "text-file": { type: "string" },
    max: { type: "string" },
    json: { type: "boolean" },
    paths: { type: "string" },
  });
  const now = (ctx.now ?? Date.now)();
  if (sub === "list") {
    const all = records(ctx.env, now);
    if (v.json) return void ctx.out(JSON.stringify(all));
    return void ctx.out(all.length ? all.map((r) => `${r.session}  ${r.title}${r.job ? `  (${r.job})` : ""}  ${r.folder}`).join("\n") : "no chats started with aihub chat start");
  }
  if (sub === "start") return start(ctx, v, now, api, machine);
  const r = target(ctx, v, now);
  if (sub === "open") return void ctx.out(openInVscode(ctx, { folder: r.folder || undefined, session: r.session }));
  if (sub === "send") {
    if (!v.text === !v["text-file"]) throw new AihubError('give --text "<message>" or --text-file <file>');
    const text = v["text-file"] ? readText(v["text-file"], "--text-file") : (v.text as string).trim();
    const a = answerSession(r.session, text, {}, api);
    // the starter asked something new: it hears the outcome of this message too
    if (existsSync(chatFile(ctx.env, r.session))) writeRecord(ctx.env, { ...r, promptAt: now, notify: !!r.startedBy });
    return void ctx.out(`sent to "${r.title}" (${r.session})${a.kind === "chat" ? "" : ` as the answer to its ${a.kind}`}; its outcome: aihub chat wait --session ${r.session}`);
  }
  if (sub === "wait") return wait(ctx, r, v.max, api);
  const info = sessionInfo(r.session, api);
  const fromFile = fileState(ctx, r);
  const st = fromFile?.state === "waiting" ? fromFile : apiState(info, r);
  const answer = lastAnswer(r.session, api);
  if (sub === "result") {
    if (v.json) return void ctx.out(JSON.stringify({ session: r.session, title: info.title ?? r.title, state: st.state, answer: answer ?? null }));
    return void ctx.out(answer ?? `"${r.title}" (${r.session}) has not answered yet (${st.state})`);
  }
  if (v.json) return void ctx.out(JSON.stringify({ session: r.session, title: info.title ?? r.title, folder: info.location?.directory ?? r.folder, state: st.state, ...(st.detail ? { detail: st.detail } : {}), ...(r.job ? { job: r.job } : {}), last: oneLine(answer, 200) || null }));
  ctx.out(`${st.state}${st.detail ? `: ${st.detail}` : ""}  "${info.title ?? r.title}" (${r.session})${r.job ? `  job ${r.job}` : ""}${answer ? `\nlast: ${oneLine(answer, 300)}` : ""}`);
}

async function start(ctx: Ctx, v: Record<string, unknown>, now: number, api: ApiRunner | undefined, machine: Machine): Promise<void> {
  // one answer teaches the whole call: the task (word for word) and where it works
  if (!v.task === !v["task-file"] || !v.folder) throw new AihubError(`give the task word for word (--task "<text>" or --task-file <file>) and where it works (--folder <worktree or repository folder>; aihub status lists them): ${USAGE.split(" | send ")[0].replace(/ {3}\(.*$/, "")}`);
  const task = v["task-file"] ? readText(v["task-file"] as string, "--task-file") : (v.task as string).trim();
  const folder = resolve(ctx.cwd, v.folder as string);
  if (!existsSync(folder)) throw new AihubError(`--folder ${v.folder} does not exist; give the worktree or repository folder (aihub status lists them)`);
  const attach = [...(v["criteria-file"] ? [v["criteria-file"] as string] : []), ...((v["context-file"] as string[] | undefined) ?? [])].map((f) => {
    const path = resolve(ctx.cwd, f);
    if (!existsSync(path)) throw new AihubError(`${f} does not exist (a criteria or context file for the chat)`);
    return { path, name: basename(path) };
  });
  records(ctx.env, now, true);

  // the board: the job the orchestrator added (--job), else a new job when a board is known; no board: a chat without a job
  let board: Board | undefined;
  let job: Job | undefined;
  try {
    board = boardFor(ctx, { id: v.id as string | undefined, board: v.board as string | undefined });
  } catch (e) {
    if (v.job || v.id || v.board) throw e;
  }
  const title = oneLine((v.title as string | undefined) ?? task, TASK_MAX).trim();
  if (board && v.job) {
    job = readJob(board, v.job as string);
    if (!job) throw new AihubError(`no job ${v.job} on the board ${board.label} (aihub jobs list shows them)`);
  } else if (board) {
    if (v.id || v.board) rememberBoard(ctx, (v.board ?? v.id) as string);
    job = addJob(board, { task: title, folder, agent: "chat", criteria: v["criteria-file"] ? readText(v["criteria-file"] as string, "--criteria-file") : undefined }, now, machine).job;
  }
  if (board && job) {
    const c = setState(board, job.id, "running", { agent: "chat" }, now, machine);
    if (c.held) throw new AihubError(`${job.id} stays queued and no chat was started: ${c.held}; when that changes: aihub chat start --job ${job.id} ${boardFlag(board)} --folder ${v.folder} ...`);
  }

  const startedBy = ctx.env.OPENCODE_SESSION_ID?.trim() || undefined;
  let made: SessionInfo;
  try {
    // no --agent: the agent of the chat that starts it (the same rules and permissions), else the folder's default agent
    let agent = v.agent as string | undefined;
    if (!agent && startedBy) {
      try {
        agent = sessionInfo(startedBy, api).agent || undefined;
      } catch {
        /* the starting chat cannot be read: the folder's default agent */
      }
    }
    made = createSession({ title: job?.task ?? title, directory: folder, agent, model: v.model as string | undefined, metadata: { aihub: { chat: true, ...(startedBy ? { startedBy } : {}), ...(job ? { job: job.id } : {}) } } }, api);
  } catch (e) {
    if (board && job) setState(board, job.id, "failed", { reason: oneLine((e as Error).message, 200) }, now);
    // another client, an older opencode, or its service is not running: say what works instead
    throw new AihubError(`${(e as Error).message}; no chat was started: a chat of its own needs opencode 2.4 or later with its background service; without it do this part yourself or with a subagent`);
  }
  const record: ChatRecord = { schema: 1, session: made.id, title: job?.task ?? title, folder, ...(startedBy ? { startedBy } : {}), notify: !!startedBy, ...(job && board ? { job: job.id, board } : {}), promptAt: now, startedAt: new Date(now).toISOString() };
  writeRecord(ctx.env, record);
  if (board && job) setState(board, job.id, undefined, { session: made.id }, now);

  // --paths: the guidelines for the files the task changes, in the chat's first message (that chat has not seen them yet)
  const planned = String(v.paths ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  let guidelines = "";
  if (planned.length) {
    try {
      guidelines = (await import("../lib/guidelines.js")).guidelinesShow(ctx, { paths: planned, cwd: folder, full: true });
    } catch (e) {
      guidelines = `guidelines: ${(e as Error).message}`;
    }
  }
  const rules = [
    "--- aihub (not the user's words) ---",
    `You are a chat of your own, started by another chat for the task above; the user can read along and steer you here. Work only in ${folder}.`,
    ...(attach.length ? [`The attached files (${attach.map((a) => a.name).join(", ")}) are the criteria and the context, word for word.`] : []),
    ...(job && board ? [`Your job is ${job.id}: a milestone is \`aihub jobs update --job ${job.id} ${boardFlag(board)} --note "<fact>"\`; when done \`aihub jobs done --job ${job.id} ${boardFlag(board)} --result "<one line>"\`.`] : []),
    ...(guidelines ? [`Write the code by these guidelines from the start (aihub commit checks them; no separate guidelines check):\n${guidelines}`] : []),
    "End with one line: the outcome (commit, pull request, test result) and what is left. Start no chat of your own.",
  ].join("\n");
  let text = `${task}\n\n${rules}`;
  if (shellSafeJson({ text }).length > INLINE_MAX) {
    // too long for one command line: the task goes as a file the service reads itself, still word for word
    const file = v["task-file"] ? resolve(ctx.cwd, v["task-file"] as string) : join(sessionsDir(ctx.env), `chat-${made.id}-task.md`);
    if (!v["task-file"]) writeFileSync(file, task + "\n", "utf8");
    attach.unshift({ path: file, name: basename(file) });
    text = `Your task is in the attached file ${basename(file)}, word for word: do it.\n\n${rules}`;
  }
  try {
    promptSession(made.id, text, attach, api);
  } catch (e) {
    if (board && job) setState(board, job.id, "failed", { reason: oneLine((e as Error).message, 200) }, now);
    throw e;
  }
  const opened = v.vscode ? openInVscode(ctx, { folder, session: made.id }) : undefined;
  if (v.json) return void ctx.out(JSON.stringify({ session: made.id, title: record.title, folder, ...(job ? { job: job.id } : {}), notify: record.notify }));
  ctx.out(
    [
      `chat started: "${record.title}" (${made.id})${job ? `, job ${job.id}` : ""}, in ${folder}`,
      `the user finds it in opencode's session list (or: opencode --session ${made.id}); aihub chat open --session ${made.id} opens it in VS Code`,
      record.notify ? "its outcome comes into this chat by itself when it ends: end your turn, never poll" : `its outcome: aihub chat wait --session ${made.id}`,
      `steer it: aihub chat send --session ${made.id} --text "<message>"`,
      ...(opened ? [opened] : []),
    ].join("\n"),
  );
}

async function wait(ctx: Ctx, r: ChatRecord, max: string | undefined, api?: ApiRunner): Promise<void> {
  const maxMs = parseDuration(max ?? "100s", 100_000, { flag: "--max", unitRequired: true });
  const sleep = ctx.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const kept = existsSync(chatFile(ctx.env, r.session));
  // this chat waits itself: the plugin's line would say the same thing twice
  if (kept && r.notify) writeRecord(ctx.env, { ...r, notify: false });
  for (let waited = 0, asked = -WAIT_API_MS; ; waited += WAIT_STEP_MS) {
    let st = fileState(ctx, r);
    if (st?.state !== "waiting" && (st?.state === "done" || st?.state === "failed" || waited - asked >= WAIT_API_MS)) {
      asked = waited;
      st = apiState(sessionInfo(r.session, api), r);
    }
    if (st?.state === "waiting") return void ctx.out(`waiting: "${r.title}" (${r.session}) asks: ${st.detail ?? "a question"}\nanswer it from the user's request: aihub chat send --session ${r.session} --text "<answer>" (or the user answers in that chat)`);
    if (st?.state === "done" || st?.state === "failed") {
      const answer = lastAnswer(r.session, api);
      closeJob(r, st.state === "done", answer, (ctx.now ?? Date.now)());
      return void ctx.out(`${st.state}${st.detail ? ` (${st.detail})` : ""}: "${r.title}" (${r.session})${r.job ? `, job ${r.job}` : ""}\n${answer ? answer.slice(0, 2000) : "it gave no answer"}`);
    }
    if (waited >= maxMs) {
      if (kept && r.notify) writeRecord(ctx.env, { ...r, notify: true });
      throw new WaitAgain(`"${r.title}" (${r.session}) still runs; run the same aihub chat wait again${r.notify ? ", or end your turn: its outcome comes by itself" : ""}`);
    }
    await sleep(WAIT_STEP_MS);
  }
}
