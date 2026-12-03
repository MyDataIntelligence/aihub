/** What `aihub worktree cleanup --json` gives per worktree, and the decisions of the clean-up UI (pure, tested). */

export interface CleanupRow {
  repo: string;
  path: string;
  branch: string;
  sizeBytes?: number;
  lastActive?: number;
  /** lastActive, or later when a window opened the worktree or its set (CLI 2.x and later) */
  lastUsed?: number;
  unusedDays?: number;
  /** not used for `staleAfterDays` or longer */
  stale?: boolean;
  /** the worktree set that holds it */
  set?: { folder: string; branch: string; label: string; total?: number };
  uncommitted: number;
  unpushed: number;
  merged?: boolean;
  /** false: PR and story state unknown (not signed in) */
  remote?: boolean;
  pr?: { id: number; status: string };
  story?: { id: number; state?: string; title?: string; done?: boolean };
  reasons: string[];
  warning?: string;
  preselected: boolean;
}

/** A set whose worktrees are all unused: named once, removed with `aihub worktree remove --folder` (keeps local work). */
export interface StaleSet {
  folder: string;
  branch: string;
  label: string;
  paths: string[];
  unusedDays: number;
  preselected: boolean;
  warning?: string;
}

/** `aihub worktree cleanup --json` (an older CLI has no `sets`, `stale` or `staleAfterDays`). */
export interface CleanupList {
  worktrees: CleanupRow[];
  sets?: StaleSet[];
  staleAfterDays?: number;
}

const pathKey = (p: string) => p.replace(/\\/g, "/").toLowerCase();
export const hasLocalWork = (r: CleanupRow) => r.uncommitted > 0 || r.unpushed > 0;

export const size = (b: number | undefined) => (b === undefined ? "" : b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(1)} GB` : `${Math.max(1, Math.round(b / 1024 ** 2))} MB`);
const ago = (t: number | undefined, now: number) => {
  if (t === undefined) return "";
  const d = Math.round((now - t) / 86_400_000);
  return d <= 0 ? "today" : d === 1 ? "1 day ago" : `${d} days ago`;
};

export interface PickItem {
  label: string;
  description: string;
  detail: string;
  picked: boolean;
  /** a worktree */
  path?: string;
  /** a whole unused set */
  set?: StaleSet;
}

/**
 * One pick-list item per unused set (its worktrees are not listed again), then one per worktree: finished or unused and
 * clean ones ticked, local work or an open pull request never ticked and marked.
 */
export function pickItems(rows: CleanupRow[], now: number, sets: StaleSet[] = []): PickItem[] {
  const inSet = new Set(sets.flatMap((s) => s.paths.map((p) => pathKey(p))));
  const setItems: PickItem[] = sets.map((s) => ({
    label: `${s.warning ? "$(warning) " : ""}$(folder) ${s.label}`,
    description: `set · ${s.paths.length} worktree(s) · not used for ${s.unusedDays} days`,
    detail: s.warning ?? "clean",
    picked: s.preselected,
    set: s,
  }));
  return [
    ...setItems,
    ...rows
      .filter((r) => !inSet.has(pathKey(r.path)))
      .map((r) => ({
        label: `${r.warning ? "$(warning) " : ""}${r.branch}`,
        description: [r.repo, size(r.sizeBytes), ago(r.lastUsed ?? r.lastActive, now)].filter(Boolean).join(" · "),
        detail: [
          r.pr ? `PR !${r.pr.id} ${r.pr.status}` : r.remote === false ? "PR unknown (not signed in)" : "no PR",
          r.story ? `story ${r.story.id}${r.story.state ? ` ${r.story.state}` : ""}${r.story.title ? `: ${r.story.title}` : ""}` : "",
          r.merged ? "merged" : "",
          r.stale ? `not used for ${r.unusedDays} days` : "",
          // the open PR is already named first
          r.warning ? r.warning.split("; ").filter((w) => !r.pr || w !== `PR !${r.pr.id} ${r.pr.status}`).join("; ") : "clean",
        ]
          .filter(Boolean)
          .join(" · "),
        picked: r.preselected,
        path: r.path,
      })),
  ];
}

export interface ReminderState {
  lastAsked?: number;
  snoozeUntil?: number;
  never?: boolean;
}

const DAY = 86_400_000;

/**
 * Ask at most once a day: once a week when something can go, sooner when three or more can go safely (ticked); never after
 * "Don't ask again" or while snoozed. `others`: candidates that need the user's own tick (unused, with local work or an open PR).
 */
export function shouldAsk(s: ReminderState, removable: number, now: number, others = 0): boolean {
  if (s.never || removable + others < 1) return false;
  if (s.snoozeUntil && now < s.snoozeUntil) return false;
  const since = s.lastAsked === undefined ? Infinity : now - s.lastAsked;
  return removable >= 3 ? since >= DAY : since >= 7 * DAY;
}

/** Whether a background read is worth it now (the read itself costs a few git calls and one request per branch); never while the window is not focused. */
export const mayCheck = (s: ReminderState, now: number, focused = true) => focused && !s.never && !(s.snoozeUntil && now < s.snoozeUntil) && (s.lastAsked === undefined || now - s.lastAsked >= DAY);

/** "a, b, c and 3 more" */
export const names = (xs: string[], max = 3) => (xs.length <= max ? xs.join(", ") : `${xs.slice(0, max).join(", ")} and ${xs.length - max} more`);

/**
 * The reminder: whether to show it now and its text. Finished worktrees ("can go") and unused ones ("not used for N days")
 * in one message; a whole unused set is named once instead of its worktrees. Pure.
 */
export function reminder(list: CleanupList, s: ReminderState, now: number, focused: boolean): { ask: boolean; text: string } {
  const sets = list.sets ?? [];
  const days = list.staleAfterDays ?? 7;
  const inSet = new Set(sets.flatMap((x) => x.paths.map((p) => pathKey(p))));
  const rows = list.worktrees.filter((r) => !inSet.has(pathKey(r.path)));
  const done = rows.filter((r) => r.preselected && !r.stale);
  const staleRows = rows.filter((r) => r.stale);
  const removable = done.length + staleRows.filter((r) => r.preselected).length + sets.filter((x) => x.preselected).length;
  const others = staleRows.filter((r) => !r.preselected).length + sets.filter((x) => !x.preselected).length;
  const unused = sets.length + staleRows.length;
  const noun = !staleRows.length ? (sets.length === 1 ? "worktree set" : "worktree sets") : !sets.length ? (unused === 1 ? "worktree" : "worktrees") : "worktree sets and worktrees";
  const stories = done.filter((r) => r.story?.done).length;
  const finished = done.length ? `${done.length} worktree(s) can go${stories ? ` (${stories} with a finished story)` : ""}` : "";
  const stale = unused ? `${unused} ${noun} you have not used for ${days} days or more: ${names([...sets.map((x) => x.label), ...staleRows.map((r) => r.branch)])}` : "";
  const text = `AI Context Hub: ${[finished, stale].filter(Boolean).join("; and ")}. Clean up?`;
  return { ask: focused && shouldAsk(s, removable, now, others), text };
}
