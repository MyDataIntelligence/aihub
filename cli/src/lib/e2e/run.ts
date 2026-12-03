import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BrowseError } from "../browse/core.js";
import { configHome } from "../configHome.js";
import { withRealPath } from "../opencodePermission.js";
import { subagentModels } from "../install.js";
import type { Ctx } from "../context.js";
import { readState, setFolderOf, stateFile, withStateLock, writeState, type RunState } from "./state.js";
import { chatList, readList } from "../todo.js";

/** The progress of a run, written by the agent (`aihub story progress`) and read by the bar for its badge. */
export const WAITING_FOR = ["plan", "input", "approval"] as const;

export function progress(ctx: Ctx, o: { id: number; step?: number; total?: number; label?: string; steps?: string[]; done?: boolean; action?: string; options?: Record<string, boolean>; stop?: boolean; waiting?: string; planFile?: string; resume?: boolean; question?: RunState["question"]; session?: string }): RunState & { stateFile: string } {
  const file = stateFile(ctx, o.id, "run");
  const empty: RunState = { schema: 1, id: o.id, running: false, step: 0, total: 0, label: "", steps: [], updatedAt: "" };
  const writing = o.step !== undefined || o.total !== undefined || o.label !== undefined || o.steps !== undefined || o.done || o.action !== undefined || o.options !== undefined || o.stop || o.waiting !== undefined || o.resume || o.session !== undefined;
  if (!writing) return { ...fromTodo(ctx, readState<RunState>(file, empty)), stateFile: file };
  // read and write as one step: the plugin and another agent write the same file
  return withStateLock(file, () => progressLocked(ctx, o, file, readState<RunState>(file, empty)));
}

/**
 * A run whose chat has a to-do list (the user asked for one; `aihub prompt render story-run` then puts the steps on it): a
 * reader (the bar's badge) gets step, total and label from that chat's list. A run that reported its own steps keeps them.
 */
function fromTodo(ctx: Ctx, cur: RunState): RunState {
  if (cur.steps.length || cur.stopped || !cur.session) return cur;
  const list = readList(chatList(ctx.env, cur.session));
  const items = list.items.filter((i) => i.state !== "dropped");
  if (!items.length) return cur;
  const open = (i: (typeof items)[number]) => i.state !== "done";
  const at = items.findIndex((i) => i.state === "doing");
  const now = at >= 0 ? at : items.findIndex(open);
  const label = (i: (typeof items)[number]) => i.text.replace(/\s+/g, " ").trim().slice(0, 80);
  return { ...cur, running: now >= 0, step: now >= 0 ? now + 1 : items.length, total: items.length, label: now >= 0 ? label(items[now]) : "", steps: items.map(label), updatedAt: list.updatedAt || cur.updatedAt };
}

function progressLocked(ctx: Ctx, o: Parameters<typeof progress>[1], file: string, cur: RunState): RunState & { stateFile: string } {
  const now = new Date((ctx.now ?? Date.now)()).toISOString();
  const next: RunState = { ...cur, id: o.id, updatedAt: now };
  // the run goes on (a step, done, stop, resume, a new action): the agent no longer waits for the user
  delete next.waiting;
  delete next.waitingFor;
  delete next.planFile;
  delete next.waitingBy;
  delete next.error;
  delete next.question;
  if (o.session) next.session = o.session;
  if (o.waiting !== undefined) {
    if (!(WAITING_FOR as readonly string[]).includes(o.waiting)) throw new BrowseError("badInput", `--waiting is ${WAITING_FOR.join(", ")}`);
    if (o.waiting === "plan" && !o.planFile) throw new BrowseError("badInput", "--waiting plan needs --plan-file (aihub story plan-file --id N names it)");
    next.waiting = true;
    next.waitingFor = o.waiting as RunState["waitingFor"];
    if (o.planFile) next.planFile = o.planFile;
    if (o.question) next.question = o.question;
    next.running = true;
  }
  if (o.action !== undefined) {
    // a new action starts a new run: old steps and a Stop are forgotten
    if (o.action !== cur.action || cur.stopped || !cur.running) Object.assign(next, { step: 0, total: 0, label: "", steps: [], running: false, stopped: false, options: undefined });
    next.action = o.action;
    // Run End to End has a goal: the story finished (the user's own goal wins); the agent goes on until it is reached
    const g = (next as { goal?: { state: string; by?: string } }).goal;
    if (o.action === "story-run" && g && g.state === "paused") Object.assign(next, { goal: { ...g, state: "active" }, autopilot: true });
    else if (o.action === "story-run" && (!g || (g.by === "run" && g.state === "done"))) {
      Object.assign(next, { goal: { text: `story ${o.id}: a pull request with every acceptance criterion proven and a green pipeline`, state: "active", setAt: now, by: "run" }, autopilot: true });
    }
  }
  if (o.options) next.options = o.options;
  if (o.steps?.length) next.steps = o.steps;
  if (o.total !== undefined) next.total = o.total;
  if (o.step !== undefined) {
    if (o.step < 1) throw new BrowseError("badInput", "--step starts at 1");
    next.step = o.step;
    next.running = true;
  }
  if (o.label !== undefined) next.label = o.label;
  // the time per step: a new run starts a new list; time the run waited for the user (set by the agent or the plugin) counts apart
  if (o.action !== undefined && next.step === 0) (next.times = []), delete next.endedAt;
  const times = [...(next.times ?? [])];
  const last = times[times.length - 1];
  if (cur.waiting && last) times[times.length - 1] = { ...last, waitedMs: (last.waitedMs ?? 0) + Math.max(0, Date.parse(now) - Date.parse(cur.updatedAt || now)) };
  if (o.step !== undefined && (!last || last.step !== next.step)) times.push({ step: next.step, label: next.label, startedAt: now });
  else if (o.label !== undefined && times.length) times[times.length - 1] = { ...times[times.length - 1], label: next.label };
  if (times.length) next.times = times;
  if (o.done && !next.endedAt) next.endedAt = now;
  if (!next.total) next.total = Math.max(next.steps.length, next.step);
  if (next.step && next.label && next.steps.length < next.step) {
    // a step that was not announced in --steps joins the list
    next.steps = [...next.steps, ...Array(next.step - next.steps.length - 1).fill(""), next.label];
  }
  if (o.done) {
    next.running = false;
    next.step = next.total;
  }
  if (o.stop) {
    next.running = false;
    next.stopped = true;
    // Stop pauses the goal: no autopilot until the user starts again
    const g = (next as { goal?: { state: string } }).goal;
    if (g && g.state === "active") Object.assign(next, { goal: { ...g, state: "paused" }, autopilot: undefined });
  }
  next.rev = writeState(file, next);
  return { ...next, stateFile: file };
}

