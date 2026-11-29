# Pre-review: the findings file

Write the findings to the file `aihub review prepare` printed, as a numbered YAML list. Severity: blocker, major, minor or nit.
`line` is the new-file line number from the diff.

```yaml
- n: 1
  severity: major
  file: src/search.py
  line: 12
  text: "This loop skips the first item."
  suggestion: "Start at index 0."
```

Then post:

```sh
aihub review post --pr 42 --pick all
aihub review post --pr 42 --pick 1,3
```

Without `--pick` it only lists; a wrong number posts nothing. The CLI puts each thread on the right file and line with the
`[severity]` prefix and the suggestion.
