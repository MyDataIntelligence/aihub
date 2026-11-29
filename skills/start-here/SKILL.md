---
name: start-here
description: "Use when the user starts an Azure DevOps team task and it is unclear which workflow applies, or sends a dev.azure.com link, a slash command, or says 'where do I start', 'waar begin ik', 'wat kan aihub', 'help met mijn story/PR'. Also where they left off: 'waar was ik', 'waar was ik gebleven', 'wat was de vorige keer', 'ga verder', 'continue', a new chat, after a compaction, 'welke story was dat', 'zoek de story over ...'; and a standup or handover: '/standup', 'wat heb ik gisteren gedaan', 'what did I do', 'standup', '/handoff', 'draag mijn werk over', 'handoff note for <name>'."
---
# Start here

## When
Any Azure DevOps team request: route it at once.

## Steps
A direct command needs no routing: "maak een PR" -> `aihub pr create --summary-text "..."`; "voeg onder <sectie> toe" with a PR link -> `aihub pr update --pr <url> --section "<heading>" --append-text "..."`. No exploring first. Otherwise map the intent:

| Intent or input | Skill |
|---|---|
| new story, bug or task / refine, "verfijn" | story-create / story-refine |
| "implementeer", "commit", code rules | code |
| "maak een PR" / "update de PR" / PR link, "watch", "volg de build" | pr-create / pr-update / pr-watch |
| "verwerk de comments" / review someone else's PR | review-process / pr-review |
| cherry-pick, "update branch" / release, release train | branch-sync / release |
| "build is rood" / write or check pipeline YAML | pipeline-fix / pipeline-author |
| "draai de CD lokaal" / Fabric or Robot tests | preflight / test-run |
| "start story 123" / "rond af", complete the PR / "run story 123" | story-start / story-finish / story-run |
| worktree set, "repo X on branch Y" / not cloned, several repos | worktrees / remote-repos |
| "leg de PR uit" / "kan dit?" | pr-explain, learn / feasibility |
| wiki, other repo, Terraform | wiki, devops-repos, terraform |
| policies, groups, PR admin / team.yaml, a template | devops-admin / team-settings |
| screenshot, voice notes | evidence, voice-notes |

## Where was I (new chat, compaction, "ga verder")
One call: `aihub status` (story, PR, pipeline, threads, working tree, `Last time:` = the last aihub step on THIS branch, private note, `Next step:`). Not also `status --resume` or `pipeline status`; no files or `team.yaml` first. Answer in 2-3 lines: where it stands, the next step. Then stop, unless asked to continue.
- Pasted `aihub resume --id N`: run that.
- Offline or not signed in: `aihub status --resume` (local journal). A worktree set: `aihub status --all-repos`.
- Only the story id: `aihub story recall --id 123`; only words: `aihub story search "<words>"`, then recall the fitting one.
- Park a decision: `aihub note add "<why>"`; the next status shows it.
Never read or edit the journal (`<git dir>/aihub/journal.md`). Nothing recorded yet: the live state is the answer. Never invent what was done before.

## Standup and handoff
`aihub standup` (since yesterday, on a Monday since Friday; `--since today`, `--since 3d`): show its 3 to 5 lines as they are, add nothing. `aihub handoff --to <name>` (open PRs with votes, threads, builds, stories, unpushed branches, watches, failing runs); `--clipboard`, `--wiki` (`--wiki-page <path>`) only on request, the one write. A part the CLI cannot read is left out; Fabric runs are not in it.

## What the CLI fills
The CLI applies `team.yaml` (templates, target, links); never read it or ask for these. On `missing team setting`: ask that one question, run its `aihub team set`, repeat. Read the `guidelines:` files first.

## If it fails
Show `aihub doctor`. No `team.yaml`: `aihub team setup`.

Rules: a direct command runs at once, 0 questions. Unreadable skill: `aihub <command> --help`. No closing question. Local git: your own tools. Content in the team language. Never invent ids.
