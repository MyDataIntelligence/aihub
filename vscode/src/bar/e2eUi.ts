import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import * as vscode from "vscode";
import { cli, jsonOf } from "./runner";
import { BrowseMemo, type BrowseError } from "./browse";
import { storyErrorOf } from "./storiesUi";
import { STOP_ELSEWHERE } from "./e2e";
import { checkStoryAction, e2eArgs, freeTaskOf, idOf, TASK_COMMAND, needsFreshSession, needsStart, promptSaveCall, removeDir, runStateOf, setOf, slashCommand, STOP_ACTION, takePending, writePending, type RunChoices } from "./e2e";
import { BAR_COMMANDS } from "./types";
import { readSetFile } from "../../../cli/src/lib/setFile";
import { agentConfigText } from "./change";

/**
 * The set folder (aihub's own, not a repository) names the chat's agent in its opencode.json: opencode 2.0 has no `--agent` on its chat,
 * `default_agent` chooses it (1.x reads it too). Written once, only when the folder has no opencode.json (YOLO keeps the agent).
 */
function ensureSetAgent(folder: string): void {
  const agent = String(vscode.workspace.getConfiguration("aihub").get("chatAgentName", "aihub") ?? "");
  if (!agent) return;
  try {
    const file = join(folder, "opencode.json");
    if (!existsSync(file)) writeFileSync(file, agentConfigText(agent), "utf8");
  } catch {
    // a set folder that cannot be written: opencode starts with its own default agent
  }
}

/** An opencode.json that only names the chat's agent ($schema and default_agent): aihub's own, safe to replace. */
function isAgentOnly(file: string): boolean {
  try {
    const j = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const keys = Object.keys(j).filter((k) => k !== "$schema");
    return keys.length === 1 && keys[0] === "default_agent";
  } catch {
    return false;
  }
}

/** The CLI runs in this window's first folder, else in the home folder. */
const cwdOf = (): string => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? homedir();
const bad = (e: unknown): BrowseError => ({ error: { kind: "badInput", message: (e as Error).message } });
const same = (a: string, b: string) => a.replace(/[\\/]+$/, "").toLowerCase() === b.replace(/[\\/]+$/, "").toLowerCase();

/** Is this window the set? Its workspace file, or a first folder inside the set folder. */
export function windowIsSet(set: { folder: string; workspace?: string }): boolean {
  const wsFile = vscode.workspace.workspaceFile?.fsPath;
  if (wsFile && set.workspace && same(wsFile, set.workspace)) return true;
  return (vscode.workspace.workspaceFolders ?? []).some((f) => same(f.uri.fsPath, set.folder) || same(dirname(f.uri.fsPath), set.folder));
}

/**
 * Registers the Run End to End commands. `toOpencode` starts (or finds) the opencode tab of this window and sends the
 * slash command with Enter. Nothing runs at activation except one read of the pending-action file (see runPending).
 */
