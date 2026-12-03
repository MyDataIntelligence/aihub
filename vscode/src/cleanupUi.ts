import * as vscode from "vscode";
import { CliError, makeRunner, readJson, type Runner } from "./cli";
import { hasLocalWork, mayCheck, pickItems, reminder, size, type CleanupList, type CleanupRow, type ReminderState, type StaleSet } from "./cleanupModel";
import { clearTrackedInterval, trackedInterval, trackedTimeout } from "./perf/probe";
import { showFailure } from "./bar/failureUi";

/**
 * Clean Up Worktrees: the list of `aihub worktree cleanup --json` (PR, story, local work, merged, size) as a pick list
 * with the finished, clean worktrees ticked; removal through the CLI (links first, never --force, never local work).
 * Worktrees and whole sets not used for a week (`staleAfterDays`) are in the same list and the same reminder; a set is removed
 * with `aihub worktree remove --folder` (keeps worktrees with local work).
 * A reminder at most once a day, normally once a week, sooner when three or more can go; never a series of toasts, never
 * while the window is not focused.
 */

const cfg = () => vscode.workspace.getConfiguration("aihub");
const STATE_KEY = "aihub.worktrees.cleanupReminder";

export class CleanupController implements vscode.Disposable {
  private timer: NodeJS.Timeout | undefined;
  constructor(
    private ctx: vscode.ExtensionContext,
    private cwd: () => string | undefined,
    private refreshViews: () => void,
  ) {}

  private runner(): Runner {
    // sizes and one request per branch: give it room
    return makeRunner({ command: String(cfg().get("cliPath", "aihub")) || "aihub", timeoutMs: 180_000, env: { GCM_INTERACTIVE: "never", GIT_TERMINAL_PROMPT: "0" } });
  }

  private folder() {
    return this.cwd() ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  }

