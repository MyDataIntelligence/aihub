import type { Ctx } from "./context.js";
import { AihubError } from "./errors.js";
import { headBranchOf } from "./machineScan.js";
import { readSetFile, repoBranch, setLabel, setStoryInPlace, writeSetFile, type SetMeta } from "./setFile.js";
import { setFolderOf } from "./e2e/state.js";
import { storyWorktreesFileFor, updateStoryWorktrees } from "./storyWorktrees.js";
import { linkLocally } from "./repoSet.js";

/** The set this runs in (or `folder`): its file, or a clear error. */
function setAt(folder: string): { folder: string; kind: ReturnType<typeof readSetFile> extends infer R ? (R extends { kind: infer K } ? K : never) : never; top: SetMeta } {
  const dir = setFolderOf(folder) ?? folder;
  const f = readSetFile(dir);
  if (!f) throw new AihubError(`${folder} is not the folder of a set (no .aihub-set.json or .worktree-set.json)`);
  return { folder: dir, kind: f.kind, top: f.top };
}

const nowBranches = (m: SetMeta) => m.repos.map((r) => headBranchOf(r.path) || repoBranch(m, r));

/**
 * aihub worktree rename --folder <set> --name "<name>": the set's own name, used everywhere (the bar, Recent, the title bar).
 * Kept in the set file and as the label of the set's branch in each repository's story-worktrees.json (the file Worktree Maker
 * shares). An empty name gives the set its automatic name again.
 */
export function renameSet(ctx: Ctx, o: { folder: string; name?: string; json?: boolean }): string {
  if (o.name === undefined) throw new AihubError('aihub worktree rename needs --name "<name>" (--name "" gives the automatic name back)');
  const s = setAt(o.folder);
  const name = o.name.trim();
  const meta: SetMeta = { ...s.top, ...(name ? { name } : {}) };
  if (!name) delete meta.name;
  writeSetFile(s.folder, s.kind, meta);
  for (const r of meta.repos) {
    try {
      const file = storyWorktreesFileFor(r.path);
      if (!file) continue;
      const branch = repoBranch(meta, r);
      updateStoryWorktrees(file, (d) => {
        const cur = d.branches[branch];
        if (!cur) return d; // only a branch the shared file already knows gets the label: its format stays Worktree Maker's
        const next = { ...cur } as typeof cur & { label?: string };
        if (name) next.label = name;
        else delete next.label;
        return { ...d, branches: { ...d.branches, [branch]: next } };
      });
    } catch {
      // the shared file is a convenience: a read-only or newer one does not stop the rename
    }
  }
  const l = setLabel(meta, nowBranches(meta));
  return o.json ? JSON.stringify({ folder: s.folder, label: l.label, labelSource: l.source }) : `set ${s.folder}: ${l.label}${l.source === "custom" ? " (own name)" : " (automatic name)"}`;
}

/**
 * aihub worktree link-story --folder <set> --id <story>: a free task's set belongs to a story from now on: the set file names the
 * story, every branch is linked to it in the repository's story-worktrees.json, and the name follows the story (unless the user
 * gave it a name). The task's instructions stay in the set folder.
 */
export function linkSetToStory(ctx: Ctx, o: { folder: string; story: number | undefined; json?: boolean }): string {
  if (!o.story) throw new AihubError("aihub worktree link-story needs --id <story>");
  const s = setAt(o.folder);
  if (s.top.story && s.top.story !== o.story) throw new AihubError(`this set belongs to story ${s.top.story} already; open the other story's set instead`);
  const meta: SetMeta = { ...s.top, story: o.story };
  // in place: the set's identity (story + branch + group) changes, so a write of the whole set would keep the old one as a ghost
  if (s.kind === "aihub") setStoryInPlace(s.folder, s.top, o.story);
  else writeSetFile(s.folder, s.kind, meta);
  for (const r of meta.repos) linkLocally(r.path, o.story, repoBranch(meta, r), r.path, (ctx.now ?? Date.now)());
  const l = setLabel(meta, nowBranches(meta));
  return o.json ? JSON.stringify({ folder: s.folder, story: o.story, label: l.label, labelSource: l.source }) : `set ${s.folder} belongs to story ${o.story} now: ${l.label}`;
}
