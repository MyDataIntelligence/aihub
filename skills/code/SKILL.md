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

`--push` when asked: after own tests, never wait for a tester. One commit takes every changed and new file. In a worktree set (a `note: set story-N` line) or for "in alle repos": `--all-repos`, one call for every repository with changes. No `git status`, `git log` or commit template read first; no questions. The user says `--no-verify` or "override"/"ga door" on a hook: add `--no-verify` at once, even while tests run.

Example: "commit mijn wijzigingen en push ze" -> `aihub commit --type feat --subject "toon het totaal van een order" --push`

### Build a story ("implement story 123")
1. `aihub story context --id 123`: story, criteria, links and the most relevant files (read them with your own tools).
2. No branch yet: `aihub story start --id 123` (never from another branch).
3. Once, before the first edit: `aihub guidelines show --paths src/a.py,src/a.sql` gives the rules for those files. Write by them; do not open the rule files. Minimal change: no extra comments, docs or new files; a removed flag stays gone (no backwards compatibility unless asked). No new tests unless the user or the story asks: prove it functionally, never more test than code. Test only what changed: `aihub test changed --run`, never the whole suite. A failing test: fix the code; never skip, deselect, delete or weaken it (must it go: ask). dbt project: skill `dbt`. YAML under `preflight.watch`: `aihub preflight` first.
4. No `guidelines check` per step: `aihub commit` checks its own lines and stops on a violation: fix those, run it again. Never reword or hide code to silence a linter. Notes: fix or say why not. A rule overrides the task: say so.
5. One logical change per commit. With `commits.format` in `team.yaml`: the command above. Without: plain git with the commit template of `team.yaml` (else `<type>: <summary> (#<story id>)`), story id in the message.
6. Before the push: read your diff; put back each line the task does not need.
7. Push (`--push`, or git). `aihub commit` prints the hooks and their time: tell the user when slow. Then skill `pr`.

### Only the guidelines ("volg de richtlijnen")
Step 3; the whole branch without a commit: `aihub guidelines check` until exit 0. Example: [guidelines](references/guidelines.md).

## What the CLI fills
Message format (`commits.format`), scope from the changed folder, story id from the branch, staging, protected branches; the story text, links and branch pattern.

## If it fails
A commit error (unknown type, nothing to commit, protected branch): read it; never invent a story id. A hook or the guidelines stopped it: [guidelines](references/guidelines.md). Unknown id: `aihub doctor`. Requirement unclear: decide and note the assumption in the PR.

Rules: no ceremony. Only the repos the user or story names; another: ask first. Commit language per the team template. Never invent ids or links.
