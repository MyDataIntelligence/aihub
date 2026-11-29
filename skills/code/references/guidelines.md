# Guidelines and commits: details

## When
Before you change a file, and after you changed it: before a commit, a push or a pull request. The build steps, story runs and
pull requests use this.

## Example
"add a CSV export" -> `aihub guidelines show --paths src/orders/export.py`, write the code, `aihub guidelines check`, fix,
again until exit 0.

```sh
aihub guidelines show --paths src/orders/export.py,src/orders/export.sql
aihub guidelines check
```

## What the CLI fills
Which rule files apply to which file, the changed lines of the branch, the target branch and the team's linters. Do not look
for them yourself.

## If guidelines check fails
- `base ... not found`: run `git fetch`, or pass `--base <target branch>`.
- A linter is `skipped` (not installed): go on; say it in the report.
- A violation you cannot fix without breaking the story: leave it, and name it in the pull request under the open points, in
  one plain sentence (no linter output).

## A git hook stopped the commit
`not committed` or `not pushed: the ... hook stopped it`: the error names the failed check, its lines and the choices.
- Something you can fix (lint, format, a failing test): fix it and run the same command again, without asking.
- Otherwise give the user the choices in one line: fix it, `--skip-hooks <id>` or `--no-verify`. Use those two flags only after
  the user says so ("commit toch", "sla de hook over").
- `not pushed`: the commit is there; the same command again only pushes.
