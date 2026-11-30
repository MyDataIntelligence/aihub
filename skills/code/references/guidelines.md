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

## Error handling, logging and reuse
`guidelines show` always ends with the team's rules for these. Follow them also when the task does not mention them: log
through the team logger (never `print()` in new code), every error message says what went wrong and what to change, and
extend an existing file or function before you add a new file. `guidelines check` lists deviations as notes: fix each one, or
name it in your report with the reason.

Personal guidelines (a folder outside the repository, in the user's aihub settings) come along with `guidelines show` and `check` by themselves; the user takes a package in with `aihub guidelines import <folder|zip>`.

`aihub guidelines lint`: the guidance files themselves (dead links, an `applyTo` that fits nothing, rules over several
lines); run it when the user changes them.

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
