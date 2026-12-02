---
name: start-here
description: "Routes an Azure DevOps team task, resumes earlier work, gives a standup or a handover. Use when the user starts an Azure DevOps team task and it is unclear which workflow applies, or sends a dev.azure.com link, a slash command, or says 'where do I start', 'waar begin ik', 'wat kan aihub', 'help met mijn story/PR'. Also where they left off: 'waar was ik', 'waar was ik gebleven', 'wat was de vorige keer', 'ga verder', 'continue', a new chat, after a compaction, 'welke story was dat', 'zoek de story over ...'; and a standup or handover: '/standup', 'wat heb ik gisteren gedaan', 'what did I do', 'standup', '/handoff', 'draag mijn werk over', 'handoff note for <name>'."
---
# Start here

## When
Any Azure DevOps team request: route it at once. A question or small change: own tools, no skill chain.

## Steps
A direct command needs no routing: "maak een PR" -> `aihub pr create --summary-text "..."`; "voeg onder <sectie> toe" with a PR link -> `aihub pr update --pr <url> --section "<heading>" --append-file add.md`. Otherwise map the intent:

| Intent or input | Skill |
|---|---|
| new story, bug or task, "verfijn", "start/rond af/run story 123", voice notes | story |
| "implementeer", "commit", code rules | code |
| "maak een PR", "update de PR", PR link, "volg de build", screenshot | pr |
| "verwerk de comments", review someone else's PR | review |
| "build is rood", pipeline YAML | pipeline |
| Fabric or Robot tests, "draai de CD lokaal" | test |
| anything in a Fabric workspace / a dbt project | fabric / dbt |
| cherry-pick, "update branch", release, other or not-cloned repos | repos |
| worktree set, "repo X on branch Y" | worktrees |
| several parts at once | orchestrate |
| policies, groups, PR admin, boards, test plans, team.yaml, a template | admin |
| "leg de PR/wijziging uit", wiki | explain |
| "kan dit?", Terraform | research |

## Where was I (new chat, compaction, "ga verder")
One call: `aihub status` (story, PR, pipeline, threads, working tree, `Last time:` = the last aihub step on THIS branch, private note, `Next step:`). Not also `status --resume` or `pipeline status`; no files or `team.yaml` first. Answer in 2-3 lines: where it stands, the next step. Then stop, unless asked to go on.
- Pasted `aihub resume --id N`: run that. "Nieuw gesprek", or summarised twice: `aihub handoff --new-chat`, give its line. "budget 5%" (of my Copilot month): `aihub budget set 5%`; its "Budget bereikt" question: ask it, "ga door" = `aihub budget raise`, "zonder grens" = `aihub budget off`.
- Offline or not signed in: `aihub status --resume` (local journal). A worktree set: `aihub status --all-repos`.
- Only the story id: `aihub story recall --id 123`; only words: `aihub story search "<words>"`, then recall the fitting one.
- Park a decision: `aihub note add "<why>"`; the next status shows it.
Never read or edit the journal (`<git dir>/aihub/journal.md`). Nothing recorded yet: the live state is the answer. Never invent earlier work.

## Standup and handoff
`aihub standup` (since yesterday, on a Monday since Friday; `--since today`, `--since 3d`): show its 3 to 5 lines as they are, add nothing. `aihub handoff --to <name>` (open PRs with votes, threads, builds, stories, unpushed branches, watches, failing runs); `--clipboard`, `--wiki` (`--wiki-page <path>`) only on request, the one write. A part the CLI cannot read is left out; Fabric runs are not in it.

## What the CLI fills
The CLI applies `team.yaml` (templates, target, links); never read it or ask for these. `missing team setting`: ask it, run its `aihub team set`, repeat. Code rules: `aihub guidelines show --paths` once.

## If it fails
Show `aihub doctor`. `aihub team setup` only on request.

Rules: a direct command runs at once, 0 questions. Unreadable skill: `aihub <command> --help`. No closing question. Local git: own tools. Team language. Never invent ids.
