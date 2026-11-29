import { existsSync, renameSync } from "node:fs";
import { join } from "node:path";
import * as vscode from "vscode";
import { forgetScan, remoteOf, setOfStory } from "../../../cli/src/lib/machineScan";
import { repoNameOfUrl } from "../../../cli/src/lib/repoName";
import type { OpenFix, OpenResultJson } from "../repoSetModel";
import { answerExisting, showOpened } from "../repoSetUi";
import { browseErrorOf } from "./browse";
import { cloneParent, cloneWithProgress, folderName } from "./cloneRepo";
import { cli } from "./runner";
import { gitRun } from "./ownWindow";
import { headBranchOf } from "../../../cli/src/lib/machineScan";
import type { StoryHooks } from "./storyUi";
import { BAR_COMMANDS } from "./types";
import { withUndo } from "./undoUi";
import { openPath, windowChoice } from "./window";
import { branchesOf, cliNameOf, cloneOf, offerOwnWindow, openArgs, parseOpenRepos, remoteKey, resultOf, placeOwn, type OpenReposArg, type OpenReposError, type OpenReposResult, type OpenReposRow, type SetRepoArg } from "./openReposAsSet";

const fail = (kind: OpenReposError["error"]["kind"], message: string): OpenReposError => ({ error: { kind, message } });

/**
 * aihub.bar.openReposAsSet: clone what is not on this PC (the folder of the clone search: the first of Folders to Look In,
 * else next to the most recently used clone; Choose Folder… only when there is neither), then one `aihub worktree open` for
 * all of them, the window, and Undo. A story that has a set opens that set. A worktree that exists elsewhere asks the known
 * question. A repository that fails is one sentence in the answer; the others go on. Nothing runs until the command is called.
 */