const mins = (ms: number) => (ms < 90_000 ? `${Math.max(0, Math.round(ms / 1000))}s` : `${Math.round(ms / 60_000)}m`);

/**
 * How long each step took, and how much of it was waiting for the user: `1 Read 40s; 3 Build 18m (6m waiting for you)`.
 * A step ends when the next one starts; the last one at the end of the run, else now.
 */
export function timesView(r: RunState, nowMs: number): { rows: { step: number; label: string; ms: number; waitedMs: number }[]; text: string } {
  const t = r.times ?? [];
  const rows = t.map((x, i) => {
    const end = t[i + 1] ? Date.parse(t[i + 1].startedAt) : r.endedAt ? Date.parse(r.endedAt) : nowMs;
    return { step: x.step, label: x.label, ms: Math.max(0, end - Date.parse(x.startedAt)), waitedMs: x.waitedMs ?? 0 };
  });
  return { rows, text: rows.map((x) => `${x.step} ${x.label} ${mins(x.ms)}${x.waitedMs >= 30_000 ? ` (${mins(x.waitedMs)} waiting for you)` : ""}`).join("; ") };
}

/** The steps with their state for the bar's menu: done, running (the current one) and queued. */
export function stepsView(r: RunState): { label: string; state: "done" | "running" | "queued" }[] {
  const n = Math.max(r.total, r.steps.length);
  return Array.from({ length: n }, (_, i) => ({ label: r.steps[i] || `${i + 1}`, state: i + 1 < r.step || (!r.running && r.step >= i + 1) ? "done" : i + 1 === r.step && r.running ? "running" : "queued" }));
}

// ---- YOLO: the opencode permissions of a set folder, inside the fixed limits -----------------------------------------

/**
 * In YOLO mode opencode does not ask before an edit or a command, except for what crosses the limits: those stay
 * refused. The rules go into `opencode.json` in the set folder (opencode reads it from the folder it starts in). Without
 * YOLO the file is removed again (only when it is still ours). Patterns are opencode's bash wildcards.
 */
export const LIMIT_DENY = [
  "git push * main*",
  "git push * master*",
  "git push * staging*",
  "git push *:main*",
  "git push *:staging*",
  "git push --force*",
  "git push -f*",
  "git push * --force*",
  "git push * -f *",
  "git merge *",
  "git rebase * main",
  "aihub pr complete*",
  "aihub cherry-pick*--direct*",
  "aihub release run*",
  "aihub fabric deployment deploy*",
  "aihub fabric * --allow-env*",
  "az repos pr update*",
  "az pipelines release*",
];

/**
 * The set folder's own opencode.json that only names the chat's agent (opencode 2.0 has no `--agent` on its chat: `default_agent`
 * chooses it). The bar writes it; YOLO keeps its agent and puts it back when YOLO goes off.
 */
