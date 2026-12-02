import { relative } from "node:path";
import { setFolderOf } from "../lib/e2e/state.js";
import { parse } from "../lib/args.js";
import type { Ctx } from "../lib/context.js";
import { AihubError } from "../lib/errors.js";
import { readFileSync } from "node:fs";
import { addJob, boardFor, boardText, rememberBoard, cardText, clearDone, criteriaLines, CRITERIA_MAX, JOB_STATES, readJob, readJobs, setState, view, type Change, type JobQuestion, type JobState } from "../lib/jobs.js";
import { answerSession } from "../lib/opencodeApi.js";
import { teamLanguage } from "../lib/language.js";
import { loadTeam } from "../lib/team.js";
import { repoRoot } from "../lib/git.js";
import { gitFolders } from "../lib/aihubDir.js";

/** --criteria-file: the part's criteria word for word (a contract section, the story's criteria); never summarised. */
function readCriteria(file: string): string {
  let text: string;
  try {
    text = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  } catch (e) {
    throw new AihubError(`--criteria-file ${file}: ${(e as Error).message}; or give them as text with --criteria "<word for word>"`);
  }
  if (text.length > CRITERIA_MAX) throw new AihubError(`--criteria-file ${file} has ${text.length} characters, at most ${CRITERIA_MAX}: put only this part's criteria in it`);
  return text;
}

/** The team language for the card (nl or en); outside a repository, or without a team: English. */
function cardLanguage(cwd: string): string | undefined {
  try {
    return teamLanguage(loadTeam(gitFolders(cwd)?.root ?? repoRoot(cwd))); // from the files: a card needs no git process
  } catch {
    return undefined;
  }
}

export const JOBS_USAGE =
  'aihub jobs add --id <story>|--board <name> --task "<short unique title, max 40>" [--agent aihub-repo] [--key repo:<name>|pr:<id>|workitem:<id>|fabric:<workspace>] [--after T1,T2] [--folder <repo folder>] [--todo "..."] [--criteria "<word for word>" | --criteria-file <f>] [--session <opencode session id|terminal>] [--start] [--json] | start --job T1 [--session S] | update --job T1 [--state running|queued|waiting|failed] [--last "<one line>"] [--reason "..."] [--todo "..."] [--link url] [--rev n] | done --job T1 [--result "<one line>"] [--link url] [--failed] [--checked "1 met; 2 not met: <why>"] [--details "<notes>" | --details-file <notes.md>] [--rev n] | answer --job T1 (--choice <n> | --text-file <file>) [--json] | card | list [--json] | clear\n' +
  "    card: the status card for the user (at most 8 lines, team language): show it as it is when subagents start, when a job is done, fails or waits, and at the end of every turn while jobs run; update --state|--question, done and answer by the orchestrator end with it, so no separate card call after them (not for a subagent: AIHUB_JOB or its own session). update --note \"<fact>\" (= --last): a subagent's progress, e.g. \"tests 136/136 green\", \"pushed 70e7838\".\n" +
  "    The jobs board of the orchestrator and its subagents: one file per job, safe when they write at the same time. A job with --key holds it while it runs (two reading jobs, e.g. aihub-diagnose, share it). start (or --state running) keeps a job queued with the reason when its key is busy, a job in --after is not done, memory is low, the cores are busy, or a model limit (429) was hit in the last 10 minutes. waiting = it waits for the user. --details (text) or --details-file keeps the subagent's notes beside the job (jobs list --json: details); the result stays one line. --job defaults to AIHUB_JOB, the board to AIHUB_BOARD. A running job is stale after 5 min without an update for a reading job (researcher, review, PR text), 30 min for a Fabric job (key fabric:<workspace>; fabric run --wait, Livy and aihub wait keep it fresh every minute), else 15 min. Every write raises the job's rev; --rev n refuses the write when the job changed since you read rev n. With AIHUB_JOB set (a subagent) only that job can be changed and clear is refused; reading works for everyone.";

const list = (v: unknown): string[] | undefined => (typeof v === "string" && v.trim() ? v.split(",").map((x) => x.trim()).filter(Boolean) : undefined);

/** A job's folder as the short path from its set folder (where the subagent's session runs): what a shell command uses. */
function shortOf(folder: string): string | undefined {
  const set = setFolderOf(folder);
  if (!set) return undefined;
  const rel = relative(set, folder).replace(/\\/g, "/");
  return rel && !rel.startsWith("..") && !rel.includes(" ") ? rel : rel ? `"${rel}"` : undefined;
}

/** One line that works in every shell the agent may have: `;` in PowerShell 5.1, pwsh and bash (`&&` fails in PowerShell 5.1), `&` in cmd. */
export const shellHint = (dir: string): string => `shell: no workdir; start each command with: cd ${dir}; <command>   (cmd.exe: cd /d ${dir} & <command>)`;

