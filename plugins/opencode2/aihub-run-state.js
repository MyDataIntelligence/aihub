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
// marked blocked instead of asking.
import { existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const RUN_FILE = /^\.aihub-run-\d+\.json$/;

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
      const run = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")); // a file saved by an editor may carry a BOM
      if (!run || (!all && !run.running)) continue;
      if (change(run) === false) continue;
      run.updatedAt = new Date().toISOString();
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(run, null, 2) + "\n", "utf8");
      renameSync(tmp, file);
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
  update(
    directory,
    (run) => {
      if (!goalActive(run) || waitsForUser(run) || run.blocked) return false;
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
  return !!text || seen;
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

/**
 * One event of opencode 2.0 for the run files of `directory`; `sessions` holds the sessions seen in that folder. `act` sends a
 * follow-up message (`send(sessionID, text)`) and plans a retry (`later(ms, fn)`); without it nothing is sent.
 */
export function onEvent(directory, sessions, event, act) {
  const type = event && event.type;
  const data = (event && event.data) || {};
  const where = event && event.location && event.location.directory;
  if (where !== undefined) {
    if (!same(where, directory)) return;
    if (data.sessionID) sessions.add(data.sessionID);
  } else if (!data.sessionID || !sessions.has(data.sessionID)) return;
  if (type === "permission.asked") update(directory, wait("approval", "opencode"));
  else if (type === "question.asked") update(directory, wait("input", "opencode"));
  else if (type === "permission.replied" || type === "question.replied" || type === "question.rejected") update(directory, resume);
  else if (type === "session.execution.failed") {
    update(directory, (run) => {
      run.error = reasonOf(data.error);
      return true;
    });
    if (act) retry(directory, data.sessionID, reasonOf(data.error), act.send, act.later, event.id);
  } else if (type === "session.execution.succeeded") {
    // a goal that is not reached: the agent goes on; else the turn ended while the run says busy: it waits for the user
    if (act && nudge(directory, data.sessionID, act.send, event.id)) return;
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
    const events = ctx.event.subscribe();
    void (async () => {
      try {
        const act = {
          send: (sessionID, text) => void Promise.resolve(ctx.session.prompt({ sessionID, text })).catch(() => {}),
          later: (ms, fn) => setTimeout(fn, ms).unref?.(),
        };
        for await (const event of events) onEvent(directory, sessions, event, act);
      } catch {
        // the event stream ended (the server stops): nothing to clean up
      }
    })();
  },
};