export function registerOpenReposAsSet(h: Pick<StoryHooks, "engine" | "log" | "changed" | "reg" | "afterGit">): void {
  h.reg(BAR_COMMANDS.openReposAsSet, async (raw?: unknown): Promise<OpenReposResult | OpenReposError> => {
    const arg = parseOpenRepos(raw);
    if ("problem" in arg) return fail("badInput", arg.problem);
    const window = arg.window ?? windowChoice();

    // one story is one set: when it has one, that set opens and nothing is made
    if (arg.story && !arg.noSet) {
      const have = setOfStory(h.engine.scan({ refresh: true }), arg.story);
      if (have && have.repos.some((r) => r.exists)) {
        h.log(`open repos as set: story ${arg.story} has the set ${have.id}; that one opens`);
        await vscode.commands.executeCommand(BAR_COMMANDS.openSet, { id: have.id });
        return { story: arg.story, folder: have.folder, opened: true, existingSet: { id: have.id, folder: have.folder }, repos: have.repos.map((r) => ({ repo: r.name, ok: r.exists, branch: r.branch, path: r.path, state: "existing" })) };
      }
    }

    const locals = (await h.engine.repositories()).map((r) => ({ name: r.name, path: r.path, remote: r.remote }));
    const present: { name: string; cliName: string; path: string }[] = [];
    const failed: OpenReposRow[] = [];
    const toClone: SetRepoArg[] = [];
    for (const r of arg.repos) {
      const local = cloneOf(r, locals);
      if (local) present.push({ name: r.name, cliName: cliNameOf(local.path, local.remote, repoNameOfUrl), path: local.path });
      else if (r.remoteUrl) toClone.push(r);
      else failed.push({ repo: r.name, ok: false, branch: r.newBranch ?? r.branch ?? arg.newBranch ?? "", error: `${r.name} is not on this PC and no remote url was given to clone it` });
    }

    // the clones that are missing, in one notification with Cancel; a clone that fails is one row
    const cloned: string[] = [];
    if (toClone.length) {
      let parent = cloneParent(h.engine.folders(), h.engine.scan().repos.map((r) => r.path));
      if (!parent) {
        const dirs = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, canSelectMany: false, openLabel: "Clone into this folder", title: `Where do the clones of ${toClone.map((r) => r.name).join(", ")} go?` });
        if (!dirs?.[0]) return fail("cancelled", "no folder was chosen for the clones; nothing was changed");
        parent = dirs[0].fsPath;
      }
      const into = parent;
      const stopped = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "Cloning", cancellable: true }, async (progress, token) => {
        for (const [i, r] of toClone.entries()) {
          if (token.isCancellationRequested) return true;
          const dir = join(into, folderName(r.name));
          const branch = r.newBranch ?? r.branch ?? arg.newBranch ?? "";
          if (existsSync(dir)) {
            // a folder of that name: used when it is a clone of this repository, never overwritten
            const same = existsSync(join(dir, ".git")) && remoteKey(remoteOf(join(dir, ".git"))) === remoteKey(r.remoteUrl);
            if (same) present.push({ name: r.name, cliName: cliNameOf(dir, r.remoteUrl, repoNameOfUrl), path: dir });
            else failed.push({ repo: r.name, ok: false, branch, error: `${dir} exists already and is not a clone of ${r.name}; nothing was overwritten` });
            continue;
          }
          let last = 0;
          progress.report({ message: `${r.name} (${i + 1} of ${toClone.length}) · connecting…` });
          const res = await cloneWithProgress({
            url: r.remoteUrl!,
            dir,
            onProgress: (pct) => {
              progress.report({ increment: (pct - last) / toClone.length, message: `${r.name} (${i + 1} of ${toClone.length}) · ${pct} %` });
              last = pct;
            },
            onCancel: (stop) => token.onCancellationRequested(stop),
          });
          if (res.ok) {
            cloned.push(r.name);
            present.push({ name: r.name, cliName: cliNameOf(dir, r.remoteUrl, repoNameOfUrl), path: dir });
            h.log(`open repos as set: cloned ${r.name} to ${dir}`);
          } else if (res.cancelled) return true;
          else failed.push({ repo: r.name, ok: false, branch, error: `${r.name} could not be cloned: ${res.error}` });
        }
        return false;
      });
      if (cloned.length) {
        forgetScan(process.env);
        h.changed();
      }
      if (stopped) return fail("cancelled", `the clone was cancelled; the half clone was removed${cloned.length ? ` (cloned before: ${cloned.join(", ")})` : ""}`);
    }
    if (!present.length) return resultOf(undefined, { opened: false, cloned, failed });
    if (arg.noSet) return openWithoutSet(h, arg, present[0], cloned, window);

    // one set, with Undo while nothing was changed in it (clones made above stay)
    const args = openArgs(arg, present);
    const cwd = present[0].path;
    try {
      const res = await withUndo(
        h,
        `Open ${present.length === 1 ? present[0].name : `${present.length} repositories`} as a set`,
        "",
        async () => {
          const first = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Opening ${present.map((p) => p.name).join(", ")}...` }, () => cli(args, cwd));
          const out = await answerExisting(first, (extra) => cli([...args, ...extra], cwd), { ownWindow: offerOwnWindow(present.length) });
          if (out === undefined) return undefined;
          const json = JSON.parse(out.slice(out.indexOf("{"))) as OpenResultJson;
          forgetScan(process.env);
          h.afterGit?.();
          const opened = json.repos.some((r) => r.ok) ? await showOpened(json, window, h.log, undefined, { fix: (f) => recreateInSet(f, json, json.folder, arg, present) }) : false;
          h.changed();
          return { json, opened };
        },
        { sources: present.map((p) => p.path), created: (r) => r?.json.folder, message: (r) => (r?.opened ? `The set is open${failed.length ? `; ${failed.length} repositor${failed.length === 1 ? "y" : "ies"} could not be added` : ""}` : "") },
      );
      if (!res) return fail("cancelled", `no set was made: the question about the folder that already has the branch was closed, or that folder was opened on its own; nothing was changed (${present.map((p) => p.name).join(", ")} are not in a new set)`);
      return resultOf(res.json, { opened: res.opened, cloned, failed });
    } catch (e) {
      const err = browseErrorOf(e).error;
      if (/Unknown option .--(from-for|new-set|title|instructions-file)/i.test(err.message)) return fail("cliTooOld", "This needs a newer aihub CLI (worktree open --from-for). Update it with: npm i -g @ferronhooi/aihub@next");
      return fail(err.kind === "cliMissing" || err.kind === "cliTooOld" ? err.kind : "failed", err.message);
    }
  });
}

/**
 * noSet (Open in New Window…): one repository in a window of its own, no set file. On `branch`: its clone when the clone is on
 * it, else the worktree that has it, else a new worktree next to the clone. On `newBranch`: a new worktree with that branch from
 * origin/<from> (else origin's default branch); never pushed.
 */
async function openWithoutSet(h: Pick<StoryHooks, "log" | "changed" | "afterGit">, arg: OpenReposArg, p: { name: string; path: string }, cloned: string[], window: "new" | "this"): Promise<OpenReposResult | OpenReposError> {
  const r = arg.repos[0];
  const worktreeRoot = String(vscode.workspace.getConfiguration("worktreeMaker").get("worktreeRoot", "") ?? "");
  const wasCloned = cloned.some((c) => c.toLowerCase() === r.name.toLowerCase());
  const newBranch = r.newBranch ?? (!r.branch ? arg.newBranch : undefined);
  const branch = newBranch ?? r.branch!;
  try {
    const res = await placeOwn({ git: gitRun, clone: p.path, current: headBranchOf(p.path), branch, newBranch, from: r.from ?? arg.from, worktreeRoot });
    const path = res.path;
    const state = res.state;
    h.log(`open repo in its own window: ${res.note}`);
    forgetScan(process.env);
    h.afterGit?.();
    h.changed();
    if (arg.openWindow !== false) await openPath(path, window);
    return { opened: arg.openWindow !== false, repos: [{ repo: r.name, ok: true, branch, path, ...(wasCloned ? { cloned: true } : {}), state }] };
  } catch (e) {
    return { opened: false, repos: [{ repo: r.name, ok: false, branch, ...(wasCloned ? { cloned: true } : {}), error: (e as Error).message }] };
  }
}

/**
 * "Recreate <repo>" after a new set: a plain folder sat where the repository's worktree goes. It is renamed to
 * <name>.old-<time> (nothing is deleted), then the repository joins the set on its branch (aihub worktree add). One sentence back.
 */
async function recreateInSet(f: OpenFix, res: OpenResultJson, setFolder: string, arg: OpenReposArg, present: { name: string; cliName: string; path: string }[]): Promise<string> {
  const p = present.find((x) => x.cliName.toLowerCase() === f.repo.toLowerCase() || x.name.toLowerCase() === f.repo.toLowerCase());
  if (!p) return `${f.repo} is not on this PC, so it was not recreated`;
  const d = new Date();
  const z = (n: number) => String(n).padStart(2, "0");
  const old = `${f.path}.old-${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`;
  renameSync(f.path, old);
  const per = branchesOf(arg).per.find((x) => x.name.toLowerCase() === p.name.toLowerCase());
  const out = await cli(["worktree", "add", "--repos", p.path, "--branch", f.branch, ...(per?.from ? ["--from", per.from] : []), "--json"], setFolder);
  // the answer of the open now says it is in: the closing sentence and Set: n repos count it
  const added = (JSON.parse(out.slice(out.indexOf("{"))) as { repos?: { repo: string; ok: boolean; path?: string }[] }).repos?.find((r) => r.ok);
  const row = res.repos.find((r) => r.repo.toLowerCase() === f.repo.toLowerCase());
  if (row && added) Object.assign(row, { ok: true, state: "recreated", note: `recreated; the old folder is kept as ${old}`, ...(added.path ? { path: added.path } : {}) });
  return `${f.repo} is in the set on ${f.branch}; the old folder is kept as ${old.split(/[\\/]/).pop()}`;
}
