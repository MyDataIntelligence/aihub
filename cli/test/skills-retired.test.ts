import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/router.js";
import { RETIRED_SKILLS } from "../src/lib/retiredSkills.js";
import { ctxFor, fakeFetch, tmp } from "./helpers.js";

/** Old skills that left the pack are removed where aihub put them; a user's own skill and a changed file always stay. */
function fakeHome() {
  const h = tmp("aihub-home-");
  return { h, env: { HOME: h, USERPROFILE: h } as NodeJS.ProcessEnv };
}
async function run(args: string[], env: NodeJS.ProcessEnv, cwd = tmp()) {
  const { ctx, lines, errs } = ctxFor(cwd, fakeFetch([]).fn);
  ctx.env = env;
  const code = await main(args, ctx);
  return { code, out: lines.join("\n"), errs };
}
const put = (f: string, t: string) => {
  mkdirSync(join(f, ".."), { recursive: true });
  writeFileSync(f, t);
};
const sha = (t: string) => createHash("sha256").update(t, "utf8").digest("hex");
const oldSkill = (name: string) => `---\nname: ${name}\ndescription: "Use when old"\n---\n<!-- aihub 1.15.0 -->\n# ${name}\n`;

describe("aihub skills install removes old aihub skills, never someone else's", () => {
  it("removes an old skill recorded in the manifest, keeps the user's own skill, and says what went", async () => {
    const { h, env } = fakeHome();
    const skills = join(h, ".codex", "skills");
    put(join(skills, "resume", "SKILL.md"), oldSkill("resume"));
    put(join(skills, "standup", "SKILL.md"), oldSkill("standup"));
    put(join(skills, "my-own", "SKILL.md"), "---\nname: my-own\ndescription: \"Use when mine\"\n---\n# mine\n");
    put(join(skills, ".aihub-manifest.json"), JSON.stringify({ version: "1.15.0", files: { "resume/SKILL.md": sha(oldSkill("resume")), "standup/SKILL.md": sha(oldSkill("standup")) } }));
    const r = await run(["skills", "install", "--client", "codex"], env);
    expect(r.code).toBe(0);
    expect(existsSync(join(skills, "resume"))).toBe(false);
    expect(existsSync(join(skills, "standup"))).toBe(false);
    expect(readFileSync(join(skills, "my-own", "SKILL.md"), "utf8")).toContain("# mine");
    expect(r.out).toContain("removed old skills: resume, standup (now in start-here)");
  });

  it("an old aihub skill without a manifest record goes when every file has the aihub stamp; one with a foreign file stays", async () => {
    const { h, env } = fakeHome();
    const skills = join(h, ".config", "opencode", "skills");
    put(join(skills, "resume", "SKILL.md"), oldSkill("resume"));
    put(join(skills, "standup", "SKILL.md"), oldSkill("standup"));
    put(join(skills, "standup", "notes.md"), "my notes\n"); // the user added a file
    const r = await run(["skills", "install", "--client", "opencode"], env);
    expect(existsSync(join(skills, "resume"))).toBe(false);
    expect(readFileSync(join(skills, "standup", "notes.md"), "utf8")).toBe("my notes\n");
    expect(r.out).toContain("removed old skills: resume");
    expect(r.out).toMatch(/skipped .*standup \(old aihub skill kept: standup\/notes\.md|skipped .*standup \(old aihub skill kept: notes\.md/);
  });

  it("a skill with an old name but without the aihub stamp is not aihub's: it stays", async () => {
    const { h, env } = fakeHome();
    const skills = join(h, ".copilot", "skills");
    put(join(skills, "resume", "SKILL.md"), "---\nname: resume\ndescription: \"Use when my resume\"\n---\n# my CV skill\n");
    await run(["skills", "install", "--client", "copilot"], env);
    expect(readFileSync(join(skills, "resume", "SKILL.md"), "utf8")).toContain("my CV skill");
  });

  it("an old aihub skill the user changed stays (the manifest still has it), and doctor warns about it", async () => {
    const { h, env } = fakeHome();
    const skills = join(h, ".codex", "skills");
    put(join(skills, "resume", "SKILL.md"), oldSkill("resume") + "My team rule.\n");
    put(join(skills, ".aihub-manifest.json"), JSON.stringify({ version: "1.15.0", files: { "resume/SKILL.md": sha(oldSkill("resume")) } }));
    await run(["skills", "install", "--client", "codex"], env);
    expect(readFileSync(join(skills, "resume", "SKILL.md"), "utf8")).toContain("My team rule.");
    const d = await run(["doctor"], env);
    expect(d.out).toMatch(/old aihub skills still installed: resume \(global, now start-here\)/);
  });

  it("every retired name points to a skill of the pack", () => {
    const pack = join(import.meta.dirname, "..", "..", "skills");
    for (const [old, now] of Object.entries(RETIRED_SKILLS)) {
      expect(existsSync(join(pack, now, "SKILL.md")), `${old} -> ${now}`).toBe(true);
      expect(existsSync(join(pack, old)), `${old} must have left the pack`).toBe(false);
    }
  });
});