  /** false when the CLI has no `worktree cleanup` yet (the caller falls back to the git-only clean-up). */
  async show(): Promise<boolean> {
    const cwd = this.folder();
    if (!cwd) return false;
    let rows: CleanupRow[];
    let sets: StaleSet[];
    try {
      const list = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "Reading worktrees, pull requests and stories..." }, () => readJson<CleanupList>(this.runner(), ["worktree", "cleanup"], cwd));
      rows = list.worktrees;
      sets = list.sets ?? [];
    } catch (e) {
      if (e instanceof CliError && /unknown command|usage: aihub worktree/i.test(e.message)) return false;
      void showFailure(e);
      return true;
    }
    if (!rows.length) {
      void vscode.window.showInformationMessage("No worktrees found in this repository or your repo groups.");
      return true;
    }
    const items = pickItems(rows, Date.now(), sets);
    const pre = rows.filter((r) => r.preselected);
    const picks = await vscode.window.showQuickPick(items, {
      canPickMany: true,
      title: `Clean up worktrees: ${pre.length} of ${rows.length} can go${pre.length ? ` (${size(pre.reduce((n, r) => n + (r.sizeBytes ?? 0), 0))})` : ""}`,
      placeHolder: "Ticked: PR completed or abandoned, story done, merged, or not used for a week, and no local work. A warning sign = local work or an open PR, never ticked.",
      matchOnDescription: true,
      matchOnDetail: true,
    });
    if (!picks?.length) return true;
    const chosen = rows.filter((r) => picks.some((p) => p.path === r.path));
    const chosenSets = picks.flatMap((p) => (p.set ? [p.set] : []));
    const setRows = rows.filter((r) => chosenSets.some((s) => s.paths.includes(r.path)));
    const local = [...chosen, ...setRows].filter(hasLocalWork);
    const bytes = [...chosen, ...setRows].reduce((n, r) => n + (r.sizeBytes ?? 0), 0);
    const what = [chosenSets.length ? `${chosenSets.length} set(s)` : "", chosen.length ? `${chosen.length} worktree(s)` : ""].filter(Boolean).join(" and ");
    const go = await vscode.window.showWarningMessage(
      `Remove ${what}${bytes ? ` (${size(bytes)})` : ""}?`,
      {
        modal: true,
        detail: `${[...chosenSets.map((s) => `set ${s.label} (${s.paths.length} worktree(s))`), ...chosen.map((r) => `${r.repo}: ${r.branch}`)].join("\n")}${local.length ? `\n\n${local.length} with local work are kept (aihub never removes uncommitted or unpushed work).` : ""}\n\nFolder links (a linked node_modules) are taken out first, so what they point to stays.`,
      },
      "Remove and delete merged branches",
      "Remove, keep branches",
    );
    if (!go) return true;
    const said: string[] = [];
    try {
      // a whole set: the CLI's safe set removal (one call per chosen set; it keeps worktrees with local work)
      for (const s of chosenSets) {
        const out = await this.runner()(["worktree", "remove", "--folder", s.folder, "--branch", s.branch, "--json"], cwd);
        const r = JSON.parse(out.slice(out.search(/[[{]/))) as { kept?: string[] };
        said.push(r.kept?.length ? `Set ${s.label}: kept ${r.kept.join(", ")} (local work or in use).` : `Set ${s.label} removed.`);
      }
      if (chosen.length) {
        const out = await this.runner()(["worktree", "cleanup", "--json", "--remove", chosen.map((r) => r.path).join(","), ...(go.startsWith("Remove and") ? ["--delete-branch"] : [])], cwd);
        const r = JSON.parse(out.slice(out.search(/[[{]/))) as { removed: { branch: string; removed: boolean; note: string }[]; freedBytes: number };
        const kept = r.removed.filter((x) => !x.removed);
        said.push(`Removed ${r.removed.length - kept.length} worktree(s), ${size(r.freedBytes) || "0 MB"} freed.${kept.length ? ` Kept: ${kept.map((k) => `${k.branch} (${k.note})`).join("; ")}` : ""}`);
      }
      void vscode.window.showInformationMessage(said.join(" "));
    } catch (e) {
      if (said.length) void vscode.window.showInformationMessage(said.join(" "));
      void showFailure(e);
    }
    this.refreshViews();
    return true;
  }

  register() {
    this.ctx.subscriptions.push(this);
    if (cfg().get<string>("worktrees.cleanupReminder", "weekly") === "off") return;
    // 15 minutes after the start, then daily; the read only runs when a question could be asked at all
    trackedTimeout("cleanup.firstCheck", () => void this.check(), 15 * 60_000).unref?.();
    this.timer = trackedInterval("cleanup.dailyCheck", () => void this.check(), 24 * 3_600_000);
    this.timer.unref?.();
  }

  private state(): ReminderState {
    return this.ctx.globalState.get<ReminderState>(STATE_KEY) ?? {};
  }

  private enabled(): boolean {
    return cfg().get<string>("worktrees.cleanupReminder", "weekly") !== "off";
  }

  /** The daily timer's check: one read (no sizes) only when a question could be asked at all, and only in a focused window. */
  async check(): Promise<void> {
    const now = Date.now();
    const cwd = this.folder();
    if (!cwd || !this.enabled() || !mayCheck(this.state(), now, vscode.window.state.focused)) return;
    let list: CleanupList;
    try {
      list = await readJson<CleanupList>(this.runner(), ["worktree", "cleanup", "--no-size"], cwd);
    } catch {
      return;
    }
    const r = reminder(list, this.state(), Date.now(), vscode.window.state.focused);
    if (!r.ask) return;
    await this.ctx.globalState.update(STATE_KEY, { ...this.state(), lastAsked: now });
    const pick = await vscode.window.showInformationMessage(r.text, "Clean Up…", "Not now", "Don't ask again");
    if (pick === "Clean Up…") await this.show();
    else if (pick === "Not now") await this.ctx.globalState.update(STATE_KEY, { ...this.state(), snoozeUntil: now + 7 * 86_400_000 });
    else if (pick === "Don't ask again") await cfg().update("worktrees.cleanupReminder", "off", vscode.ConfigurationTarget.Global);
  }

  dispose() {
    clearTrackedInterval(this.timer);
  }
}
