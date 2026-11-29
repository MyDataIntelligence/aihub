---
name: orchestrate
description: "Use when one request has two or more parts that can go on at the same time: several repositories of a story, tests next to the PR text, a red pipeline while other work goes on. Hands them to subagents and keeps the board in the chat."
---
# Orchestrate: subagents and the board

## When
2+ independent parts of 3+ min each (or long test waits), no shared key. Small changes, even over repos: yourself, parallel tool calls.

## Phases
F0 you: `aihub doctor`, `aihub story context`, plan, a short `contract-<id>.md`, board. F1 parts side by side. F2 you: integration, report. You read no code or logs. [Details](references/phases.md).

## Steps
1. One `aihub` call that does several things (`--all-repos`, `fabric run --item A --item B`) beats subagents.
2. Every part on the board first: `aihub jobs add --id <story> --task "<part: what, max 40>" --agent <subagent> --key repo:<name>` (`pr:<id>`, `workitem:<id>`); needs another: `--after T1`. The board only records.
3. Start the subagents yourself, all in one message: board, job id, folder or PR, the contract path. Session ids: `aihub jobs update --job <job> --session <id>`. Reports come on their own: never poll.

| Subagent | For |
|---|---|
| `aihub-repo` | one repository: change, tests, commit, push |
| `aihub-tests` | the tests of the criteria, recorded |
| `aihub-pipeline` | one red pipeline |
| `aihub-review` | the open threads of one pull request |
| `aihub-pr-text` | PR text and impact (a file) |
| `aihub-researcher` | one read-only question |

4. One writer per repository (`--key repo:<name>`), one PR or work item at a time. Fabric items that read each other: one `aihub fabric run`.
5. After every report: `aihub jobs list --id <story>`, show the table, start what may start now. Stale: `aihub-retry`, or mark it failed and go on.
6. Your turn ends when every job is done or waits for the user; then one line on what they do.

## What the CLI fills
Job ids, the key check, the brakes: a job stays queued with the reason.

## If it fails
Queued: start it again when another job is done, never on a timer. Failed: once more with `aihub-retry` (stronger model), without asking; failed again: `aihub jobs update --job <job> --state waiting --reason "<why>"`, go on.
