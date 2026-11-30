---
name: orchestrate
description: "Splits one request over subagents and keeps the job board. Use when one request has two or more parts that can go on at the same time: several repositories of a story, tests next to the PR text, a red pipeline while other work goes on. Hands them to subagents and keeps the board in the chat."
---
# Orchestrate: subagents and the board

## When
The agent chose subagents (its rule, or the user asked). "With subagents" on a small fix: one `aihub-repo`, local tests, no story or pipeline id needed. Phases, contract, scaling: [reference](references/phases.md).

## Steps
1. One `aihub` call (`--all-repos`, `fabric run --item A --item B`) beats subagents.
2. Every part on the board first: `aihub jobs add --id <story> --task "<part: what, max 40>" --agent <subagent> --key repo:<name> --folder <repo folder> --criteria-file <this part's criteria>` (no story: `--board <name>`; `pr:<id>`, `workitem:<id>`, `fabric:<ws>`); needs another: `--after T1`. Follow-up: its session, same job.
3. Start the subagents yourself, all in the same message: board, job id, folder or PR, and the whole spec (the user's words, or `contract-<id>.md` you wrote first): never "as the user asked". Criteria and hard requirements word for word, never summarised ("at least six test files"); `jobs start` prints them too. Show `aihub jobs card --id <story>` as it prints, its lines unchanged in a code block, never a summary of it. While jobs run, wait with `aihub wait --id <story>` (or `--board <name>`; it prints the card): never `aihub watch`, never end your turn.

| Subagent | For |
|---|---|
| `aihub-repo` | one repository: change, tests, commit, push |
| `aihub-tests` | the tests of the criteria, recorded |
| `aihub-pipeline` | one red pipeline |
| `aihub-review` | the open threads of one pull request |
| `aihub-pr-text` | PR text and impact (a file) |
| `aihub-researcher` | one read-only question |

4. One writer per repository (`--key repo:<name>`), one PR or work item at a time. Fabric items that read each other: one `aihub fabric run`.
5. After every report: show the card as it is; compare its `checked` with the job's criteria (`aihub jobs list --json`), one not met: back to that subagent once; start what may start now. Stale: `aihub-retry`, or mark it failed and go on.
6. A red run, cause unclear: one `aihub-diagnose` per log source ([diagnose](../pipeline/references/diagnose.md)).
7. Your turn ends when every job is done or waits for the user: end with the card.

## To the user
Only facts: a commit, PR number, test result, run id, or the card. Never "I let it finish", "not confirmed yet", "still running" without them: look first (`git log -1`, `aihub jobs card`). "Why so slow?": the card, and per running job its last line and since when. Nothing unasked: no extra check subagent, no whole suite after a commit or push (only when asked or team.yaml `tests.wholeSuite`).

## What the CLI fills
Job ids, the key check, the brakes: a job stays queued with the reason.

## If it fails
Queued: start it again when another job is done, never on a timer. Stale (`aihub wait` says so): `aihub-retry` once, else mark it failed. A job waits with a question: answer it in its session from the request, else mark it failed. A subagent stopped for a hanging tool: start it once more, "write in smaller pieces (at most 5 files per patch)". Failed: once more with `aihub-retry` (stronger model), without asking; failed again: `aihub jobs update --job <job> --state waiting --reason "<why>"`, go on.
