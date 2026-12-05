// aihub (opencode 2.0): tells a story run (Run End to End) what opencode itself is doing, so the bar never shows a run as busy
// when it is not. In the run state of the story in this folder (.aihub-run-<id>.json, written by `aihub story progress`):
// - a permission prompt or a question of the agent: waiting (approval or input); the answer clears it;
// - the agent ended its turn without saying so (the execution succeeded): waiting for input;
// - the execution failed (for example a TLS or network error of the model): error with a short reason.
// The next work clears what it set. Only a run that is running is touched; no process is started, no network is used,
// nothing but that run file is read or written. opencode 2.0 runs one background server for all folders: only the
// sessions of this plugin's folder count.
// A run with an active goal (`aihub goal`) goes on by itself: when the turn ends and the goal is not reached, and nothing
// waits for the user, the session gets a short follow-up message; after a model error it is tried again (30 s, 2 min,
// 10 min). The brake: three follow-ups without progress (the steps and the job board did not change) and the run is
// marked blocked instead of asking. Only the run's own session (`session` in the run state) gets that follow-up: a subagent's
// session that ends is not the run ending.
// Every write is one read-change-write under `<run file>.lock` (the same lock as the CLI's, cli/src/lib/fileLock.ts) and
// raises `rev`, so the plugin and `aihub story progress` / `aihub goal` never overwrite each other.
// A chat has a to-do list only when the user asked for one (`aihub todo`, noted per chat in <config home>/sessions/todo-<session>.json).
// Such a chat that ends its turn with open points gets one follow-up with those points: one read of that small file per turn end,
// one model turn per follow-up. A chat without a list gets none: a message of the user is never put on a list by the plugin.
// Not while its subagents run, while a goal pushes it on already, after a handoff, or when every point waits (for a run, the
// user, a job). The brake: at most two follow-ups while nothing was closed, at most twelve per message of the user.
// A chat in which the user switched aihub off ("zonder aihub"; <config home>/sessions/mode-<session>.json) gets no follow-up
// at all: not for a goal, not for a to-do list, not after a model error.
// A chat handed off with `aihub handoff --new-chat` starts no new work: opencode's own goal follow-up and its resume after a
// server restart are interrupted for that chat (the marker <config home>/sessions/handed-off-<session>.json).
// A run that stops because the model's window ran full ("Context overflow ... Please start a new session or use /compact") is
// summarised through `opencode api POST /api/session/<id>/compact` (one process, only then); after the summary a chat with a goal
// goes on by itself, one without gets one line that "ga door" continues it. A new chat is never the answer.
import { closeSync, existsSync, linkSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { aihubOff, asksFile, configHome, onceForEvent, readTodo } from "./aihub-session-size.js";

const RUN_FILE = /^\.aihub-run-(\d+|task-[a-z0-9-]+)\.json$/; // a story run or a free task (task-<slug>)

export const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 1_000;

function pause(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      // no Atomics.wait here: wait the few milliseconds
    }
  }
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return !!e && e.code === "EPERM";
  }
}

/** The content of a lock whose writer cannot finish any more (process gone, or older than LOCK_STALE_MS), else undefined. */
function staleLock(lock) {
  let text;
  let age;
  try {
    text = readFileSync(lock, "utf8");
    age = Date.now() - statSync(lock).mtimeMs;
  } catch {
    return undefined;
  }
  const [pid, at] = text.trim().split(/\s+/).map(Number);
  const old = age > LOCK_STALE_MS || (Number.isFinite(at) && Date.now() - at > LOCK_STALE_MS);
  if (!text.trim()) return old ? text : undefined;
  return old || !alive(pid) ? text : undefined;
}

function breakStale(lock, seen) {
  const aside = `${lock}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.stale`;
  try {
    renameSync(lock, aside);
  } catch {
    return;
  }
  try {
    if (readFileSync(aside, "utf8") !== seen) {
      try {
        linkSync(aside, lock);
      } catch {
        // a newer writer holds it now
      }
    }
  } finally {
    rmSync(aside, { force: true });
  }
}

