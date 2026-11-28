---
name: pr-create
description: "Use when the user wants a pull request: 'maak een PR', 'create a PR', 'open a pull request', '/pr'. The whole task is one command: aihub pr create --summary-text \"<1-2 sentences>\"."
---
# Create a pull request

## When
The user wants a PR for the current branch.

## Steps
First, in parallel: `aihub guidelines check`, `aihub pr impact`, `aihub dbt impact` (dbt changed). Fix what guidelines check lists. Then:

```sh
aihub pr create --summary-text "<1-2 sentences: what and why, in the team language>"
```

In a worktree set add `--all-repos`. Show the PR link. Optional, only when the user gave it: `--title`, `--draft`, `--target`, `--work-item`, `--body-file pr.md` (`## <template heading>` sections).

The CLI adds the story's criteria table. Not all proven: exit 5, nothing written; ask: test first, `--draft` or `--anyway`.

Write short, for the reviewer, only under the team template's headings: what changes, why, what users must do. Tests: functional tests really done with result, else "Not run yet." No unit-test counts, environment problems or coordination (refused).

## Results go into the PR, not only into the chat
- Per test what was checked and the REAL outcome (rows before/after, values, deviations), never only "passed + link":
  `aihub pr tests add --from-fabric-job ws/item/job --checked "<what>" --expected "<should>" --actual "<real>" --details-file q.md` (or `--from-run <id>`, `--link <url> --name <test>`). `fabric run --wait` prints the facts (rows, duration); `q.md` holds the query and its outcome: a closed comment linked from the row.
- Data before/after: `aihub pr data-diff --write`; dbt: `aihub dbt impact --write`.
A branch template's block ("Release metadata") stays last; the CLI keeps it there.

## Actions for the platform's users
From `aihub pr impact`: per action their files, field old -> new and how to check, e.g. "- jobs/x.yaml: rename target_table -> destination.table; check: make validate-jobs".

## What the CLI fills
Pushes the branch; target, title, story link, commits, empty sections and template come from the repo and `team.yaml`.

## If it fails
Login or team file problem: `aihub doctor`. Never invent links or ids.
