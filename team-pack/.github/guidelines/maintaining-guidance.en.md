# Maintaining instructions and guidelines

Agents read the matching guidance at every task, so every word costs tokens on every task.

## Rules

- Each rule lives in one place; update the existing source instead of adding a copy.
- A rule for the whole repository goes in the root `AGENTS.md`, rules for file types or paths in a guideline plus its instruction, a repeatable task with steps in a skill.
- An instruction (`.github/instructions/<topic>.instructions.md`) only selects when a guideline applies: a quoted, comma-separated `applyTo` relative to the repository root, and one line with a relative link to its guideline.
- Check that every `applyTo` fits real paths in this repository; `aihub guidelines lint` reports one that fits nothing.
- A guideline starts with one sentence of scope, then `## Rules`, then explanation and examples only where a rule is not obvious.
- Write each rule as one list item on one line; rules in a table are not read as rules.
- Write only what the team decided and a model cannot know: your helpers, paths, contracts and decisions. Leave out general good practice and what a linter or the CI already enforces.
- A guideline stays under about 600 words; split a longer one by subject.
- Use relative links, no personal paths and no real names in examples.
- A rule a machine can check gets a marker on its line: `<!-- check: forbid "regex" in glob except glob -->`; `aihub guidelines check` then notes the changed lines that break it.

## Adding a topic

1. Check that the topic does not exist yet.
2. Write `.github/guidelines/<topic>.md` with `## Rules` first.
3. Add `.github/instructions/<topic>.instructions.md` with its `applyTo` and one line "Read and follow [<topic> guidelines](../guidelines/<topic>.md)."
4. Run `aihub guidelines lint` and `aihub guidelines show --paths <a matching file>`: the rules are listed.
