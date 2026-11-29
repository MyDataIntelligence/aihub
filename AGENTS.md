# Repository instructions

- `cli/` is the npm package `@ferronhooi/aihub` (TypeScript, Node >= 18, no runtime daemon). Run `npm test` in `cli/` after changes.
- `vscode/` is the VS Code extension `FerronHooi.ai-context-hub` (TypeScript, esbuild): a thin status bar and panel over the CLI. It holds no logic: every read is `aihub <command> --json` (spawned, time-limited, cached), every action is text put in the user's chat (Copilot Chat or opencode). Run `npm ci && npm run typecheck && npm run test:unit` in `vscode/` after changes; package with `npm run package` (output in `build/`, not tracked). Never publish to the Marketplace without an explicit request.
- `skills/` is the generic skill pack: see "Skills: rules and limits" below. Run `npm run lint:skills` in `cli/`.
- Team knowledge never goes into this repository: no organisation, project, repository or person names, no absolute paths. Examples use the synthetic project `ferron-test` / `test-project`.
- Prose for pull requests, stories and comments is passed to the CLI as files (`--body-file`, `--replies-file`), never inline.
- Keep each rule in one place; update existing files instead of duplicating.


## Skills: rules and limits

Why and where every old rule went: `docs/skills-consolidation.md`.

Hard (enforced by `npm run lint:skills` in `cli/`, `cli/src/tools/lintSkills.ts`, and the tests named):
- `skills/<name>/SKILL.md`: front matter `name` equal to the folder, 1-64 lower-case letters, digits and single hyphens; a
  `description` that says what the skill does (third person) and then `Use when ...` with the trigger words, at most 1024
  characters (Agent Skills spec); the sections `## When`, `## Steps`,
  `## What the CLI fills`, `## If it fails`; a body of 200-800 tokens; links that resolve; no absolute paths or real names.
- No skill folder named like a folder repositories ignore (`build`, `dist`, `out`, `bin`, `obj`, `target`, `tmp`, ...).
- At most 15 skills; all descriptions together at most 2400 tokens (they are in every session and every subagent).
- References are linked from `SKILL.md` only (one level deep, no link from one reference to another); a reference over 100 lines
  starts with a `## Contents` list.
- Agent texts (`agents/*/`): the same body in every format, at most 25 lines; 450 tokens for the main agent `aihub`, 400 for a
  subagent.
- Slash commands (`commands/*/`) are generated from `COMMANDS` in `lintSkills.ts` and name a skill that exists, or run the CLI.
- A skill that leaves the pack: its name goes into `RETIRED_SKILLS` (`cli/src/lib/retiredSkills.ts`; `aihub skills install`
  removes it where aihub put it, `aihub doctor` warns) and into `MOVED` (`cli/test/skills-consolidation.test.ts`: every old
  name, slash command and trigger phrase still leads to a skill).

Guidelines (sources: the Agent Skills specification, agentskills.io; Anthropic's "Skill authoring best practices"; the skill
docs of opencode, GitHub Copilot and Codex):
- The description says what the skill does and when to use it, with the user's trigger words (Dutch and English); the most
  frequent one-command task first.
- Progressive disclosure: the core and the one-command paths in `SKILL.md`, details in `references/<topic>.md`, linked from
  `SKILL.md` only (one level deep).
- Only what the model does not know already; exact commands for fragile steps, the goal for free ones; one example; one term
  per thing; nothing time-bound.
- Deterministic work belongs in the CLI, not in skill text.
- Where a new wish goes: first a CLI command or option, then a line in an existing skill, then a reference, then an agent
  text. A new skill only when an old one goes, or with the user's explicit consent.
- Subagents carry their steps in their own agent text instead of loading a skill (the target; most still load one skill today).
- Before merging a skill change: `npm run lint:skills`, `npx vitest run test/skills-consolidation.test.ts`, and the benchmark
  cases of that skill (`scripts/aihub-bench` of the extensions repository) with Luna at least at the previous score.

## Who uses aihub

- The CLI and the skills are shared with colleagues of the same team, with the same `team.yaml` and templates. The VS Code extensions (AI Context Hub, PyCharm Git) are optional; colleagues may not have them.
- Every feature therefore works from the agent alone (opencode, GitHub Copilot, Codex) through the CLI and the skills. A skill or prompt never depends on an `aihub.bar.*` command or anything else from an extension; the extension is only a UI on top of the same CLI commands.
- Nothing personal: no paths of one machine, no user names, no test organisation or project as a default. Language, templates and defaults come from `team.yaml`.
- Onboarding must work on a clean PC: `npm i -g @ferronhooi/aihub`, `aihub skills install`, `aihub init`, `aihub doctor` (see `docs/onboarding.md`).

## Branches and releases

- `staging` is the default branch and the integration branch. Every change goes in through a pull request to `staging`; CI (`test`) must be green; squash-merge.
- `main` is the released state. Only release pull requests `staging` → `main` go there (merge commit, no squash), after the release checks pass.
- Every merge to `staging` may be published as a test version on the npm dist-tag `next` (`npm i -g @ferronhooi/aihub@next`). A version tag `vX.Y.Z` on `main` publishes to `latest` with release notes.
- Feature branches: `<topic>` or `feat/<topic>`, `fix/<topic>`; one topic per pull request; delete after merge.
- Never push directly to `staging` or `main`; no force pushes.

## Speed (the extension must never make the editor slow)

The target machine is a Windows laptop running VS Code in a VM with antivirus: starting a process is expensive there (one `git` call is about three process starts), so the number of processes started per minute is the budget that matters.

- No background work for something the user cannot see: a hidden view does not poll; it is marked stale and reads once when it is shown.
- One read per refresh: never one process per row or per item. Rows of one tree share one cached read, cleared on refresh.
- Every automatic trigger (timer, focus, file watcher) is debounced, skipped while the window is not focused, and backs off after a slow read (`vscode/src/refresher.ts`). Only a manual refresh is never delayed.
- Nothing heavy in `activate()`: no file scans, no process, no network; the first read is delayed.
- Watch narrow globs (`.git/HEAD`, not `**/*`); no synchronous file or process calls on a path that runs more than once.
- A change that adds a timer, a watcher or a spawned process says in the pull request how often it runs, and is checked with "AI Context Hub: Show Performance Report".