/** Windows: a rename onto a file another process reads at that moment fails for a moment (EPERM): try again up to 1 s. */
function renameInPlace(tmp, file) {
  const deadline = Date.now() + 1_000;
  for (;;) {
    try {
      renameSync(tmp, file);
      return;
    } catch (e) {
      if (e && (e.code === "EPERM" || e.code === "EACCES" || e.code === "EBUSY") && Date.now() < deadline) {
        pause(3 + Math.floor(Math.random() * 10));
        continue;
      }
      rmSync(tmp, { force: true });
      throw e;
    }
  }
}

/** `fn` while holding `<file>.lock`; false when another writer kept it longer than LOCK_WAIT_MS (nothing is written then). */
export function withRunLock(file, fn) {
  const lock = `${file}.lock`;
  const mine = `${process.pid} ${Date.now()} ${Math.random().toString(36).slice(2, 10)}`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const fd = openSync(lock, "wx");
      try {
        writeSync(fd, mine);
      } finally {
        closeSync(fd);
      }
      break;
    } catch (e) {
      // Windows: a lock file that is being removed answers EPERM for a moment; that is busy, like EEXIST
      if (e && (e.code === "EPERM" || e.code === "EACCES")) {
        if (Date.now() > deadline) return false;
        pause(2);
        continue;
      }
      if (!e || e.code !== "EEXIST") return false;
      const seen = staleLock(lock);
      if (seen !== undefined) {
        breakStale(lock, seen);
        continue;
      }
      if (Date.now() > deadline) return false;
      pause(5 + Math.floor(Math.random() * 15));
    }
  }
  try {
    fn();
    return true;
  } finally {
    try {
      if (readFileSync(lock, "utf8") === mine) rmSync(lock, { force: true });
    } catch {
      // gone already
    }
  }
}

/** Changes every running run file of the folder (`all`: also one that is not running); `change` returns false to leave it. */
function update(directory, change, all = false) {
  let names = [];
  try {
    names = readdirSync(directory).filter((f) => RUN_FILE.test(f));
  } catch {
    return;
  }
  for (const name of names) {
    const file = join(directory, name);
    try {
      withRunLock(file, () => {
        // read inside the lock: the change starts from the newest version
        const run = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")); // a file saved by an editor may carry a BOM
        if (!run || (!all && !run.running)) return;
        if (change(run) === false) return;
        run.updatedAt = new Date().toISOString();
        run.rev = (Number(run.rev) || 0) + 1;
        const tmp = `${file}.${process.pid}.tmp`;
        writeFileSync(tmp, JSON.stringify(run, null, 2) + "\n", "utf8");
        renameInPlace(tmp, file);
      });
    } catch {
      // a run file that cannot be read or written is left alone
    }
  }
}

/** Waiting for the user (approval, input), unless the agent's own plan stop is there. */
const wait = (waitingFor, by) => (run) => {
  if (run.planFile) return false;
  if (run.waiting && run.waitingFor === waitingFor) return false;
  run.waiting = true;
  run.waitingFor = waitingFor;
  run.waitingBy = by;
  return true;
};

/** What this plugin set is cleared when the work goes on: its own waiting (never a plan stop) and an error. */
const resume = (run) => {
  let changed = false;
  if (run.waiting && run.waitingBy && !run.planFile) {
    delete run.waiting;
    delete run.waitingFor;
    delete run.waitingBy;
    changed = true;
  }
  if (run.error) {
    delete run.error;
    changed = true;
  }
  return changed;
};

/** The short reason of a failed execution: its message, else its type. */
function reasonOf(error) {
  const text = String((error && (error.message || error.type)) || "the agent stopped on an error");
  return text.replace(/\s+/g, " ").trim().slice(0, 200);
}

