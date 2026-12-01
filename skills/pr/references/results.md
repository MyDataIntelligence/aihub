# Results in the pull request

Every result goes into the PR through the CLI, not only into the chat.

## Tests
- Unit tests and lint (pytest, ruff, vitest, mypy, YAML checks) never go in the PR: the test table holds only functional tests the team really did, with evidence; none yet: "Nog niet uitgevoerd: <which functional test>" (pr create/update name it). Never counts of tests, lint, format or files, Ruff, guidelines notes or module names, also not in Context or a note. `pr tests add` refuses a unit or lint row unless the user asks (`--unit`).
- Per test what was checked and the REAL outcome (rows before/after, values, deviations), never only "passed + link":

```sh
aihub pr tests add --from-fabric-job ws/item/job --checked "<what>" --expected "<should>" --actual "<real>" --details-file q.md
aihub pr tests add --from-run 123 --checked "<what>" --expected "<should>" --actual "<real numbers or values>" --details-file q.md
```

  Or `--link <url> --name <test>`. `q.md`: the query and its outcome (a closed comment linked from the row).
- A detail: `aihub pr comment --title "<what>" --body-file d.md --closed --link-section "<test heading>"`.

## Data and dbt
- Data before/after: `aihub pr data-diff --write`; with `dataChecks`, after a data-changing push.
- dbt: `aihub dbt impact --write`.

## Actions for the platform's users
From `aihub pr impact`: per action their files, field old -> new and how to check, e.g.
"- jobs/x.yaml: rename target_table -> destination.table; check: make validate-jobs".

## Template rules
- A branch template's block ("Release metadata") stays last: fill its lines, never empty them. Follow the notes the template gives per field.
- User actions, user impact that asks something of users, communication to users: only when the users of the product notice something or must act. A change only developers notice (CI/CD, tests, tooling): "None" (or the template's empty value); developer steps go in the result or a closed comment. `pr create`/`pr update` say it when user actions are filled while only CI, test or tooling files changed.
- A well filled description (shape): summary in 2-3 sentences, what changes functionally and why; context with a short paragraph per situation (what happens when two runs start, when a step is skipped and when not, what a developer sees locally), branch and pipeline names in `code`; release metadata: change type, a one-sentence release summary, the impact in behaviour, "Required user actions: None" for a technical change; tests: "Nog niet uitgevoerd: <the functional test, e.g. an integration run on the feature branch with two runs at once>" until it ran.
- `--as-is` (skip the checks on the text) only when requested.

## Evidence
`aihub evidence add` uploads the image as a PR attachment and appends a markdown image link to the screenshots/evidence section
of the description (else the tests section, else a new Evidence section). Existing text stays.
