import { describe, expect, it } from "vitest";
import { mayCheck, names, pickItems, reminder, shouldAsk, type CleanupRow, type StaleSet } from "../src/cleanupModel";

const DAY = 86_400_000;
const row = (over: Partial<CleanupRow>): CleanupRow => ({ repo: "test-project", path: "/wt/x", branch: "feature/7-x", uncommitted: 0, unpushed: 0, reasons: [], preselected: false, ...over });

describe("clean up worktrees", () => {
  it("ticks finished clean worktrees and marks local work", () => {
    const now = 100 * DAY;
    const [done, wip] = pickItems(
      [
        row({ path: "/wt/a", branch: "feature/7-done", sizeBytes: 1.5 * 1024 ** 3, lastActive: now - 12 * DAY, pr: { id: 41, status: "completed" }, story: { id: 7, state: "Closed", title: "Export", done: true }, reasons: ["PR !41 completed"], preselected: true }),
        row({ path: "/wt/b", branch: "feature/8-wip", sizeBytes: 300 * 1024 ** 2, uncommitted: 3, warning: "local work: 3 uncommitted", pr: { id: 42, status: "completed" }, reasons: ["PR !42 completed"] }),
      ],
      now,
    );
    expect(done).toMatchObject({ label: "feature/7-done", picked: true, path: "/wt/a", description: "test-project · 1.5 GB · 12 days ago", detail: "PR !41 completed · story 7 Closed: Export · clean" });
    expect(wip).toMatchObject({ label: "$(warning) feature/8-wip", picked: false, detail: "PR !42 completed · local work: 3 uncommitted" });
  });

  it("asks at most once a day: weekly, sooner with three or more, never after Don't ask again or while snoozed", () => {
    const now = 100 * DAY;
    expect(shouldAsk({}, 0, now)).toBe(false);
    expect(shouldAsk({}, 1, now)).toBe(true);
    expect(shouldAsk({ lastAsked: now - 3 * DAY }, 1, now)).toBe(false);
    expect(shouldAsk({ lastAsked: now - 8 * DAY }, 1, now)).toBe(true);
    expect(shouldAsk({ lastAsked: now - 2 * DAY }, 3, now)).toBe(true);
    expect(shouldAsk({ lastAsked: now - 3_600_000 }, 5, now)).toBe(false);
    expect(shouldAsk({ never: true }, 9, now)).toBe(false);
    expect(shouldAsk({ snoozeUntil: now + DAY }, 9, now)).toBe(false);
    expect(mayCheck({ lastAsked: now - 3_600_000 }, now)).toBe(false); // no background read the same day
    expect(mayCheck({}, now)).toBe(true);
  });

  it("never reads in the background while the window is not focused", () => {
    expect(mayCheck({}, 100 * DAY, false)).toBe(false);
  });
});

describe("unused worktrees and sets in the reminder", () => {
  const now = 100 * DAY;
  const stale = (path: string, over: Partial<CleanupRow> = {}) => row({ path, branch: path.slice(path.lastIndexOf("/") + 1), stale: true, unusedDays: 9, reasons: ["not used for 9 days"], preselected: true, ...over });
  const set = (label: string, paths: string[], over: Partial<StaleSet> = {}): StaleSet => ({ folder: `/sets/${label}`, branch: `feature/${label}`, label, paths, unusedDays: 8, preselected: true, ...over });

  it("names the sets once, at most three, then 'and N more'", () => {
    const sets = ["a", "b", "c", "d", "e", "f"].map((l) => set(l, [`/sets/${l}/api`, `/sets/${l}/web`]));
    const rows = sets.flatMap((x) => x.paths.map((p) => stale(p)));
    const r = reminder({ worktrees: rows, sets, staleAfterDays: 7 }, {}, now, true);
    expect(r).toEqual({ ask: true, text: "AI Context Hub: 6 worktree sets you have not used for 7 days or more: a, b, c and 3 more. Clean up?" });
    expect(names(["x"])).toBe("x");
  });

  it("mixes finished and unused, and single worktrees", () => {
    const done = row({ path: "/wt/done", reasons: ["merged"], merged: true, preselected: true, story: { id: 7, done: true } });
    const r = reminder({ worktrees: [done, stale("/wt/old-one")], sets: [set("x", ["/sets/x/api"])] }, {}, now, true);
    expect(r.text).toBe("AI Context Hub: 1 worktree(s) can go (1 with a finished story); and 2 worktree sets and worktrees you have not used for 7 days or more: x, old-one. Clean up?");
    expect(reminder({ worktrees: [stale("/wt/old-one")] }, {}, now, true).text).toBe("AI Context Hub: 1 worktree you have not used for 7 days or more: old-one. Clean up?");
  });

  it("asks with the same pacing: weekly, daily with three safe ones, also for unused work that needs the user's tick, never unfocused", () => {
    const local = stale("/wt/wip", { preselected: false, uncommitted: 2, warning: "local work: 2 uncommitted" });
    expect(reminder({ worktrees: [local] }, {}, now, true).ask).toBe(true);
    expect(reminder({ worktrees: [local] }, { lastAsked: now - 2 * DAY }, now, true).ask).toBe(false);
    const three = [stale("/wt/a"), stale("/wt/b"), stale("/wt/c")];
    expect(reminder({ worktrees: three }, { lastAsked: now - 2 * DAY }, now, true).ask).toBe(true);
    expect(reminder({ worktrees: three }, { lastAsked: now - 3_600_000 }, now, true).ask).toBe(false);
    expect(reminder({ worktrees: three }, {}, now, false).ask).toBe(false);
    expect(reminder({ worktrees: three }, { snoozeUntil: now + DAY }, now, true).ask).toBe(false);
    expect(reminder({ worktrees: [row({})] }, {}, now, true).ask).toBe(false); // nothing to clean up
    expect(shouldAsk({}, 0, now, 1)).toBe(true);
  });

  it("lists a whole unused set as one item (ticked only when safe) instead of its worktrees", () => {
    const sets = [set("x", ["/sets/x/api", "/sets/x/web"]), set("y", ["/sets/y/api"], { preselected: false, warning: "api: local work: 1 uncommitted" })];
    const rows = [stale("/sets/x/api"), stale("/sets/x/web"), stale("/sets/y/api", { preselected: false, warning: "local work: 1 uncommitted" }), stale("/wt/pr", { preselected: false, warning: "PR !4 active", pr: { id: 4, status: "active" } })];
    const items = pickItems(rows, now, sets);
    expect(items.map((i) => [i.label, i.picked])).toEqual([
      ["$(folder) x", true],
      ["$(warning) $(folder) y", false],
      ["$(warning) pr", false],
    ]);
    expect(items[0]).toMatchObject({ description: "set · 2 worktree(s) · not used for 8 days", detail: "clean" });
    expect(items[2].detail).toBe("PR !4 active · not used for 9 days");
  });
});

