---
name: pr
description: "Creates, updates and follows pull requests and adds proof to them. Use when a pull request must be created, updated or followed, or proof must go into it: 'maak een PR', 'create a PR', 'open a pull request', '/pr' (one command: aihub pr create --summary-text \"<1-2 sentences>\"); 'update de PR', 'werk de PR bij', 'voeg onder <sectie> toe', 'vul de release-template in', a dev.azure.com pullrequest link, '/pr-update'; 'watch the PR', 'volg de build', 'is de pipeline groen', '/watch', 'laat me weten als iets mijn reactie nodig heeft'; 'zet dit screenshot in de PR', 'voeg bewijs toe', 'attach the screenshot to PR 42'."
---
# Pull request: create, update, watch, evidence

## When
Create, update or follow a PR; an image as proof.

## Steps
### Create ("maak een PR", /pr)
First, in parallel: `aihub guidelines check`, `aihub pr impact`, `aihub dbt impact` (dbt changed). Fix what guidelines check lists. Then:

```sh
aihub pr create --summary-text "<1-2 sentences: what and why, in the team language>"
```

In a worktree set add `--all-repos`. A `required and empty:` line: fill those first (its command), then show the PR link. Only when the user gave it: `--title`, `--draft`, `--target`, `--work-item`, `--body-file pr.md`. Criteria not all proven: exit 5, nothing written; end your turn with ONE question to the user (ending in "?", team language): test first, a draft (`--draft`) or anyway (`--anyway`)? Then do what they pick.

Write functionally, in plain language, only under the template's headings: summary 2-3 sentences: what changes, why; context: a paragraph per situation; metadata: `aihub pr fill`; tests really done with evidence, else the not-run line the CLI names. User actions only when product users must do or know something; CI, tests, tooling: "None" (or the template's empty value). No counts, lint, Ruff, guidelines, module names, environment problems (refused); a reviewer's detail: a closed linked comment. A `technical detail` or `user actions filled` line: fix it before the link. More: [results](references/results.md).

### Update (a section, a PR link, /pr-update)
One named section: apply it directly:

```sh
aihub pr update --pr 42 --section "Tests" --append-file add.md
```

Release/template fields, title level: `aihub pr fill --pr 42` (a value: `--set "Release level=major"`); never search the template.

Text in a file (PowerShell eats backticks); rewritten: `--replace-file s.md`; several sections: one `--body-file pr.md`. Evidence, feedback or linked results: first `aihub pr explain --pr 42`. Keep numbering, headings, prose and evidence links; only the PR's (or template's) headings.

### Watch (a PR link, "volg de build", /watch)
`aihub pipeline follow` (a link: `--pr 42`) until the checks finish; state, threads: `aihub work`, `aihub comments get`. Green, no threads: say so. Red: skill `pipeline`. New comments: skill `review`. "Laat het me weten", "hou het in de gaten": a background watch, [watch](references/watch.md). Never poll by hand; final state: one line per check.

### Evidence ("zet dit screenshot in de PR")
No path: ask for the image. Per image:

```sh
aihub evidence add --pr 42 --file shot.png --caption "<what it shows, in the team language>"
```

Report its section. Only synthetic, non-sensitive screens.

## What the CLI fills
Push, target, title (kept current on every update; one written by hand stays), story link, commits, empty sections, template fields; ids, the failing step's log; the image upload.

## If it fails
Login or team file problem: `aihub doctor`. Never invent links or ids, never guess a status; report what the CLI printed. Image refused: name the rule (type, 20 MB).

Rules: direct command, 0 questions (unproven criteria excepted). Local git with your own tools. Done is done: never end with a question.