export async function run(argv: string[], ctx: Ctx): Promise<void> {
  const [sub, ...rest] = argv;
  const { values: v } = parse(rest, {
    id: { type: "string" },
    board: { type: "string" },
    job: { type: "string" },
    task: { type: "string" },
    agent: { type: "string" },
    key: { type: "string" },
    after: { type: "string" },
    todo: { type: "string" },
    start: { type: "boolean" },
    state: { type: "string" },
    last: { type: "string" },
    result: { type: "string" },
    reason: { type: "string" },
    link: { type: "string" },
    session: { type: "string" },
    question: { type: "string" },
    choices: { type: "string" },
    kind: { type: "string" },
    choice: { type: "string" },
    "text-file": { type: "string" },
    failed: { type: "boolean" },
    "details-file": { type: "string" },
    details: { type: "string" },
    rev: { type: "string" },
    note: { type: "string" },
    criteria: { type: "string" },
    "criteria-file": { type: "string" },
    checked: { type: "string" },
    folder: { type: "string" },
    json: { type: "boolean" },
  });
  if (!sub || !["add", "start", "update", "done", "list", "card", "clear", "answer"].includes(sub)) throw new AihubError(`usage: ${JOBS_USAGE}`);
  // --id T3 --job 123 (the two swapped): a job id is T<n>, a story id a number; swap them and say so once
  const isJobId = (x: unknown) => typeof x === "string" && /^T\d+$/i.test(x.trim());
  if (isJobId(v.id)) {
    if (v.job === undefined || isJobId(v.job)) throw new AihubError(`--id is the story (a number), --job the job: aihub jobs ${sub} --id <story> --job ${(v.id as string).trim()}`);
    [v.id, v.job] = [v.job, (v.id as string).trim()];
    ctx.err(`note: --id and --job were swapped; read as --id ${v.id} --job ${v.job}`);
  }
  const board = boardFor(ctx, { id: v.id, board: v.board });
  const now = (ctx.now ?? Date.now)();
  const say = (c: Change, what: string) => {
    if (v.json) return ctx.out(JSON.stringify({ job: c.job, started: c.started, held: c.held }));
    ctx.out(c.held ? `${c.job.id} stays queued: ${c.held}; start it again when that changes` : `${c.job.id} ${what}${c.job.task ? `: ${c.job.task}` : ""}${c.job.folder ? `\nwork in: ${c.job.folder} (use this path as it is; never type it yourself)${shortOf(c.job.folder) ? `\n${shellHint(shortOf(c.job.folder) as string)}` : ""}` : ""}`);
  };
  const card = () => ctx.out(cardText(view(board, now), cardLanguage(ctx.cwd), now));
  if (sub === "card") return card();
  if (sub === "list") {
    const b = view(board, now);
    return ctx.out(v.json ? JSON.stringify(b) : boardText(b));
  }
  // the writer: a subagent runs with AIHUB_JOB and changes only that job; without it, the orchestrator (or the user) changes any
  const by = ctx.env.AIHUB_JOB?.trim() || undefined;
  // the orchestrator (or the user) changed the state of a job: the card follows, so showing it needs no second call. A subagent
  // gets no card (AIHUB_JOB, or the job is its own opencode session): the whole board would only fill its context
  const cardAfter = (jobSession?: string) => {
    if (!v.json && !by && !(ctx.env.OPENCODE_SESSION_ID && jobSession === ctx.env.OPENCODE_SESSION_ID)) card();
  };
  if (sub === "clear") return ctx.out(`removed ${clearDone(board, by)} done job(s) from the board ${board.label}`);
  const rev = v.rev === undefined ? undefined : Number(v.rev);
  if (rev !== undefined && (!Number.isInteger(rev) || rev < 0)) throw new AihubError("--rev is the rev you read (a whole number, aihub jobs list --json shows it)");
  if (sub === "add") {
    if (v.id || v.board) rememberBoard(ctx, (v.board ?? v.id) as string);
    const criteria = v["criteria-file"] ? readCriteria(v["criteria-file"] as string) : (v.criteria as string | undefined);
    const c = addJob(board, { task: v.task ?? "", folder: v.folder as string | undefined, job: v.job, agent: v.agent, key: v.key, after: list(v.after), todo: v.todo, session: v.session, start: v.start, criteria }, now);
    if (c.held && !c.started && c.job.state === "queued" && c.held.startsWith("added, not started")) return ctx.out(v.json ? JSON.stringify({ job: c.job, started: false, note: c.held }) : `${c.job.id} ${c.held}`);
    say(c, c.started ? "added and running" : "added");
    // a job after another: its subagent starts only when that one is done (started now, it would stop on "stays queued")
    const waitsFor = (c.job.after ?? []).filter((a) => readJobs(board).find((x) => x.id === a)?.state !== "done");
    if (!v.json && !c.started && !c.held && waitsFor.length) ctx.out(`${c.job.id} comes after ${waitsFor.join(", ")}: start its subagent only when ${waitsFor.length > 1 ? "those are" : "that one is"} done, not now`);
    return;
  }
  const job = v.job ?? ctx.env.AIHUB_JOB;
  if (!job) throw new AihubError("which job? --job T1 (or set AIHUB_JOB)");
  if (sub === "start") {
    // the subagent starts its own job: opencode gives its shell the session id, so the bar and `jobs answer` find its session
    const c = setState(board, job, "running", { agent: v.agent, session: v.session ?? (ctx.env.OPENCODE_SESSION_ID || undefined), rev, by }, now);
    say(c, "running");
    if (!v.json && !c.held) for (const l of criteriaLines(c.job, "start")) ctx.out(l);
    return;
  }
  if (sub === "answer") return void (answerJob(ctx, board, job, v, now), cardAfter());
  if (sub === "done") {
    const c = setState(board, job, v.failed ? "failed" : "done", { last: v.result, link: v.link, reason: v.reason, detailsFile: v["details-file"], details: v.details as string | undefined, checked: v.checked as string | undefined, rev, by }, now);
    say(c, v.failed ? "failed" : "done");
    if (!v.json && !v.failed) for (const l of criteriaLines(c.job, "done")) ctx.out(l);
    return cardAfter(c.job.session);
  }
  const state = v.state as JobState | undefined;
  if (state && !JOB_STATES.includes(state)) throw new AihubError(`--state must be one of ${JOB_STATES.join(", ")}`);
  if (state === "done") throw new AihubError("a finished job: aihub jobs done --job " + job);
  const question = questionOf(v.question, v.choices, v.kind);
  if (question && state && state !== "waiting") throw new AihubError("--question goes with --state waiting (the job waits for the answer)");
  const c = setState(board, job, question ? "waiting" : state, { last: v.last ?? v.note, reason: v.reason ?? (question ? question.text : undefined), todo: v.todo, link: v.link, agent: v.agent, session: v.session, question, detailsFile: v["details-file"], details: v.details as string | undefined, checked: v.checked as string | undefined, rev, by }, now);
  say(c, question ? "waiting" : state ?? "updated");
  if (state || question) cardAfter(c.job.session); // a note alone (a subagent's progress) is no change of state
}

