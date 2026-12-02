import { afterPrOffer } from "../lib/learnProfile.js";
import type { Ctx } from "../lib/context.js";
import { AihubError } from "../lib/errors.js";
import { list, parseFlags, posInt, repoList } from "../lib/cliargs.js";
import { finishStory, linkStory, startStory } from "../lib/story-flow.js";

export const STORY_FLOW_SUBS = ["start", "link", "finish"];

/** aihub story start|link|finish (create|refine|show live in the story command of the stories flow). */
export async function run(argv: string[], ctx: Ctx): Promise<void> {
  const [sub, ...args] = argv;
  // `story start 123` works like `story start --id 123`, the same as show and refine
  const rest = args.length && /^(AB#|!)?\d+$/i.test(args[0]) ? ["--id", ...args] : args;
  const v = parseFlags(rest, {
    id: { type: "string" },
    repos: { type: "string" },
    base: { type: "string" },
    root: { type: "string" },
    branch: { type: "string" },
    checkout: { type: "boolean" },
    "no-checkout": { type: "boolean" },
    "dry-run": { type: "boolean" },
    "no-state": { type: "boolean" },
    json: { type: "boolean" },
    "active-state": { type: "string" },
    paths: { type: "string" },
  });
  if (!STORY_FLOW_SUBS.includes(sub ?? "")) throw new AihubError("usage: aihub story start|link|finish --id <story> [flags]");
  const id = posInt(v.id, "--id");
  const json = !!v.json;
  if (sub === "start") {
    let started: string | undefined;
    ctx.out(
      await startStory(ctx, {
        id,
        repos: repoList(v.repos),
        base: v.base as string | undefined,
        root: v.root as string | undefined,
        checkout: v.checkout as boolean | undefined,
        noCheckout: v["no-checkout"] as boolean | undefined,
        json,
        activeState: v["active-state"] as string | undefined,
      }),
    );
    // started outside a repository or in a bare clone: the story gets its own worktree (its set), never the user's checkout
    if (ctx.storyWorktree) {
      const { openStory } = await import("../lib/storyBranches.js");
      const r = await openStory(ctx, { id, mode: "worktree", window: "none", existing: "reuse" });
      const paths = r.repos.filter((x) => x.ok && x.path).map((x) => x.path as string);
      if (!json) ctx.out(`work on in: ${paths.join(", ") || r.folder}`);
      started = paths[0];
    }
    // --paths: the files the story will change; their guidelines come with the start, so the build needs no separate call
    const planned = list(v.paths);
    if (planned.length && !json) {
      try {
        ctx.out((await import("../lib/guidelines.js")).guidelinesShow(ctx, { paths: planned, cwd: started }));
      } catch (e) {
        ctx.out(`guidelines: ${(e as Error).message}`);
      }
    }
  } else if (sub === "link") {
    ctx.out(await linkStory(ctx, { id, branch: v.branch as string | undefined, json }));
  } else {
    ctx.out(
      await finishStory(ctx, {
        id,
        repos: repoList(v.repos),
        root: v.root as string | undefined,
        dryRun: !!v["dry-run"],
        noState: !!v["no-state"],
        json,
      }),
    );
    if (!json && !v["dry-run"]) {
      const offer = afterPrOffer(ctx);
      if (offer) ctx.out(offer);
    }
  }
}
