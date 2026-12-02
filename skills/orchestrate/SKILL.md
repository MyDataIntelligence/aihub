---
name: orchestrate
description: "Splits one request over subagents and keeps the job board. Use when one request has two or more parts that can go on at the same time: several repositories of a story, tests next to the PR text, a red pipeline while other work goes on. Hands them to subagents and keeps the board in the chat."
---
# Orchestrate: subagents and the board

## When
The agent chose subagents (its rule, or the user asked). "With subagents" counts for that request only; on a small fix: one `aihub-repo`, local tests, no story or pipeline id needed. Phases, contract, scaling: [reference](references/phases.md).

## Steps
1. One `aihub` call (`--all-repos`, `fabric run --item A --item B`) beats subagents.
2. Every part on the board first: `aihub jobs add --id <story> --task "<part: what, max 40>" --agent <subagent> --key repo:<name> --folder <repo folder> --criteria-file <this part's criteria>` (no story: `--board <name>`; `pr:<id>`, `workitem:<id>`, `fabric:<ws>`); needs another: `--after T1`. Follow-up: its session, same job, the user's words verbatim, never your own "scope correction".
3. Start the subagents yourself, all in the same message: board, job id, folder or PR, and the whole spec (the user's words, or `contract-<id>.md` you wrote first), criteria and hard requirements word for word, never summarised. Show `aihub jobs card --id <story>` unchanged in a code block. Background subagents (opencode): one line what runs and where to follow it (the bar or `aihub jobs card`), end your turn; results come by themselves, never poll. Blocking subagents: `aihub wait --id <story>`.

| Subagent | For |
|---|---|
| `aihub-repo` | one repository: change, tests, commit, push |
| `aihub-tests` | the tests of the criteria, recorded |
| `aihub-pipeline` | one red pipeline |
| `aihub-review` | the open threads of one pull request |
| `aihub-pr-text` | PR text and impact (a file) |
| `aihub-researcher` | one read-only question |

4. One writer per repository (`--key repo:<name>`), one PR or work item at a time. Asked to push: writer first, tester after.
5. After every report: show the card as it is; check it against the user's request: `checked` against the criteria (`aihub jobs list --json`), a file the user named in its `git show --stat`; one not met: back to that subagent once; start what may start now.
6. Research, one run's diagnosis, a review: yourself; never read code you hand out.
7. A subagent done: its outcome and the card, unasked, then `aihub todo done <n>`. All done or waiting for the user: end with the card.

## To the user
Only facts: a commit, PR number, test result, run id, or the card. "status?", "hoe ver": look first (`aihub jobs card`, `aihub session status --folder .`), then per subagent its last action, note and since when; never "no report yet" unlooked. Nothing unasked: no extra check subagent, no whole suite after a commit or push (only when asked or team.yaml `tests.wholeSuite`).

## What the CLI fills
Job ids, the key check, the brakes: a job stays queued with the reason.

## If it fails
Queued: start it again when another job is done, never on a timer. Stale, or a board or tool error: the same subagent once more, else mark it failed. A job waits with a question: answer it in its session from the request, else mark it failed. Hanging tool: once more, "at most 5 files per patch". The work failed: `aihub-retry` once (stronger model), unasked; failed again: `aihub jobs update --job <job> --state waiting --reason "<why>"` (it prints the card: show it), go on.
