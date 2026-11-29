// aihub (opencode 2.0): tells a story run (Run End to End) what opencode itself is doing, so the bar never shows a run as busy
// when it is not. In the run state of the story in this folder (.aihub-run-<id>.json, written by `aihub story progress`):
// - a permission prompt or a question of the agent: waiting (approval or input); the answer clears it;
// - the agent ended its turn without saying so (the execution succeeded): waiting for input;
// - the execution failed (for example a TLS or network error of the model): error with a short reason.
// The next work clears what it set. Only a run that is running is touched; no process is started, no network is used,
// nothing but that run file is read or written. opencode 2.0 runs one background server for all folders: only the
// sessions of this plugin's folder count.
import { readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const RUN_FILE = /^\.aihub-run-\d+\.json$/;

/** Changes every running run file of the folder; `change` returns false to leave a file as it is. */
function update(directory, change) {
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
      if (!run || !run.running) continue;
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

/** One event of opencode 2.0 for the run files of `directory`; `sessions` holds the sessions seen in that folder. */
export function onEvent(directory, sessions, event) {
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
  else if (type === "session.execution.failed")
    update(directory, (run) => {
      run.error = reasonOf(data.error);
      return true;
    });
  else if (type === "session.execution.succeeded")
    // the turn ended while the run still says busy: the agent waits for the user (an error keeps its reason)
    update(directory, (run) => (run.error || run.waiting ? false : wait("input", "idle")(run)));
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
        for await (const event of events) onEvent(directory, sessions, event);
      } catch {
        // the event stream ended (the server stops): nothing to clean up
      }
    })();
  },
};
