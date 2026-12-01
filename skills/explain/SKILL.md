---
name: explain
description: "Explains a change, a pull request or the repository, and writes wiki pages. Use when the user wants to understand a change or a repository: 'leg deze wijziging uit', 'leg deze PR uit', 'wat doet deze branch', 'wat is er veranderd', 'leer me deze repo', 'explain this change', 'walk me through it', '/leer'; a pull request explained: 'leg PR 42 uit', 'explain this PR', 'waar gaat deze PR over', 'samenvatting van de PR', '/explain'; a wiki page written or updated: 'update de wiki', 'schrijf de wikipagina', 'documenteer dit in de wiki', '/wiki'."
---
# Explain: a change, a PR, the repository, the wiki

## When
The user wants to understand what a branch, a PR or the repository does and why, or wants it in the project wiki. The CLI gives the facts; you explain them.

## Steps
### A change or the repository ("leg deze wijziging uit", /leer)
1. One call for the facts: `aihub learn change --json` (add `--pr 42` or `--range a..b`; the base branch is found for you), or `aihub learn repo --json`. No `git diff`, `git log` or `team.yaml` first.
2. Answer in the chat from those facts, in the team language: what changed, why (story, commits), who is affected (callers, tests), one Mermaid before/after picture when it helps. Read a file only when the facts point at something unclear. Never invent a file, function or number; say `niet geverifieerd`. Then stop: one call in total. Example: "leg uit wat deze branch doet" is `aihub learn change --json`, then the answer.
3. Only when the user wants to KEEP the lesson ("bewaar", "sla op", "maak er een les van"): [save a lesson](references/learn-save.md), [schema](references/schema.md). More pictures on request: `aihub learn diagram|flow|glossary|week|onboarding|item` ([more](references/more.md)).

### A pull request (/explain)
`aihub pr explain --pr 42` (a link `.../pullrequest/42` too). Explain in plain language, at most 8 lines: why (the story), what changed (files grouped by purpose), the state of the pipelines and open threads, what is still needed to merge. One file in detail: `aihub review show --pr 42 --max-files 3`. Read only: never comment, vote or complete.

### The wiki (/wiki)
1. Write the full new page to a file, in the team language, from the code and story. For an update start from the current text: `aihub wiki update --page Team/Home --body-file page.md` prints it as a diff first.
2. Show the diff (a few lines). The user asked for the wiki: publish in the same turn, the same command with `--publish`; no second question, no override (aihub has no stop on it). Else after a yes. `--page` takes the page's browser link (it names the wiki); several wikis: `--wiki <name>`, never guess.
Pages from source files (repositories, folders, files): [wiki](references/wiki.md).

## What the CLI fills
Files, hunks, changed names, who uses them, tests and dbt lineage, from git in about a second (a text search, not a call graph; PowerShell's UTF-16 files are read too); title, story, description, files, pipeline results, threads, reviewers and merge state of a PR; wiki selection, page lookup, page version, the diff, a new page. Do not ask the user for any of them.

## If it fails
No target branch: `--range origin/main..HEAD`. PR not found locally: `git fetch origin`, retry. Not signed in or not found: `aihub doctor`. A fact the CLI does not give is unknown: say so, never guess a pipeline result. A wiki version conflict: someone edited the page; run again without `--publish` and merge by hand.

Rules: only wiki pages the user named; prose in a file, never inline. Done is done: end with the result and at most one statement about the next step, never with a question.
