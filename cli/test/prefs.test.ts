import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { prefKey } from "../src/lib/prefs.js";
import { commands, main } from "../src/router.js";
import { ctxFor, fakeFetch, makeRepo, sh, tmp, write, type Route } from "./helpers.js";

// `prefs share` commits in a throw-away worktree with the developer's own git identity; CI has none
for (const k of ["AUTHOR", "COMMITTER"]) {
  process.env[`GIT_${k}_NAME`] = "Test User";
  process.env[`GIT_${k}_EMAIL`] = "test@example.com";
}

const plugin = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "plugins", "opencode2", "aihub-session-size.js");
type Plugin = { tracker: (d: string, env: NodeJS.ProcessEnv, now?: () => number) => { onEvent: (e: unknown) => void }; prefKey: (t: string) => string };
const PR_BASE = "/ferron-org/test-project/_apis/git/repositories/test-repo/pullrequests";

function world() {
  const { dir, bare } = makeRepo();
  write(dir, ".agents/skills/_shared/references/team.yaml", "language: en\nrepositories:\n  - name: test-repo\n    defaultTarget: main\n");
  write(dir, "src/export.py", "def export():\n    return 1\n");
  sh(dir, ["add", "."]);
  sh(dir, ["commit", "-m", "chore: team pack"]);
  sh(dir, ["push", "origin", "main"]);
  sh(dir, ["checkout", "-b", "feature/5-work"]);
  // the agents' global folders on this (synthetic) PC: opencode and Codex
  const home = tmp("aihub-home-");
  mkdirSync(join(home, ".config", "opencode"), { recursive: true });
  mkdirSync(join(home, ".codex"), { recursive: true });
  return { dir, bare, home };
}

describe("aihub prefs: a correction said in two chats becomes the user's own rule", () => {
  it("proposal after the second chat, said once; accept; guidelines show and every agent get it; share; a newer opposite rule wins", async () => {
    const { dir, bare, home } = world();
    const posted: any[] = [];
    const routes: Route[] = [
      { method: "POST", match: new RegExp(PR_BASE + "\\?"), respond: (c) => (posted.push(c.body), { body: { pullRequestId: 77 } }) },
      { match: new RegExp(PR_BASE + "\\?.*searchCriteria"), respond: () => ({ body: { value: [] } }) },
    ];
    const { ctx, lines } = ctxFor(dir, fakeFetch(routes).fn);
    ctx.env.HOME = home;
    ctx.now = () => Date.parse("2026-12-02T10:00:00Z");
    const aihub = async (...argv: string[]) => {
      lines.length = 0;
      expect(await main(argv, ctx, commands)).toBe(0);
      return lines.join("\n");
    };

    // two chats in opencode (the plugin), each with the same correction in other words
    const m = (await import(pathToFileURL(plugin).href)) as Plugin;
    const t = m.tracker(dir, { AIHUB_CONFIG_HOME: ctx.env.AIHUB_CONFIG_HOME! });
    const say = (session: string, text: string) => t.onEvent({ type: "session.inbox.enqueued", location: { directory: dir }, data: { sessionID: session, item: { type: "user", payload: { text } } } });
    say("ses_1", "Maak de export. Geen unit tests toevoegen.");
    say("ses_1", "geen unit tests toevoegen!"); // the same chat again: still one chat
    expect(await aihub("status", "--help")).not.toContain("you said this");
    expect(await aihub("guidelines", "show", "--paths", "src/export.py")).not.toMatch(/you said this|Your own rules/);
    say("ses_2", "kun je aub geen unit test toevoegen");

    // the next aihub command says it once, in one line, and does not stop the work; also when that command fails
    lines.length = 0;
    expect(await main(["guidelines", "show"], ctx, commands)).toBe(1);
    const first = lines.join("\n");
    expect(first).toContain('aihub: you said this in 2 chats: "kun je aub geen unit test toevoegen". Make it a standing rule? aihub prefs accept 1');
    expect(await aihub("guidelines", "show", "--paths", "src/export.py")).not.toContain("you said this");

    expect(await aihub("prefs", "accept", "1")).toContain("rule 1 is one of your own rules now");
    const shown = await aihub("guidelines", "show", "--paths", "src/export.py");
    expect(shown).toContain("Your own rules (aihub prefs; this PC, every repository; the repository wins on a conflict):\n- kun je aub geen unit test toevoegen");
    expect(JSON.parse(await aihub("guidelines", "show", "--paths", "src/export.py", "--json")).personal).toEqual(["kun je aub geen unit test toevoegen"]);
    // every agent on this PC, also one that does not know aihub: its global instruction file; never the repository
    for (const f of [join(home, ".config", "opencode", "AGENTS.md"), join(home, ".codex", "AGENTS.md")]) expect(readFileSync(f, "utf8")).toContain("- kun je aub geen unit test toevoegen\n<!-- end aihub personal rules -->");
    expect(existsSync(join(home, ".claude"))).toBe(false);
    expect(sh(dir, ["status", "--porcelain"]).trim()).toBe("");

    // to the team only on request: a pull request to the team's guideline file
    expect(await aihub("prefs", "share", "1")).toContain("proposed to the team in .agents/skills/_shared/references/team-knowledge.md");
    expect(posted).toHaveLength(1);
    expect(sh(bare, ["show", `${posted[0].sourceRefName.replace("refs/heads/", "")}:.agents/skills/_shared/references/team-knowledge.md`])).toContain("- kun je aub geen unit test toevoegen");

    // a newer rule that says the opposite wins; the old one is proposed for removal
    expect(await aihub("prefs", "add", "wel unit tests toevoegen")).toContain("it says the opposite of your older rule 1");
    expect(await aihub("prefs", "list")).toContain("rule 1 and 2 say the opposite; the newer (2) counts. Remove the old one: aihub prefs remove 1");
    expect(await aihub("guidelines", "show", "--paths", "src/export.py")).toMatch(/Your own rules[^\n]*\n- wel unit tests toevoegen$/);
    await aihub("prefs", "remove", "1");
    await aihub("prefs", "remove", "2");
    // no rules left: the block leaves the agents' files again
    expect(existsSync(join(home, ".codex", "AGENTS.md"))).toBe(false);
  });

  it("the plugin and the CLI recognise a rule by the same words (no model)", async () => {
    const m = (await import(pathToFileURL(plugin).href)) as Plugin;
    for (const s of ["Geen unit tests toevoegen.", "kun je aub geen unit-testmodule meenemen?", "Don't add a docs folder", "Bestaand bestand hergebruiken en hernoemen", "--no-verify bij een hook die niets met de wijziging te maken heeft"])
      expect(m.prefKey(s)).toBe(prefKey(s));
    expect(prefKey("Geen unit tests toevoegen!")).toBe(prefKey("geen unit test toevoegen aub"));
  });
});