export function registerE2eCommands(reg: (id: string, f: (...a: any[]) => unknown) => void, toOpencode: (text: string, submit?: boolean, fresh?: boolean) => Promise<boolean>): void {
  const memo = new BrowseMemo();
  const json = async (args: string[]) => jsonOf<unknown>(await cli(args, cwdOf()));
  const read = <A>(build: (a: A) => string[]) => async (a: A) => {
    let args: string[];
    try {
      args = build(a ?? ({} as A));
    } catch (e) {
      return bad(e);
    }
    const r = await memo.read(args.join("\u0000"), `e2e|${(a as { project?: string })?.project ?? ""}`, () => json(args));
    return "error" in (r as object) && (r as BrowseError).error.kind === "failed" ? storyErrorOf((r as BrowseError).error.message) : r;
  };
  const write = <A>(build: (a: A) => string[]) => async (a: A) => {
    let args: string[];
    try {
      args = build(a ?? ({} as A));
    } catch (e) {
      return bad(e);
    }
    try {
      return await json(args);
    } catch (e) {
      return storyErrorOf(e);
    }
  };

  reg(BAR_COMMANDS.storyPrompt, read(e2eArgs.prompt));
  reg(BAR_COMMANDS.storyPrompts, read(e2eArgs.prompts));
  reg(BAR_COMMANDS.storyPromptReset, write(e2eArgs.promptReset));
  reg(BAR_COMMANDS.storyPromptSave, async (a: Parameters<typeof promptSaveCall>[0]) => {
    let call: ReturnType<typeof promptSaveCall>;
    try {
      call = promptSaveCall(a);
    } catch (e) {
      return bad(e);
    }
    try {
      return await json(call.args);
    } catch (e) {
      return storyErrorOf(e);
    } finally {
      removeDir(call.dir);
    }
  });
  // the badge reads the run state fresh every time (a small file; the bar may watch `stateFile` instead of asking)
  reg(BAR_COMMANDS.storyRunState, async (a: { id?: unknown; project?: string }) => {
    let args: string[];
    try {
      args = e2eArgs.runState(a);
    } catch (e) {
      return bad(e);
    }
    try {
      return runStateOf(await json(args));
    } catch (e) {
      return storyErrorOf(e);
    }
  });
  reg(BAR_COMMANDS.criteriaStatus, write(e2eArgs.criteriaStatus));
  reg(BAR_COMMANDS.criteriaProposal, write(e2eArgs.criteriaProposal));
  reg(BAR_COMMANDS.criteriaApply, write(e2eArgs.criteriaApply));

  reg(BAR_COMMANDS.storyAction, async (a: RunChoices & { id?: unknown; action?: unknown; repos?: unknown; yolo?: unknown; window?: unknown; org?: string; project?: string }) => {
    let id: number;
    let action: ReturnType<typeof checkStoryAction>;
    // Stop: the run is marked stopped and opencode gets Escape (it interrupts the agent); nothing else happens
    if (a?.action === STOP_ACTION) {
      try {
        id = idOf(a);
        const state = runStateOf(await json(e2eArgs.stop(id)));
        const interrupted = await toOpencode("\u001b", false);
        // no opencode tab here: the run was started in the set's own window; it is marked stopped and ends after its step
        return { id, action: STOP_ACTION, stopped: true, interrupted, state, ...(interrupted ? {} : { note: STOP_ELSEWHERE }) };
      } catch (e) {
        return e instanceof Error && /id is needed/.test(e.message) ? bad(e) : storyErrorOf(e);
      }
    }
    // a free task (no story): its set is this window; the agent gets /task (title, instructions, board from aihub task show)
    const here = windowSetFolder();
    const task = here ? freeTaskOf(a, readSetFile(here.folder)?.top) : undefined;
    if (task && here) {
      ensureSetAgent(here.folder);
      const started = await toOpencode(TASK_COMMAND, true);
      return { task: task.id, action: "task", command: TASK_COMMAND, folder: here.folder, window: "this", started };
    }
    try {
      id = idOf(a);
      action = checkStoryAction(a?.action);
    } catch (e) {
      return bad(e);
    }
    const command = slashCommand(action, id);
    try {
      // the story's set: reused when it is on this PC; a story without branches is started first (branches, set)
      let set: { folder: string; workspace?: string } | undefined;
      try {
        set = setOf(await json(e2eArgs.open({ id })));
      } catch (e) {
        if (!needsStart(String((e as Error).message))) throw e;
        set = setOf(await json(e2eArgs.start({ id, repos: a?.repos, activeState: (a as { activeState?: unknown })?.activeState, org: a?.org, project: a?.project })));
      }
      if (!set) return { error: { kind: "failed", message: `no set was made for ${id}` } };
      ensureSetAgent(set.folder);
      if (a?.yolo !== undefined) {
        try {
          await json(e2eArgs.yolo(set.folder, a.yolo === true));
        } catch (e) {
          // an aihub CLI older than the agent-only opencode.json (before 1.16) refuses it as "not from aihub": take our own file
          // away and let YOLO write its file (the chat then starts with its default agent until the CLI is updated)
          const file = join(set.folder, "opencode.json");
          if (!/not from aihub/.test(String((e as Error).message)) || !isAgentOnly(file)) throw e;
          rmSync(file, { force: true });
          await json(e2eArgs.yolo(set.folder, a.yolo === true));
        }
      }
      // the run before this one (read before the options reset it): stopped or ended means a new opencode session
      const before = await json(e2eArgs.runState({ id }))
        .then(runStateOf)
        .catch(() => undefined);
      // the dialog's options go into the run state; the prompt is filled with them (plan first, Fabric, Active, draft/anyway)
      await json(e2eArgs.options(id, action, a ?? {}));
      if (a?.setActive === true) await json(e2eArgs.activate(id, { org: a.org, project: a.project }));
      if (windowIsSet(set)) {
        // after a stopped or ended run: a new opencode tab, so a new session (the old one holds the earlier plan)
        const fresh = needsFreshSession(before);
        const started = await toOpencode(command, true, fresh);
        return { id, action, command, folder: set.folder, window: "this", started, ...(fresh ? { newSession: true } : {}) };
      }
      // another window: it starts the command itself when it opens (one small file, at most 2 minutes old)
      writePending(set.folder, { id, action, command, at: Date.now() });
      const target = vscode.Uri.file(set.workspace ?? set.folder);
      const newWindow = a?.window !== "this";
      await vscode.commands.executeCommand("vscode.openFolder", target, { forceNewWindow: newWindow });
      return { id, action, command, folder: set.folder, window: newWindow ? "new" : "this", started: false };
    } catch (e) {
      return storyErrorOf(e);
    }
  });
}

/** The set folder of this window (the workspace file's folder, else the first folder or its parent), when it has a set file. */
function windowSetFolder(): { folder: string } | undefined {
  const ws = vscode.workspace.workspaceFile?.scheme === "file" ? vscode.workspace.workspaceFile.fsPath : undefined;
  const first = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  for (const f of [ws ? dirname(ws) : undefined, first, first ? dirname(first) : undefined]) if (f && readSetFile(f)) return { folder: f };
  return undefined;
}

/** A window that opened for a set with a pending action starts that action in opencode, once. */
export async function runPending(toOpencode: (text: string) => Promise<boolean>, log: (l: string) => void): Promise<void> {
  const ws = vscode.workspace.workspaceFile?.fsPath;
  const folder = ws ? dirname(ws) : vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const candidates = [folder, folder ? dirname(folder) : undefined];
  for (const f of candidates) {
    const p = takePending(f, Date.now());
    if (p) {
      log(`pending story action ${p.command} in ${f}`);
      await toOpencode(p.command);
      return;
    }
  }
}
