import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { trace } from "./trace.js";

/**
 * Skills that left the pack (docs/skills-consolidation.md), with the skill that holds their content now. `aihub skills install`
 * removes them where aihub put them, `aihub doctor` warns while one is still there. A skill that leaves the pack is added here.
 */
export const RETIRED_SKILLS: Record<string, string> = {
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
  preflight: "test",
  "test-run": "test",
  "cross-repo": "repos",
  "remote-repos": "repos",
  "devops-repos": "repos",
  "branch-sync": "repos",
  release: "repos",
  "devops-boards": "admin",
  "devops-admin": "admin",
  "team-settings": "admin",
  "pr-explain": "explain",
  learn: "explain",
  wiki: "explain",
  feasibility: "research",
  terraform: "research",
};

const AIHUB_MARK = /^(?:---\n[\s\S]*?\n---\n)?(?:<!-- aihub \d[^>]*-->|# aihub \d\S*|\/\/ aihub \d\S*)\n/;

const files = (dir: string, rel = ""): string[] =>
  readdirSync(join(dir, rel), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(dir, join(rel, e.name)) : [join(rel, e.name)]));

/** The old skill folders in a skills folder (only retired names that are folders). */
export function retiredPresent(skillsDir: string): string[] {
  if (!existsSync(skillsDir)) return [];
  return Object.keys(RETIRED_SKILLS).filter((n) => {
    try {
      return statSync(join(skillsDir, n)).isDirectory();
    } catch {
      return false;
    }
  });
}

/**
 * An old skill folder that the manifest no longer knows (an install without a manifest record) is aihub's only when its name
 * is a retired aihub skill AND every file in it carries the aihub stamp that `aihub skills install` writes. Such a folder is
 * removed; anything else stays (a user's own skill, or a file the user added) and is reported as kept.
 */
export function sweepRetired(skillsDir: string, tracked: string[] = []): { removed: string[]; kept: { name: string; reason: string }[] } {
  const removed: string[] = [];
  const kept: { name: string; reason: string }[] = [];
  for (const name of retiredPresent(skillsDir)) {
    const dir = join(skillsDir, name);
    const all = files(dir);
    // the manifest still records it: the user changed it, so the install kept it on purpose
    const slash = (p: string) => p.replace(/\\/g, "/");
    const changed = all.find((f) => tracked.includes(slash(join(name, f))));
    if (changed) {
      kept.push({ name, reason: `${slash(join(name, changed))} was changed by you` });
      continue;
    }
    const foreign = all.filter((f) => !AIHUB_MARK.test(readFileSync(join(dir, f), "utf8").replace(/\r\n/g, "\n")));
    if (all.length && !foreign.length) {
      if (!trace.dryRun) rmSync(dir, { recursive: true, force: true });
      removed.push(name);
    } else kept.push({ name, reason: all.length ? `${foreign[0].replace(/\\/g, "/")} is not an unchanged aihub file` : "empty folder" });
  }
  return { removed, kept };
}
