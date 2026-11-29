---
name: orchestrate
description: "Use when one request has two or more parts that can go on at the same time: several repositories of a story, tests next to the PR text, a red pipeline while other work goes on. Hands them to subagents and keeps the board in the chat."
---
# Orchestrate: subagents and the board

## When
Two or more parts can go on at the same time. One part: do it yourself.

## Steps
1. One `aihub` call that does several things (`--all-repos`, `fabric run --item A --item B`) beats several subagents.
2. Every part on the board first: `aihub jobs add --id <story> --task "<repo or part: what, max 40>" --agent <subagent> --key repo:<name>` (`pr:<id>`, `workitem:<id>`); a part that needs another: `--after T1`. The board only records: it starts nothing.
3. Then start the subagents yourself, all in the same message, one call each: board, job id, folder or pull request; each starts its own job. Session ids on the board: `aihub jobs update --job <job> --session <id>`. Reports come on their own: never `aihub watch` or poll.

| Subagent | For |
|---|---|
| `aihub-repo` | one repository: change, tests, commit, push |
| `aihub-tests` | the tests of the criteria, recorded |
| `aihub-pipeline` | one red pipeline |
| `aihub-review` | the open threads of one pull request |
| `aihub-pr-text` | PR text and impact into a file |
| `aihub-researcher` | one read-only question |

4. One after the other (the key does it): git in one repository, one pull request or work item. Fabric items that read each other: one `aihub fabric run`.
5. After every report: `aihub jobs list --id <story>`, show that table in the chat and start what may start now. A stale job: start it again with `aihub-retry`, or mark it failed and go on.
6. Your turn ends only when every job is done or waits for the user; then one line on what the user must do.

## What the CLI fills
Job ids, the key check, and the brakes: a job stays queued with the reason (key busy, memory, cores, model limit).

## If it fails
A queued job: start it again when another job is done, never on a timer. A failed job runs once more with `aihub-retry` (stronger model), without asking; failed again: `aihub jobs update --job <job> --state waiting --reason "<why>"` and go on with the rest.
