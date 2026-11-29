import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { COMMANDS, parseFrontMatter } from "../src/tools/lintSkills.js";

/**
 * The skills went from 39 to 14 (docs/skills-consolidation.md). Nothing may get lost: every old skill name, slash command
 * and trigger phrase must still lead somewhere. The fixture is the pack of 1.15.0, before the consolidation.
 */
const root = path.resolve(import.meta.dirname, "../..");
const old = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "fixtures", "skills-1.15.json"), "utf8")) as { skills: Record<string, string>; commands: Record<string, string> };

/** Old skill -> the skill that holds it now. An old name not listed here still is its own skill. */
export const MOVED: Record<string, string> = {
  resume: "start-here",
  standup: "start-here",
  implement: "code",
  "code-guidelines": "code",
  commit: "code",
  "pr-create": "pr",
  "pr-update": "pr",
  "pr-watch": "pr",
  evidence: "pr",
  "story-create": "story",
  "story-refine": "story",
  "story-start": "story",
  "story-finish": "story",
  "story-run": "story",
  "voice-notes": "story",
  "review-process": "review",
  "pr-review": "review",
  "pipeline-fix": "pipeline",
  "pipeline-author": "pipeline",
  "preflight": "test",
  "test-run": "test",
  "worktrees": "repos",
  "cross-repo": "repos",
  "remote-repos": "repos",
  "devops-repos": "repos",
  "branch-sync": "repos",
  "release": "repos",
  "devops-boards": "admin",
  "devops-admin": "admin",
  "team-settings": "admin",
  "pr-explain": "explain",
  "learn": "explain",
  "wiki": "explain",
  "feasibility": "research",
  "terraform": "research",
};

const skillsDir = path.join(root, "skills");
const current = fs.readdirSync(skillsDir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith("_")).map((e) => e.name);
const description = (s: string) => parseFrontMatter(fs.readFileSync(path.join(skillsDir, s, "SKILL.md"), "utf8"))!.data.description;
const target = (s: string) => MOVED[s] ?? s;
// the quoted phrases of a description: 'waar was ik', '/standup', ...
const phrases = (d: string) => [...d.matchAll(/(?<=^|[\s(:])'([^']+)'(?=[,.;)\s]|$)/g)].map((m) => m[1]);
const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ");

describe("skills consolidation: nothing gets lost", () => {
  it("every old skill leads to a skill that exists", () => {
    for (const s of Object.keys(old.skills)) expect(current, `${s} -> ${target(s)}`).toContain(target(s));
    for (const [from, to] of Object.entries(MOVED)) expect(current, `${from} is moved, its folder must be gone`).not.toContain(from);
  });

  it("every trigger phrase of an old description is in the description of the skill that holds it now", () => {
    const missing: string[] = [];
    for (const [s, d] of Object.entries(old.skills)) {
      const now = norm(description(target(s)));
      for (const p of phrases(d)) if (!now.includes(norm(p))) missing.push(`${s} -> ${target(s)}: '${p}'`);
    }
    expect(missing).toEqual([]);
  });

  it("every old slash command still exists and leads to a skill that exists, or runs the CLI", () => {
    for (const [name, skill] of Object.entries(old.commands)) {
      const c = COMMANDS.find((x) => x.name === name);
      expect(c, `/${name}`).toBeDefined();
      if (c!.run) expect(c!.run, `/${name}`).toMatch(/`aihub [a-z]/);
      else expect(c!.skill, `/${name} (was ${skill})`).toBe(target(skill));
    }
  });

  it("no agent, command, prompt or skill text names a skill that is gone", () => {
    const gone = Object.keys(MOVED);
    const files: string[] = [];
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(md|toml)$/.test(e.name)) files.push(p);
      }
    };
    for (const d of ["agents", "commands", "prompts", "skills"]) walk(path.join(root, d));
    const hits: string[] = [];
    for (const f of files) {
      const t = fs.readFileSync(f, "utf8");
      for (const g of gone) {
        // skill names are lower case; a table label such as "Wiki" is not one
        const re = new RegExp(`([Ss]kills? \`?${g}\\b|skills/${g}/|\\| ${g} \\|)`);
        if (re.test(t)) hits.push(`${path.relative(root, f)}: ${g}`);
      }
    }
    expect(hits).toEqual([]);
  });
});
