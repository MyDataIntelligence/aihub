---
name: story
description: "Creates, refines, starts, finishes and runs stories and work items. Use when a story or work item must be created, refined, started, finished or run end to end: 'create a story', 'maak een story', 'nieuwe story', 'schrijf een story voor ...', '/story'; 'refine story 123', 'verfijn deze bug', 'werk story 123 uit', 'vul de acceptatiecriteria aan', a dev.azure.com _workitems link, '/refine'; 'start story 123', 'begin met story 123', 'pak story 123 op', 'werk aan 123', '/start', 'maak een branch voor de story'; 'rond story 123 af', 'finish story 123', 'ruim de branches op', 'complete the PR', '/finish'; 'run story 123', 'pak story 123 helemaal op', 'maak het af tot een groene PR', 'story-run'; a transcript or meeting notes: 'verwerk mijn opname', 'hier is het transcript', 'maak stories van deze notities', a .txt/.md/.srt/.vtt file."
---
# Story: create, refine, start, finish, run

## When
Create, refine, start, finish or run a story; notes into stories.

## Steps
### Create ("maak een story", /story)
1. `aihub story template`: its `##` headings are the sections, in the team's language; its first line names the template (built-in: the team has none, say so). The only read: not `team.yaml`, the asset templates or the PR template.
2. Write the file `aihub story draft-file` names (never in the working folder) with your file-write tool, not a heredoc: exactly the headings, in order; EVERY section filled from what the user said: the user-story sentence in the template's own form, 2+ verifiable criteria as bullets, the team's "nothing to add" word where nothing applies.
3. `aihub story create --title "<short title>" --body-file <draft file>`. Another project: `--project <p>` (unsure: `aihub devops projects`, ask). A bug or task: `aihub workitem create --type Bug --title "..." --body-file bug.md [--parent 123]`. Report id and link, no questions, stop.

### Refine ("verfijn 123", /refine)
`aihub story show --id 123` (headings; "Current text (not in template form)" = facts to keep; nothing else). Write `aihub story draft-file --name refined.md` (outside the repo): one `## ` section per heading, only facts from the story, the repo and the user; guesses as open points. "zet het er meteen in", "direct": apply at once; else show it per section and wait for one yes. `aihub story refine --id 123 --body-file <file>`; one line: link, changed sections; stop.

### Start ("start story 123", /start)
Only branch, link and state, never implement: `aihub story start --id 123` (`--repos a,b` for several repositories; `--base <b>` only when named). One line: branch, base, state; then "Bouwen is een aparte vraag: zeg 'bouw story 123'." STOP: no reading, coding, commit, push or PR in this turn. A branch made already: `aihub story link --id 123`.

### Finish ("rond 123 af", /finish)
Not merged: `aihub pr checks --pr 42`; merge on request: `aihub pr complete --pr 42 --auto --squash` (`--delete-source` on request). Then `aihub story finish --id 123 --dry-run`, then without it (`--repos a,b`). Report per repository what was removed and kept, and the state. A kept branch keeps its reason: never force or delete by hand, never discard local changes.

### Run end to end ("run story 123")
Resuming: `aihub status` once; only the id: `aihub story recall --id N`. Then `aihub prompt render story-run --id 123` and follow it to a green PR: [run](references/run.md). Ask only a genuinely ambiguous choice; no destructive git, merges or pipeline changes; never complete the PR; report in at most 5 lines.

### Transcripts, notes
[voice-notes](references/voice-notes.md)

## What the CLI fills
Type, area, iteration, parent and tags (`workItems`), templates per type, branch name, base, links, states: [details](references/details.md). Never read `team.yaml` or the templates yourself.

## If it fails
Run `aihub doctor`, report the error text in one line, see [details](references/details.md). Never invent ids or links.

Done is done: end with the result and at most one statement about the next step, never with a question.