const same = (a, b) => typeof a === "string" && typeof b === "string" && a.replace(/[\\/]+$/, "").toLowerCase() === b.replace(/[\\/]+$/, "").toLowerCase();

/** The jobs of the boards in this folder (`.aihub-jobs-<id>/`, one JSON file per job). */
function boardJobs(directory) {
  const out = [];
  let boards = [];
  try {
    boards = readdirSync(directory).filter((f) => /^\.aihub-jobs-/.test(f));
  } catch {
    return out;
  }
  for (const b of boards) {
    const dir = join(directory, b);
    let files = [];
    try {
      files = readdirSync(dir).filter((f) => f.endsWith(".json") && !f.startsWith("_"));
    } catch {
      continue;
    }
    for (const f of files) {
      try {
        out.push({ file: join(dir, f), job: JSON.parse(readFileSync(join(dir, f), "utf8")) });
      } catch {
        // a job file that cannot be read is left alone
      }
    }
  }
  return out;
}

const norm = (p) => String(p || "").replace(/\\/g, "/").replace(/\*+$/, "").replace(/\/+$/, "").toLowerCase();

function writeJob(file, job) {
  job.rev = (job.rev || 0) + 1;
  job.updatedAt = new Date().toISOString();
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(job) + "\n", "utf8");
  renameSync(tmp, file);
}

/** The job a subagent session works on, learnt from its own `aihub jobs start|update|done --job <id>` calls. */
export const jobOfSession = new Map();

