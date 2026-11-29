import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "../lib/args.js";
import { configHome } from "../lib/configHome.js";
import type { Ctx } from "../lib/context.js";
import { AihubError } from "../lib/errors.js";
import type { JobQuestion } from "../lib/jobs.js";
import { folderKey } from "../lib/newChat.js";
import { answerSession } from "../lib/opencodeApi.js";
import { answerValue } from "./jobs.js";

const USAGE = "usage: aihub session status|answer --folder <dir> [--choice <n> | --text-file <file>] [--json]";

interface AgentStatus {
  schema: 1;
  directory: string;
  session: string;
  state: "working" | "waiting" | "done" | "error";
  waitingFor?: "input" | "approval";
  question?: JobQuestion;
  error?: string;
  last?: string;
  updatedAt: string;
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

/**
 * aihub session status --folder <dir>: what the agent of that folder is doing (working, waiting with its question, done, error).
 * aihub session answer --folder <dir> (--choice <n> | --text-file <file>): answers what it waits for, in its own session (a form
 * gets the value, a permission once or reject, else a message), then the status is working again. For the status bar.
 */
export async function run(argv: string[], ctx: Ctx): Promise<void> {
  const [sub, ...rest] = argv;
  if (sub !== "status" && sub !== "answer") throw new AihubError(USAGE);
  const v = parse(rest, { folder: { type: "string" }, choice: { type: "string" }, "text-file": { type: "string" }, json: { type: "boolean" } }).values;
  const folder = resolve(v.folder ?? ctx.cwd);
  const st = readStatus(ctx.env, folder);
  if (sub === "status") {
    if (v.json) return void ctx.out(JSON.stringify(st ?? { schema: 1, directory: folder, state: null }));
    return void ctx.out(st ? `${st.state}${st.question ? `: ${st.question.text}` : st.error ? `: ${st.error}` : st.last ? `: ${st.last}` : ""}` : "no agent status for this folder");
  }
  try {
    if (!st?.session) throw new AihubError(`no agent session known for ${folder} (the opencode 2.0 plugin writes it once the agent works there)`);
    const a = answerValue(st.question, v.choice, v["text-file"]);
    const r = answerSession(st.session, a.value, { choice: a.choice });
    const file = agentStatusFile(ctx.env, folder);
    const next: AgentStatus = { ...st, state: "working", updatedAt: new Date((ctx.now ?? Date.now)()).toISOString() };
    delete next.waitingFor;
    delete next.question;
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(next) + "\n", "utf8");
    renameSync(tmp, file);
    ctx.out(v.json ? JSON.stringify({ ...r, folder }) : `answered (${r.kind}) in ${r.sessionID}`);
  } catch (e) {
    if (v.json) ctx.out(JSON.stringify({ ok: false, message: (e as Error).message.split("\n")[0] }));
    throw e;
  }
}