/** --question "text" [--choices "a|b"] [--kind question|permission|chat]: what the user must answer. */
export function questionOf(text: string | undefined, choices: string | undefined, kind: string | undefined): JobQuestion | undefined {
  if (!text?.trim()) return undefined;
  const k = (kind ?? (choices ? "question" : "chat")) as JobQuestion["kind"];
  if (!["question", "permission", "chat"].includes(k)) throw new AihubError("--kind must be question, permission or chat");
  const list = choices?.split("|").map((c) => c.trim()).filter(Boolean);
  return { text: text.trim(), kind: k, ...(list?.length ? { choices: list.map((label) => ({ label })) } : {}) };
}

/** The value for an answer: choice n (1-based, the order of question.choices; a permission without choices: 1 = once, 2 = reject) or the text of a file. */
export function answerValue(q: JobQuestion | undefined, choice: string | undefined, textFile: string | undefined): { value: string; choice?: number } {
  if (!choice === !textFile) throw new AihubError("give --choice <n> or --text-file <file>");
  if (textFile) {
    const t = readFileSync(textFile, "utf8").replace(/^\uFEFF/, "").trim();
    if (!t) throw new AihubError(`${textFile} is empty`);
    return { value: t };
  }
  const n = Number(choice);
  if (!Number.isInteger(n) || n < 1) throw new AihubError("--choice is a number from 1");
  if (q?.choices?.length) {
    if (n > q.choices.length) throw new AihubError(`--choice ${n}: the question has ${q.choices.length} choices`);
    return { value: q.choices[n - 1].label, choice: n };
  }
  if (q?.kind === "permission" || !q) {
    if (n > 2) throw new AihubError("a permission has two choices: 1 = once, 2 = reject");
    return { value: n === 1 ? "once" : "reject", choice: n };
  }
  throw new AihubError("this question has no choices: answer with --text-file");
}

function answerJob(ctx: Ctx, board: ReturnType<typeof boardFor>, id: string, v: Record<string, unknown>, now: number): void {
  const json = !!v.json;
  try {
    const j = readJob(board, id);
    if (!j) throw new AihubError(`no job ${id} on the board ${board.label}`);
    if (!j.session) throw new AihubError(`${id} has no session to answer in (aihub jobs update --job ${id} --session <id>)`);
    const a = answerValue(j.question, v.choice as string | undefined, v["text-file"] as string | undefined);
    const r = answerSession(j.session, a.value, { choice: a.choice });
    // the user's answer: allowed on any job (the bar may run with the AIHUB_JOB of a terminal), so no `by` here
    setState(board, id, "running", { last: `answered: ${a.value.replace(/\s+/g, " ").slice(0, 60)}` }, now);
    ctx.out(json ? JSON.stringify({ ...r, job: id }) : `${id}: answered (${r.kind}) in ${r.sessionID}`);
  } catch (e) {
    if (!json) throw e;
    ctx.out(JSON.stringify({ ok: false, message: (e as Error).message.split("\n")[0] }));
    throw e;
  }
}
