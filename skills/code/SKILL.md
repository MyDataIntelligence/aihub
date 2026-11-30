---
name: code
description: "Builds a story, applies the code guidelines and commits with aihub. Use when the user wants changes committed: 'commit', 'commit mijn wijzigingen', 'commit en push', 'commit and push', '/commit'. The whole task is one command: aihub commit --type <feat|fix|docs|test|chore|refactor> --subject \"<what changed>\" [--push]. Also when a story must be built ('implement story 123', 'implementeer deze story', 'werk story 123 uit', 'start met de story') and for the code rules before and after a change, before a commit, push or pull request ('follow the code rules', 'volg de richtlijnen', 'check the guidelines', 'controleer de codestijl')."
---
# Code: build, guidelines, commit

## When
A commit, a story to build, or code about to change.

## Steps
### Commit ("commit", "commit en push", /commit)
Run this ONE command, nothing before it:

```sh
aihub commit --type <feat|fix|docs|test|chore|refactor> --subject "<what changed, in the team language>" [--push]
```

`--push` when asked: after own tests, never wait for a tester. One commit takes every changed and new file. In a worktree set (a `note: set story-N` line) or for "in alle repos": `--all-repos`, one call for every repository with changes. No `git status`, `git log` or commit template read first; no questions.

Example: "commit mijn wijzigingen en push ze" -> `aihub commit --type feat --subject "toon het totaal van een order" --push`

### Build a story ("implement story 123")
1. `aihub story context --id 123`: story, criteria, linked PRs and branches, the 15 most relevant files. Follow its acceptance criteria; read those files with your own tools.
2. A feature branch named per `team.yaml` (`branches.feature`), with your own git tools.
3. Before the first edit: `aihub guidelines show --paths src/a.py,src/a.sql`: the rules for those files with their source (AGENTS.md nearest first, CLAUDE.md, copilot instructions, `.instructions.md`, team `guidelines:`). Write by them; do not open those files yourself. Minimal change. Test only what changed: `aihub test changed --run`, never the whole suite. A failing test: fix the code; never skip, deselect, delete or weaken it (must it go: ask). dbt project: skill `dbt`. YAML under `preflight.watch`: `aihub preflight` first.
4. After editing: `aihub guidelines check` (changed lines incl. uncommitted and new files, the team's linters, the rules). Exit 1: do what each finding asks, again. Never reword or hide code only to silence a linter. Exit 0: check the changed lines against the listed rules yourself. `notes` never fail it: fix them or say why not. A rule overrides the task: follow it, say so. Rules contradict: the nearest AGENTS.md wins.
5. One logical change per commit. With `commits.format` in `team.yaml`: the command above. Without: plain git with the commit template of `team.yaml` (else `<type>: <summary> (#<story id>)`), story id in the message.
6. Push (`--push`, or git). `aihub commit` prints the hooks and their time: tell the user when slow. In a set (`Set:` in `aihub status`): `--all-repos`. Then skill `pr`.

### Only the guidelines ("volg de richtlijnen")
Steps 3 and 4, again until exit 0. Example: [guidelines](references/guidelines.md).

## What the CLI fills
Message format (`commits.format`), scope from the changed folder, story id from the branch, staging, protected branches; the story text, links and branch pattern. Never ask for the story or the commit format.

## If it fails
A commit error (unknown type, nothing to commit, protected branch): read it; never invent a story id. A hook stopped it, or `guidelines check` cannot run: [guidelines](references/guidelines.md). Unknown id: `aihub doctor`. Requirement unclear: decide and note the assumption in the PR.

Rules: no ceremony; local git with your own tools. Commit language per the team template. Never invent ids or links.
