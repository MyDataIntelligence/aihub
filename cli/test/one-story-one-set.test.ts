import { describe, expect, it } from "vitest";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { commands, main } from "../src/router.js";
import { readSetMeta } from "../src/lib/repoSet.js";
import { ctxFor, fakeFetch } from "./helpers.js";
import { makeNamedRepo, newParent } from "./parity-helpers.js";

const run = async (cwd: string, argv: string[]) => {
  const { ctx, lines, errs } = ctxFor(cwd, fakeFetch([]).fn);
  const code = await main(argv, ctx, commands);
  return { code, out: lines.join("\n"), err: errs.join("\n") };
};

describe("one story, one set", { timeout: 60_000 }, () => {
  it("a second repository of the story, opened from outside the set on its own branch, joins the story's set", async () => {
    const parent = newParent();
    const a = makeNamedRepo(parent, "cdp_central_repo").dir;
    makeNamedRepo(parent, "cdp_developers");
    const first = JSON.parse((await run(a, ["worktree", "open", "--repos", "cdp_central_repo", "--branch", "feature/1059024_migreren", "--story", "1059024", "--from", "main", "--window", "none", "--json"])).out);
    const second = await run(a, ["worktree", "open", "--repos", "cdp_developers", "--branch", "feature/1059024_fix_api", "--story", "1059024", "--from", "main", "--window", "none", "--json"]);
    expect(second.err).toBe("");
    const r = JSON.parse(second.out);
    expect(r.folder).toBe(first.folder);
    expect(r.stays).toContain("joined the set of story 1059024");
    const meta = readSetMeta(first.folder)!;
    expect(meta.repos.map((x) => x.name).sort()).toEqual(["cdp_central_repo", "cdp_developers"]);
    // the developers repository keeps the branch it was asked on
    expect(meta.repos.find((x) => x.name === "cdp_developers")?.branch ?? meta.branch).toBe("feature/1059024_fix_api");
    // one workspace file, so one window
    expect(readdirSync(first.folder).filter((f) => f.endsWith(".code-workspace"))).toHaveLength(1);
    expect(existsSync(join(first.folder, "cdp_developers")) || meta.repos.some((x) => x.name === "cdp_developers")).toBe(true);
  });

  it("--new-set does not join the story's set", async () => {
    const parent = newParent();
    const a = makeNamedRepo(parent, "repo-a").dir;
    makeNamedRepo(parent, "repo-b");
    await run(a, ["worktree", "open", "--repos", "repo-a", "--branch", "feature/88-a", "--story", "88", "--from", "main", "--window", "none", "--json"]);
    const second = JSON.parse((await run(a, ["worktree", "open", "--repos", "repo-b", "--branch", "feature/88-b", "--story", "88", "--from", "main", "--window", "none", "--new-set", "--json"])).out);
    expect(second.stays ?? "").not.toContain("joined the set");
    expect(second.repos.map((x: { repo: string }) => x.repo)).toEqual(["repo-b"]);
  });
});