export function agentOnlyOf(text: string): string | undefined {
  try {
    const j = JSON.parse(text) as Record<string, unknown>;
    const keys = Object.keys(j).filter((k) => k !== "$schema" && k !== "model");
    return keys.length === 1 && keys[0] === "default_agent" && typeof j.default_agent === "string" ? j.default_agent : undefined;
  } catch {
    return undefined;
  }
}
/**
 * The chat's model goes into the folder's config too: opencode 2.0 ignores the `model:` of the primary agent's file (a subagent's
 * is used), only `model` in opencode.json or `--model` choose the chat's model.
 */
const agentOnlyText = (agent: string, model?: string) => JSON.stringify({ $schema: "https://opencode.ai/config.json", default_agent: agent, ...(model ? { model } : {}) }, null, 2) + "\n";

/** Two configs that differ only in their `model` (the model setting changed since): still aihub's. */
function sameButModel(a: string, b: string): boolean {
  try {
    const x = JSON.parse(a) as Record<string, unknown>;
    const y = JSON.parse(b) as Record<string, unknown>;
    delete x.model;
    delete y.model;
    return JSON.stringify(x) === JSON.stringify(y);
  } catch {
    return false;
  }
}

export function yoloConfig(storiesDir?: string, agent?: string, model?: string): Record<string, unknown> {
  return {
    $schema: "https://opencode.ai/config.json",
    ...(agent ? { default_agent: agent } : {}),
    ...(agent && model ? { model } : {}),
    permission: {
      edit: "allow",
      webfetch: "allow",
      bash: { "*": "allow", ...Object.fromEntries(LIMIT_DENY.map((p) => [p, "deny"])) },
      // the plan and the proposals of a run live in aihub's own config folder (stories/), outside the set: exactly that folder
      // also its real path (subst, junction, a redirected OneDrive folder): opencode compares the real path
      ...(storiesDir ? { external_directory: Object.fromEntries(withRealPath(storiesDir).map((d) => [`${d.replace(/\\/g, "/").replace(/\/$/, "")}/**`, "allow"])) } : {}),
    },
    // an agent's own rules win over the folder's (opencode 2.0: the aihub agent allows every command): the limits go into the
    // aihub agents here too, so they hold for them as well
    // "*": allow first: should opencode take this block instead of the agent file's rules, nothing else may fall back to asking
    agent: Object.fromEntries([...new Set([agent ?? "aihub", "aihub", "aihub-runner"])].map((a) => [a, { permission: { bash: { "*": "allow", ...Object.fromEntries(LIMIT_DENY.map((p) => [p, "deny"])) } } }])),
  };
}

const MARK = ".aihub-yolo.json";

export function yolo(ctx: Ctx, o: { on: boolean; folder?: string }): { yolo: boolean; folder: string; file: string; note?: string } {
  const folder = o.folder ?? setFolderOf(ctx.cwd);
  if (!folder) throw new BrowseError("badInput", "YOLO works in the folder of a story set; open the set first (or pass --folder)");
  const file = join(folder, "opencode.json");
  const mark = join(folder, MARK);
  const stories = join(configHome(ctx.env), "stories");
  const current = existsSync(file) ? readFileSync(file, "utf8") : undefined;
  // the agent the folder's chat starts with: from the agent-only file, or from YOLO's own file (the mark keeps it)
  const markInfo = existsSync(mark) ? (JSON.parse(readFileSync(mark, "utf8")) as { agent?: string }) : {};
  const agent = (current !== undefined ? agentOnlyOf(current) : undefined) ?? markInfo.agent;
  // the orchestrator's model (AIHUB_MODEL_ORCHESTRATOR / subagentModels.orchestrator): opencode 2.0 takes the chat's model only from here
  const model = agent ? subagentModels(ctx.env).orchestrator : undefined;
  const text = JSON.stringify(yoloConfig(stories, agent, model), null, 2) + "\n";
  if (o.on) {
    if (current !== undefined && !existsSync(mark) && current !== text && !sameButModel(current, text) && !agentOnlyOf(current)) throw new BrowseError("badInput", `${file} exists and is not from aihub; YOLO leaves it alone`);
    writeFileSync(file, text, "utf8");
    writeFileSync(mark, JSON.stringify({ schema: 1, on: new Date((ctx.now ?? Date.now)()).toISOString(), ...(agent ? { agent } : {}) }) + "\n", "utf8");
    return { yolo: true, folder, file };
  }
  if (current === undefined || agentOnlyOf(current)) {
    // the agent-only file stays, with the chat's model as configured now
    if (current !== undefined && agent && current !== agentOnlyText(agent, model)) writeFileSync(file, agentOnlyText(agent, model), "utf8");
    rmSync(mark, { force: true });
    return { yolo: false, folder, file };
  }
  if (current === text || sameButModel(current, text)) {
    // YOLO off: the agent-only file comes back when there was one, else the file goes
    if (agent) writeFileSync(file, agentOnlyText(agent, model), "utf8");
    else rmSync(file, { force: true });
    rmSync(mark, { force: true });
    return { yolo: false, folder, file };
  }
  return { yolo: existsSync(mark), folder, file, note: `${file} was changed by hand; remove it yourself to switch YOLO off` };
}
