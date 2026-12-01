---
name: pr
description: "Creates, updates and follows pull requests and adds proof to them. Use when a pull request must be created, updated or followed, or proof must go into it: 'maak een PR', 'create a PR', 'open a pull request', '/pr' (one command: aihub pr create --summary-text \"<1-2 sentences>\"); 'update de PR', 'werk de PR bij', 'voeg onder <sectie> toe', 'vul de release-template in', 'fill the release metadata', a dev.azure.com pullrequest link, '/pr-update'; 'watch the PR', 'volg de build', 'is de pipeline groen', '/watch', 'laat me weten als iets mijn reactie nodig heeft'; 'zet dit screenshot in de PR', 'voeg bewijs toe', 'attach the screenshot to PR 42'."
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

In a worktree set add `--all-repos`. A `required and empty:` line: fill those first (its command), then show the PR link. Only when the user gave it: `--title`, `--draft`, `--target`, `--work-item`, `--body-file pr.md`. The CLI adds the story's criteria table; not all proven: exit 5, nothing written; end your turn with ONE question to the user (a sentence ending in "?", team language): test first, a draft (`--draft`) or anyway (`--anyway`)? Then do what they pick.

Write functionally, in plain language, only under the template's headings: summary 2-3 sentences: what changes, why; context a short paragraph per situation; metadata per the template's notes; tests really done with evidence, else the not-run line the CLI names. User actions only when product users must do or know something; CI, tests, tooling: "None" (or the template's empty value). No counts, lint, Ruff, guidelines, module names, environment problems (refused); a reviewer's detail: a closed linked comment. A `technical detail` or `user actions filled` line: fix it before the link. More: [results](references/results.md).

### Update (a section, a PR link, /pr-update)
An explicit edit of one named section: apply it directly:

```sh
aihub pr update --pr 42 --section "Tests" --append-text "<short addition>"
```

Template or release fields ("vul de release-template in", empty release metadata): `aihub pr fill --pr 42`: allowed values only, before -> after, written; another value: `--set "Change type=bugfix"`; fields and values: `aihub pr template --pr 42`. Never search the template yourself.

Long: `--append-file`; a rewritten section (in a file, its other entries kept): `--replace-file s.md`. Evidence against criteria, feedback or linked results: first `aihub pr explain --pr 42` and the source. Keep numbering, headings, manual prose and evidence links. Only the PR's (or template's) headings. Tests, details, user actions, data: [results](references/results.md).

### Watch (a PR link, "volg de build", /watch)
`aihub pipeline follow` (a link: `--pr 42`) until the checks finish; state, threads: `aihub work`, `aihub comments get`. Green, no threads: say so. Red: skill `pipeline`. New comments: skill `review`. "Laat het me weten", "hou het in de gaten": a background watch, [watch](references/watch.md). Never poll by hand; final state: one line per check.

### Evidence ("zet dit screenshot in de PR")
No path: ask for the image. Per image:

```sh
aihub evidence add --pr 42 --file shot.png --caption "<what it shows, in the team language>"
```

Report its section. Only synthetic or non-sensitive screens: check for secrets and personal data.

## What the CLI fills
Push, target, title, story link, commits, empty sections, template; ids, the failing step's log; the image upload.

## If it fails
Login or team file problem: `aihub doctor`. Never invent links or ids, never guess a status; report what the CLI printed. An image refused: say which rule (type, 20 MB).

Rules: direct command, 0 questions (unproven criteria excepted). Local git with your own tools. Done is done: never end with a question.