/** A subagent's shell call: `aihub jobs … --job T2` tells which job its session belongs to. */
export function learnJob(data) {
  const cmd = String((data.input && (data.input.command || data.input.cmd)) || "");
  const m = /aihub\s+jobs\s+(?:start|update|done)\b[^\n]*?--job\s+("?)([A-Za-z0-9._-]+)\1/.exec(cmd);
  if (m && data.sessionID) jobOfSession.set(data.sessionID, m[2]);
}

/**
 * A permission prompt: the running job whose folder holds the path waits, with the prompt as its question; a path outside every
 * job folder (a garbled one) is matched by the session's job instead.
 */
function jobWaits(directory, data) {
  const paths = (data.resources || []).map(norm).filter(Boolean);
  const byJob = data.sessionID && jobOfSession.get(data.sessionID);
  for (const { file, job } of boardJobs(directory)) {
    if (job.state !== "running") continue;
    const folder = job.folder ? norm(job.folder) : "";
    const inFolder = folder && paths.some((p) => p === folder || p.startsWith(folder + "/"));
    if (!inFolder && !(byJob && job.id === byJob)) continue;
    job.state = "waiting";
    job.permission = data.id;
    // the session that asks: `aihub jobs answer` replies to it (once, or reject)
    if (data.sessionID) job.session = data.sessionID;
    job.question = { text: `approval: ${data.action || "permission"} ${String((data.resources || [])[0] || "").slice(0, 160)}`, kind: "permission" };
    job.reason = "waits for a permission (opencode)";
    try {
      writeJob(file, job);
    } catch {
      // the board is a convenience here: the run goes on without it
    }
  }
}

/** The permission was answered: the job that waited for it runs again. */
function jobGoesOn(directory, data) {
  for (const { file, job } of boardJobs(directory)) {
    if (job.state !== "waiting" || !job.permission || job.permission !== data.requestID) continue;
    job.state = "running";
    delete job.permission;
    delete job.question;
    delete job.reason;
    try {
      writeJob(file, job);
    } catch {
      // as above
    }
  }
}

/** A tool call of a subagent that runs this long is stopped: the subagent comes back to its orchestrator, which starts it again. */
export const HUNG_TOOL_MS = 10 * 60_000;

/**
 * Tool calls of subagents (sessions with a parent) that are still running. A call that never comes back (a patch of 14 new
 * files hung in the core measurement) would hold the orchestrator forever: after HUNG_TOOL_MS its session is interrupted, once.
 * A timer runs only while such a call is open.
 */
export function toolWatch(interrupt, now = () => Date.now(), every = (fn, ms) => setInterval(fn, ms)) {
  const children = new Set();
  const names = new Map();
  const open = new Map();
  let timer;
  const stopTimer = () => {
    if (timer && !open.size) {
      clearInterval(timer);
      timer = undefined;
    }
  };
  const tick = () => {
    for (const [id, t] of open) {
      if (t.stopped || now() - t.at < HUNG_TOOL_MS) continue;
      t.stopped = true;
      try {
        void Promise.resolve(interrupt(t.sessionID, t.name)).catch(() => {});
      } catch {
        // a session that cannot be interrupted stays as it is
      }
      open.delete(id);
    }
    stopTimer();
  };
  return {
    open,
    tick,
    onEvent(event) {
      const type = event && event.type;
      const data = (event && event.data) || {};
      if (type === "session.created" && data.parentID && data.sessionID) children.add(data.sessionID);
      if (!data.sessionID || !children.has(data.sessionID)) return;
      if (type === "session.tool.input.started" && data.id) names.set(data.id, data.name);
      else if (type === "session.tool.called" && data.id) {
        open.set(data.id, { sessionID: data.sessionID, name: names.get(data.id) || "tool", at: now() });
        if (!timer) timer = every(tick, 60_000);
        if (timer && timer.unref) timer.unref();
      } else if (/^session\.tool\.(success|failed|error|cancelled|aborted)$/.test(type) && data.id) {
        open.delete(data.id);
        names.delete(data.id);
        stopTimer();
      }
    },
  };
}

export const NUDGE_MAX = 3;
export const RETRY_MS = [30_000, 120_000, 600_000];

const goalActive = (run) => !!run.goal && run.goal.state === "active" && !run.stopped;
/** Waits for the user: a plan to approve, an opencode prompt or question (not the plugin's own "turn ended"). */
const waitsForUser = (run) => !!run.waiting && (!!run.planFile || run.waitingBy !== "idle");

/** What changes when the agent makes progress: its step and label, and the states of the story's job board. */
function progressOf(directory, run) {
  const board = join(directory, `.aihub-jobs-${run.id}`);
  let jobs = "";
  try {
    if (existsSync(board))
      jobs = readdirSync(board)
        .filter((f) => f.endsWith(".json"))
        .sort()
        .map((f) => `${f}:${String(JSON.parse(readFileSync(join(board, f), "utf8")).state ?? "")}`)
        .join(",");
  } catch {
    jobs = "?";
  }
  return `${run.step}/${run.total}|${run.label}|${jobs}|${gitActivity(directory)}`;
}

/** The newest change in the reflog (a commit, a checkout) of the folder and its repositories: a stat per repository, no process. */
function gitActivity(directory) {
  let newest = 0;
  const look = (dir) => {
    try {
      const dot = join(dir, ".git");
      if (!existsSync(dot)) return;
      let gitDir = dot;
      const text = statSync(dot).isFile() ? readFileSync(dot, "utf8") : "";
      const m = /^gitdir:\s*(.+)$/m.exec(text);
      if (m) gitDir = m[1].trim();
      const t = statSync(join(gitDir, "logs", "HEAD")).mtimeMs;
      if (t > newest) newest = t;
    } catch {
      // no reflog: no git activity to count
    }
  };
  look(directory);
  try {
    for (const d of readdirSync(directory, { withFileTypes: true })) if (d.isDirectory() && !d.name.startsWith(".")) look(join(directory, d.name));
  } catch {
    // an unreadable folder counts as no activity
  }
  return Math.floor(newest);
}

/** The turn ended: a follow-up for a run whose goal is not reached; false when nothing was sent (the run then waits for input). */
function nudge(directory, sessionID, send, eventID) {
  let text;
  let seen = false;
  let child = false;
  update(
    directory,
    (run) => {
      if (!goalActive(run) || waitsForUser(run) || run.blocked) return false;
      // the goal follow-up goes to the run's own session only; a subagent's session that ends is not the run ending
      if (run.session && sessionID !== run.session) return !(child = true) && false;
      // one event, one follow-up (also when the plugin runs twice for this folder)
      if (eventID && run.lastEvent === eventID) return !(seen = true) && false;
      run.lastEvent = eventID;
      const sig = progressOf(directory, run);
      const count = run.nudge && run.nudge.sig === sig ? run.nudge.count + 1 : 1;
      if (count > NUDGE_MAX) {
        run.blocked = `no progress after ${NUDGE_MAX} follow-ups`;
        delete run.nudge;
        return true;
      }
      run.nudge = { count, sig, at: new Date().toISOString() };
      delete run.retries;
      const goal = String(run.goal.text).slice(0, 200);
      text =
        count === 1
          ? `The goal is not reached yet: ${goal}. Go on with the next task (check with: aihub goal check --id ${run.id}; reached: aihub goal done --id ${run.id}).`
          : `Still not reached and no progress since the last follow-up: ${goal}. Take a different approach for the step that is stuck, or note it as blocked and go on with the rest (aihub goal check --id ${run.id}).`;
      return true;
    },
    true,
  );
  if (text) send(sessionID, text);
  return !!text || seen || child;
}

/**
 * The model's window ran full. opencode then stops the run with "Context overflow: ... Please start a new session or use
 * /compact to reduce context" (its own summary comes too late when the model's real window is smaller than the catalog
 * says). The same request again would overflow again, so the chat is summarised first.
 */
export const OVERFLOW = /context overflow|prompt is too long|prompt too long|context[ _-]?length|maximum context|too many tokens|exceeds the (?:model'?s )?(?:context|token limit|maximum)/i;
/** After this long the summary is not of this overflow any more: nothing is sent for it. */
export const COMPACT_WAIT_MS = 15 * 60_000;
/** With a goal the run goes on by itself after the summary; a new chat is never the answer. */
export const OVERFLOW_GO_ON = "aihub: this chat ran over the model's window and has been summarised now. Go on with the goal where you were; a new chat is not needed.";
/** Without a goal: one line, no model call; the user decides. */
export const OVERFLOW_SAID = 'aihub: this chat ran over the model\'s window and has been summarised now. Say "ga door" (go on) to continue here; a new chat is not needed.';
/** Chats sent to a summary after an overflow, with the time. */
const compacting = new Map();

/** `opencode api POST /api/session/<id>/compact`: the same request as /compact, from the plugin (opencode 2.4 and later). */
export function compactCommand(sessionID, platform = process.platform) {
  const id = String(sessionID).replace(/[^A-Za-z0-9_-]/g, "");
  const args = ["api", "POST", `/api/session/${id}/compact`, "--data", "{}"];
  return platform === "win32" ? { command: ["opencode", ...args].join(" "), args: [], shell: true } : { command: "opencode", args, shell: false };
}

/** A goal pushes this chat on: opencode's own /goal, or the aihub goal of a running run in this folder. */
function goalOn(directory, sessionID, act) {
  if (act.todo && act.todo.goals && act.todo.goals.has(sessionID)) return true;
  let on = false;
  update(directory, (run) => {
    on = on || goalActive(run);
    return false;
  });
  return on;
}

/** A model error during a run with a goal: try again later, at most three times. */
function retry(directory, sessionID, reason, send, later, eventID) {
  let delay;
  update(
    directory,
    (run) => {
      if (!goalActive(run) || waitsForUser(run)) return false;
      if (eventID && run.lastEvent === eventID) return false;
      run.lastEvent = eventID;
      const n = run.retries || 0;
      if (n >= RETRY_MS.length) return false;
      run.retries = n + 1;
      delay = RETRY_MS[n];
      return true;
    },
    true,
  );
  if (delay !== undefined) later(delay, () => send(sessionID, `The last attempt stopped on an error (${reason}). Go on where you were.`));
}

/** Follow-ups for the same state of the to-do list (nothing closed in between), and in all per message of the user. */
export const TODO_NUDGE_SAME = 2;
export const TODO_NUDGE_MAX = 12;

/**
 * What a chat does besides its own turn, kept from the events: which sessions are subagents and of whom, which of them run,
 * which chats have an active opencode goal, and what was said about the to-do list already.
 */
export const newTodoMem = () => ({ parent: new Map(), running: new Set(), goals: new Set(), said: new Map() });

export function todoEvent(mem, type, data) {
  const id = data.sessionID;
  if (!id) return;
  if (type === "session.created" && data.parentID) mem.parent.set(id, data.parentID);
  else if (type === "session.execution.started" && mem.parent.has(id)) mem.running.add(id);
  else if ((type === "session.execution.succeeded" || type === "session.execution.failed") && mem.parent.has(id)) mem.running.delete(id);
  else if (type === "rpc.opencode.goal.changed") data.goal && data.goal.status !== "complete" && data.goal.status !== "paused" ? mem.goals.add(id) : mem.goals.delete(id);
  // the user spoke: the count starts again (what was said for this state of the list stays said)
  else if (type === "session.inbox.enqueued" && data.item && data.item.type === "user" && mem.said.has(id)) mem.said.get(id).total = 0;
}

/**
 * The turn of a chat ended: the follow-up for its open to-do points, or undefined when none is due. `todo` is the chat's note
 * of its list (readTodo); open counts the points the agent itself can go on with.
 */
export function todoFollowUp(mem, sessionID, todo, handed) {
  if (!todo || !(todo.open > 0) || handed || mem.parent.has(sessionID) || mem.goals.has(sessionID)) return undefined;
  // its subagents still run: their results start its next turn by themselves
  for (const kid of mem.running) if (mem.parent.get(kid) === sessionID) return undefined;
  const sig = `${todo.key}|${todo.done}|${todo.open}|${todo.waiting}|${todo.total}`;
  const m = mem.said.get(sessionID) || { sig: "", same: 0, total: 0 };
  const same = m.sig === sig ? m.same + 1 : 1;
  if (same > TODO_NUDGE_SAME || m.total >= TODO_NUDGE_MAX) return undefined;
  mem.said.set(sessionID, { sig, same, total: m.total + 1 });
  const lines = (todo.lines || []).filter((l) => /^\[[ >]\]/.test(l)).join("\n");
  return same === 1
    ? `aihub: the to-do list still has ${todo.open} open point(s) (${todo.done}/${todo.total} done):\n${lines}\nGo on with the first one now and close it in one call (aihub todo done <n> --note "<result>"). A point that waits for a run or for the user's answer: aihub todo wait <n> --why "<what it waits for>", then end your turn and name it. The user said to leave them: aihub todo drop --all.`
    : `aihub: still ${todo.open} open point(s) and nothing was closed since the last follow-up:\n${lines}\nFinish one now, or say what blocks it: aihub todo wait <n> --why "<what it waits for>".`;
}

/**
 * One sentence for the shell tool's description: a command that only waits runs in the background at once. Started in the
 * foreground it blocked the chat for the whole shell limit first (18 waits of 2 minutes on one day, 26 of 49 busy minutes
 * of one chat). Advice in the tool the model reads at every call; nothing is refused.
 */
export const WAIT_HINT =
  "A command that only waits (aihub wait, aihub pipeline follow, aihub watch): start it with background set to true; its result wakes this chat when it ends. In the foreground it blocks the chat until the time limit.";

/** Adds WAIT_HINT to the shell tool of a model call's tools (once); false when there is no such tool or it has it already. */
export function waitInBackground(tools) {
  if (!tools || typeof tools !== "object") return false;
  const shell = tools.shell || tools.bash;
  if (!shell || typeof shell.description !== "string" || shell.description.includes(WAIT_HINT)) return false;
  shell.description = `${shell.description}\n\n${WAIT_HINT}`;
  return true;
}

/** `aihub handoff --new-chat` marked this chat as handed off: the user goes on in a new chat. */
export const handedOff = (sessionID, env = process.env) =>
  existsSync(join(configHome(env), "sessions", `handed-off-${String(sessionID).replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80)}.json`));

/**
 * opencode's own continuation of a chat: the follow-up of its goal, the resume after a server restart, or the result of a
 * command it left running in the background (that wakes the chat too: a handed-off chat went on for hours on those).
 */
const continuation = (data) => {
  const m = data.metadata || {};
  return m.source === "goal" || m.source === "shell" || m.notice === "restart" || data.description === "Continuing after restart";
};

/** Handed-off chats whose continuation was admitted: that execution is interrupted when it starts just after the event. */
const stopNext = new Map();
const STOP_NEXT_MS = 30_000;

/**
 * One event of opencode 2.0 for the run files of `directory`; `sessions` holds the sessions seen in that folder. `act` sends a
 * follow-up message (`send(sessionID, text)`) and plans a retry (`later(ms, fn)`); without it nothing is sent.
 */
export function onEvent(directory, sessions, event, act) {
  const type = event && event.type;
  const raw = (event && event.data) || {};
  // a question of the agent is a form in opencode 2.0 (form.created carries its session inside data.form)
  const data = raw.sessionID || !raw.form ? raw : { ...raw, sessionID: raw.form.sessionID };
  const where = event && event.location && event.location.directory;
  if (where !== undefined) {
    if (!same(where, directory)) return;
    if (data.sessionID) sessions.add(data.sessionID);
  } else if (!data.sessionID || !sessions.has(data.sessionID)) return;
  // a handed-off chat starts no new work: opencode's goal follow-up or restart resume is stopped (the step it was on is done)
  if (type === "session.synthetic" && act && act.interrupt && continuation(data) && handedOff(data.sessionID, act.env)) {
    stopNext.set(data.sessionID, Date.now());
    return void act.interrupt(data.sessionID);
  }
  if (type === "session.execution.started" && act && act.interrupt && stopNext.has(data.sessionID)) {
    const at = stopNext.get(data.sessionID);
    stopNext.delete(data.sessionID);
    // later work in that chat is the user's own: never interrupted
    if (Date.now() - at < STOP_NEXT_MS) return void act.interrupt(data.sessionID);
  }
  if (act && act.todo) todoEvent(act.todo, type, data);
  if (type === "session.tool.called") learnJob(data);
  if (type === "permission.asked") {
    update(directory, wait("approval", "opencode"));
    // a subagent's permission prompt is not seen by its orchestrator: the job that works in that folder shows it on the board
    jobWaits(directory, data);
  } else if (type === "permission.replied") jobGoesOn(directory, data);

  else if (type === "form.created" || type === "question.asked") update(directory, wait("input", "opencode"));
  if (type === "permission.replied" || type === "form.replied" || type === "form.cancelled" || type === "question.replied" || type === "question.rejected") update(directory, resume);
  else if (type === "session.execution.failed") {
    update(directory, (run) => {
      run.error = reasonOf(data.error);
      return true;
    });
    // the window ran full: summarise first (a retry of the same request would overflow again), then go on (below)
    if (act && act.compact && !aihubOff(data.sessionID, act.env) && OVERFLOW.test(reasonOf(data.error)) && !compacting.has(data.sessionID)) {
      if (!onceForEvent(event, "overflow", act.env)) return;
      compacting.set(data.sessionID, Date.now());
      return void act.compact(data.sessionID);
    }
    if (act && !aihubOff(data.sessionID, act.env)) retry(directory, data.sessionID, reasonOf(data.error), act.send, act.later, event.id);
  } else if ((type === "session.compaction.ended" || type === "session.compaction.failed") && compacting.has(data.sessionID)) {
    const at = compacting.get(data.sessionID);
    compacting.delete(data.sessionID);
    if (!act || Date.now() - at > COMPACT_WAIT_MS || aihubOff(data.sessionID, act.env)) return;
    if (type === "session.compaction.failed") return void (act.say && act.say(data.sessionID, "aihub: this chat ran over the model's window and the summary failed. /compact summarises it here; then say \"ga door\". A new chat is not needed."));
    if (goalOn(directory, data.sessionID, act)) return void act.send(data.sessionID, OVERFLOW_GO_ON);
    if (act.say) act.say(data.sessionID, OVERFLOW_SAID);
  } else if (type === "session.execution.succeeded") {
    // a goal that is not reached: the agent goes on; else the turn ended while the run says busy: it waits for the user
    // the user switched aihub off for this chat: nothing is sent into it
    const quiet = act && aihubOff(data.sessionID, act.env);
    if (act && !quiet && nudge(directory, data.sessionID, act.send, event.id)) return;
    // open points on the to-do list the user asked for in this chat: one follow-up with them (one read of a small file, only at a turn end)
    const todo = act && act.todo && !quiet ? readTodo(data.sessionID, act.env) : undefined;
    const more = todo ? todoFollowUp(act.todo, data.sessionID, todo, handedOff(data.sessionID, act.env)) : undefined;
    // one follow-up per turn end, also when the plugins of several folders see it (a chat that moved)
    if (more) return void (onceForEvent(event, "todo", act.env) && act.send(data.sessionID, more));
    update(directory, (run) => (run.error || run.waiting ? false : wait("input", "idle")(run)));
  }
  else if (type === "session.execution.started") update(directory, resume);
}

export default {
  id: "aihub-run-state",
  setup: async (ctx) => {
    const directory = ctx && ctx.location && ctx.location.directory;
    if (!directory) return;
    const sessions = new Set();
    // before every model call: the shell tool says that a wait goes to the background (opencode 2.4+; older ones have no hook)
    if (ctx.session && typeof ctx.session.hook === "function") {
      try {
        await ctx.session.hook("context", async (input) => void waitInBackground(input && input.tools));
      } catch {
        // no context hook in this opencode: the skills say it too
      }
    }
    const events = ctx.event.subscribe();
    void (async () => {
      try {
        const act = {
          send: (sessionID, text) => void Promise.resolve(ctx.session.prompt({ sessionID, text })).catch(() => {}),
          later: (ms, fn) => setTimeout(fn, ms).unref?.(),
          interrupt: (sessionID) => void Promise.resolve(ctx.session.interrupt({ sessionID })).catch(() => {}),
          // a synthetic message without resume: the user sees it, no model call starts
          say: (sessionID, text) => void Promise.resolve(ctx.session.synthetic && ctx.session.synthetic({ sessionID, text, description: "aihub: summarised", resume: false })).catch(() => {}),
          // one process per overflow (rare): opencode's own api asks the service to summarise this chat
          compact: (sessionID) => {
            try {
              const c = compactCommand(sessionID);
              spawn(c.command, c.args, { shell: c.shell, detached: true, stdio: "ignore", windowsHide: true }).unref();
            } catch {
              // no opencode api here: the run stops as before, and opencode says /compact itself
            }
          },
          todo: newTodoMem(),
        };
        // a subagent's tool call that hangs: its session is interrupted after HUNG_TOOL_MS (once), so the orchestrator goes on
        const tools = toolWatch((sessionID) => ctx.session.interrupt({ sessionID }));
        for await (const event of events) {
          onEvent(directory, sessions, event, act);
          tools.onEvent(event);
        }
      } catch {
        // the event stream ended (the server stops): nothing to clean up
      }
    })();
  },
};
