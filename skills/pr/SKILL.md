---
name: pr
description: "Creates, updates and follows pull requests and adds proof to them. Use when a pull request must be created, updated or followed, or proof must go into it: 'maak een PR', 'create a PR', 'open a pull request', '/pr' (one command: aihub pr create --summary-text \"<1-2 sentences>\"); 'update de PR', 'werk de PR bij', 'voeg onder <sectie> toe', a dev.azure.com pullrequest link, '/pr-update'; 'watch the PR', 'volg de build', 'is de pipeline groen', '/watch', 'laat me weten als iets mijn reactie nodig heeft'; 'zet dit screenshot in de PR', 'voeg bewijs toe', 'attach the screenshot to PR 42'."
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

In a worktree set add `--all-repos`. Show the PR link. Only when the user gave it: `--title`, `--draft`, `--target`, `--work-item`, `--body-file pr.md`. The CLI adds the story's criteria table; not all proven: exit 5, nothing written; end your turn with ONE question to the user (a sentence ending in "?", team language): test first, a draft (`--draft`) or anyway (`--anyway`)? Then do what they pick.

Write short, for the reviewer, only under the template's headings: what, why, what users must do. No unit-test counts, environment problems or coordination (refused). Test results, data before/after, dbt and the actions for users: [results](references/results.md).

### Update (a section, a PR link, /pr-update)
An explicit edit of one named section: apply it directly:

```sh
aihub pr update --pr 42 --section "Tests" --append-text "<short addition>"
```

Long: `--append-file`; a rewritten section (in a file, its other entries kept): `--replace-file s.md`. Evidence against criteria, feedback or linked results: first `aihub pr explain --pr 42` and the source. Keep numbering, headings, manual prose and evidence links. Only the PR's (or template's) headings: others are left out with a warning. A test section: only functional tests really done, with their outcome, or "Not run yet."; never unit-test counts, environment problems, runs without an outcome or coordination (refused). Tests, details, user actions, data: [results](references/results.md).

### Watch (a PR link, "volg de build", /watch)
`aihub pipeline follow` (a link: `--pr 42`) until the checks finish; state, failed stage, threads: `aihub work` (all my PRs), `aihub comments get`. Green, no threads: say so. Red: skill `pipeline`. New comments: skill `review`. "Laat het me weten", "hou het in de gaten": a background watch, [watch](references/watch.md). Never poll by hand; final state: one line per check.

### Evidence ("zet dit screenshot in de PR")
Ask for the image only without a path (the user or your screenshot tool captures it). Per image:

```sh
aihub evidence add --pr 42 --file shot.png --caption "<what it shows, in the team language>"
```

Report its section. Only synthetic or non-sensitive screens: check for secrets and personal data first.

## What the CLI fills
Push, target, title, story link, commits, empty sections, template (repo and `team.yaml`); the PR's sections; branch, PR and build ids, the failing step's log; the image upload and its link.

## If it fails
Login or team file problem: `aihub doctor`. Never invent links or ids, never guess a status; report what the CLI printed. An image: png, jpg, gif, webp or bmp up to 20 MB; say which rule failed.

Rules: direct command, 0 questions (unproven criteria excepted). Local git with your own tools. Done is done: never end with a question.
