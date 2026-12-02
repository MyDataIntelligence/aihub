# Guidelines and commits: details

## When
Before you change a file: once per task, the rules for the files you will change. After: `aihub commit` checks them on the
lines of the commit (the team's linters and the rules with a check); no separate check after each step.

## Example
"add a CSV export" -> `aihub todo start 1 --paths src/orders/export.py` (the rules come with it), write the code by them,
`aihub commit`. It stops on a violation: fix those lines, the same command again.

```sh
aihub guidelines show --paths src/orders/export.py,src/orders/export.sql
aihub guidelines check
```

The same files again in this session give one line (`--full` prints them again). `guidelines check`: the whole branch, when
the user asks or before a pull request of commits not made with `aihub commit`.

## Error handling, logging and reuse
`guidelines show` always ends with the team's rules for these. Follow them also when the task does not mention them: log
through the team logger (never `print()` in new code), every error message says what went wrong and what to change, and
extend an existing file or function before you add a new file. `aihub commit` and `guidelines check` list deviations as
notes: fix each one, or name it in your report with the reason.

`aihub guidelines lint`: the guidance files themselves (dead links, an `applyTo` that fits nothing, rules over several
lines); run it when the user changes them.

## What the CLI fills
Which rule files apply to which file, the changed lines of the branch, the target branch and the team's linters. Do not look
for them yourself.

## If the guidelines stop a commit, or guidelines check fails
- `not committed: ... guideline violation(s)`: fix the lines it names in this commit, then the same command again. The user
  says "commit toch" or "override": add `--skip-hooks guidelines`.
- `base ... not found`: run `git fetch`, or pass `--base <target branch>`.
- A linter is `skipped` (not installed): go on; say it in the report.
- A violation you cannot fix without breaking the story: leave it, and name it in the pull request under the open points, in
  one plain sentence (no linter output).

## A git hook stopped the commit
`not committed` or `not pushed: the ... hook stopped it`: the error names the failed check, its lines and the choices.
- Something in your own change (lint, format, a failing test): fix it and run the same command again, without asking.
- `failed on files outside this change`, a missing tool or a crash in the hook itself: do not fix other files; give that one
  line with the choice "toch pushen" (`--no-verify`).
- Otherwise give the user the choices in one line: fix it, `--skip-hooks <id>` or `--no-verify`. The user's "push toch",
  "sla de hook over", "override", "ga door" or `--no-verify` is enough: run it at once, never refuse it.
- `not pushed`: the commit is there; the same command again only pushes.
