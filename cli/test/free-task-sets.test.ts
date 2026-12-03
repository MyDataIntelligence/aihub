import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { commands, main } from "../src/router.js";
import { setLabel, taskIdOf } from "../src/lib/setFile.js";
import { ctxFor, fakeFetch, sh, tmp } from "./helpers.js";
import { makeNamedRepo, newParent } from "./parity-helpers.js";

const run = async (cwd: string, argv: string[], env: Record<string, string> = {}) => {
  const { ctx, lines, errs } = ctxFor(cwd, fakeFetch([]).fn);
  Object.assign(ctx.env, env);
  const code = await main(argv, ctx, commands);
  return { code, out: lines.join("\n"), err: errs.join("\n") };
};

describe("the name of a set", () => {
  it("own name > #story title > task title > the first non-base branch without prefix > staging/main only when all are on it", () => {
    expect(setLabel({ story: 0, branch: "x", name: "Mijn set" }, ["feature/a"])).toEqual({ label: "Mijn set", source: "custom" });
    expect(setLabel({ story: 123, storyTitle: "Export orders", branch: "feature/123-export" }, [])).toEqual({ label: "#123 Export orders", source: "story" });
    expect(setLabel({ story: 0, task: { id: "task-fix-login", title: "Fix login" }, branch: "fix/login" }, ["fix/login"])).toEqual({ label: "Fix login", source: "task" });
    // the bug: demo_orders on feature/integration_test and demo_billing on staging was called "Staging"
    expect(setLabel({ story: 0, branch: "staging" }, ["feature/integration_test", "staging"])).toEqual({ label: "integration_test", source: "branch" });
    expect(setLabel({ story: 0, branch: "staging" }, ["staging", "staging"])).toEqual({ label: "staging", source: "base" });
    expect(setLabel({ story: 0, branch: "main" }, ["main", "staging"]).label).toBe("main + staging");
  });

  it("a task id is task- and the slug of its title", () => {
    expect(taskIdOf("Fix de login-pagina (snel!)")).toBe("task-fix-de-login-pagina-snel");
    expect(taskIdOf("Café façade")).toBe("task-cafe-facade");
    expect(taskIdOf("!!!")).toBe("task-untitled");
  });
});

describe("a set without a story (a free task), rename and link to a story", { timeout: 120_000 }, () => {
  async function world() {
    const parent = newParent();
    const a = makeNamedRepo(parent, "repo-a").dir;
    sh(a, ["config", "user.name", "Test"]);
    sh(a, ["config", "user.email", "test@example.invalid"]);
    const instructions = join(tmp(), "task.md");
    writeFileSync(instructions, "Repair the login redirect.\nKeep the tests green.\n");
    const r = await run(a, ["worktree", "open", "--repos", "repo-a", "--branch", "fix/login", "--new-set", "--title", "Fix login", "--instructions-file", instructions, "--window", "none", "--json"]);
    expect(r.code).toBe(0);
    return { a, o: JSON.parse(r.out) as { folder: string; task: { id: string; title: string; instructionsFile: string }; repos: { path: string }[] } };
  }

  it("worktree open --title: folder task-<slug>, the task in the set file, the instructions in the set folder (not in the repository)", async () => {
    const { o } = await world();
    expect(o.task).toMatchObject({ id: "task-fix-login", title: "Fix login" });
    expect(o.folder.replace(/\\/g, "/")).toMatch(/\/task-fix-login$/);
    expect(readFileSync(o.task.instructionsFile, "utf8")).toBe("# Fix login\n\nRepair the login redirect.\nKeep the tests green.\n");
    expect(existsSync(join(o.repos[0].path, ".aihub-task.md"))).toBe(false);
    const set = JSON.parse(readFileSync(join(o.folder, ".aihub-set.json"), "utf8"));
    expect(JSON.stringify(set)).toContain('"task":{"id":"task-fix-login","title":"Fix login"}');
  });

  it("rename gives the set its own name (set file and shared story-worktrees label); an empty name gives the automatic one back; link-story", async () => {
    const { a, o } = await world();
    let r = await run(a, ["worktree", "rename", "--folder", o.folder, "--name", "Login fix (Anna)", "--json"]);
    expect(JSON.parse(r.out)).toMatchObject({ label: "Login fix (Anna)", labelSource: "custom" });
    r = await run(a, ["worktree", "rename", "--folder", o.folder, "--name", "", "--json"]);
    expect(JSON.parse(r.out)).toMatchObject({ label: "Fix login", labelSource: "task" });
    r = await run(a, ["worktree", "link-story", "--folder", o.folder, "--id", "4321", "--json"]);
    expect(JSON.parse(r.out)).toMatchObject({ story: 4321, label: "#4321", labelSource: "story" });
    const shared = JSON.parse(readFileSync(join(a, ".git", "aihub", "story-worktrees.json"), "utf8"));
    expect(shared.branches["fix/login"]).toMatchObject({ storyId: 4321 });
    // the story changes in place: no ghost of the free task's set (story 0) is left in the set file
    const file = JSON.parse(readFileSync(join(o.folder, ".aihub-set.json"), "utf8"));
    expect(file.story).toBe(4321);
    expect(file.others ?? []).toEqual([]);
    r = await run(a, ["worktree", "rename", "--folder", o.folder, "--name", "Login (story)", "--json"]);
    expect(JSON.parse(readFileSync(join(a, ".git", "aihub", "story-worktrees.json"), "utf8")).branches["fix/login"].label).toBe("Login (story)");
  });
});

describe("--repos a,b as the shell may pass it (analysis 2-12: \"can't find the clone of 'a b'\")", { timeout: 120_000 }, () => {
  it("worktree open --repos 'repo-a repo-b' (one argument, as PowerShell 7 joins a,b) opens both repositories", async () => {
    const parent = newParent();
    const a = makeNamedRepo(parent, "repo-a").dir;
    makeNamedRepo(parent, "repo-b");
    const r = await run(a, ["worktree", "open", "--repos", "repo-a repo-b", "--branch", "feature/x", "--window", "none", "--json"]);
    expect(r.err).not.toMatch(/can't find the clone/);
    expect(r.code).toBe(0);
    expect((JSON.parse(r.out) as { repos: { path: string }[] }).repos.map((x) => x.path.replace(/\\/g, "/").split("/").pop()).sort()).toEqual(["repo-a", "repo-b"]);
  });
});
