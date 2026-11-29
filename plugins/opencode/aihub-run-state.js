// aihub: tells a story run (Run End to End) that opencode waits for the user. When opencode asks for a permission or the
// agent asks a question, the run state of the story in this folder (.aihub-run-<id>.json, written by `aihub story
// progress`) gets waiting: true, so the bar shows "Agent waits for you". The answer clears it again. Only a run that is
// running is touched; no process is started, nothing else is read or written.
import { readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const RUN_FILE = /^\.aihub-run-\d+\.json$/;

function mark(directory, waitingFor) {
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
      if (waitingFor) {
        if (run.waiting && run.waitingFor === waitingFor) continue;
        run.waiting = true;
        run.waitingFor = waitingFor;
      } else {
        // only what this plugin set is cleared: a plan stop written by the agent stays until its next step
        if (!run.waiting || (run.waitingFor !== "approval" && run.waitingFor !== "input") || run.planFile) continue;
        delete run.waiting;
        delete run.waitingFor;
      }
      run.updatedAt = new Date().toISOString();
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(run, null, 2) + "\n", "utf8");
      renameSync(tmp, file);
    } catch {
      // a run file that cannot be read or written is left alone
    }
  }
}

export const AihubRunState = async ({ directory }) => ({
  event: async ({ event }) => {
    const type = event && event.type;
    if (type === "permission.asked") mark(directory, "approval");
    else if (type === "question.asked") mark(directory, "input");
    else if (type === "permission.replied" || type === "question.replied" || type === "question.rejected") mark(directory, undefined);
  },
});
