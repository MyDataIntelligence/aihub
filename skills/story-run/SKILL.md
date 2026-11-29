---
name: story-run
description: "Use when the user wants a story done end to end without questions: 'run story 123', 'pak story 123 helemaal op', 'maak het af tot een groene PR', 'story-run'."
---
# Story run

## When
The story exists and the user wants a finished, green pull request. Ask nothing except a genuinely ambiguous choice (two plausible repositories, a contradiction in the story).

## Steps
Resuming? `aihub status` once (the last step on this branch). Only the story id: `aihub story recall --id N`.

First `aihub prompt render story-run --id 123` (the team's goal prompt and limits); follow it, chaining these skills:
1. story-start: `aihub story start --id 123` (add `--repos` when the story names several repositories). Several repositories with own changes: `orchestrate`.
2. implement (with code-guidelines: `guidelines show` before, `guidelines check` after): code and tests; run only the changed tests (`aihub test changed --run`), never the whole suite; commit with `aihub commit --type <type> --subject "<what>" --push`, never plain git.
3. Per criterion a test and its outcome: `aihub criteria record --id 123 --criterion 2 --result pass --evidence <link>`.
4. pr-create, then wait for the checks: `aihub pr create`, `aihub wait --pr <n>` (it returns with the outcome; exit 6: nothing yet, run it again).
5. Red pipeline: pipeline-fix, push, wait. Same error three rounds: one other approach, then note it as blocked and go on.
6. Open threads: review-process, then wait again.
7. Green, no open threads: report the PR link, the story state and what was not done. Never complete the PR (story-finish, the user's call).

## What the CLI fills
Branch, base, links, PR template, target, pipeline state, threads. Do not ask for it.

## If it fails
A sign-in problem (`aihub doctor`) or a conflict you cannot resolve safely: stop, show the exact error and the state reached. Never invent ids, links or test results.

In a worktree set (`Set:` in `aihub status`) add `--all-repos` to `aihub commit`, `pr create`, `pipeline follow` and `status`.

No questions, destructive git, merges or pipeline changes. Report in at most 5 lines.

Done is done: never end with a question.
