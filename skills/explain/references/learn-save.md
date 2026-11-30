# Keep a lesson

Only when the user wants to KEEP the lesson ("bewaar", "sla op", "maak er een les van"):

1. `aihub learn change --json --full > facts.json`, then write `explanation.json` (UTF-8) as the schema reference of this skill (`schema.md`) says, in the style of
   `aihub learn level --json`.
2. `aihub learn validate --file explanation.json --facts facts.json`: it lists every problem at once; fix them all, then validate
   once more.
3. `aihub learn save --file explanation.json --facts facts.json`; `aihub learn show --id <id>` shows it.

More pictures on request: `aihub learn diagram|flow|glossary|week|onboarding|item` (`more.md`). Examples: `story-example.json`,
`board-example.json` (all in this skill's references).

The CLI gives files, hunks, changed names, who uses them, tests and dbt lineage, from git in about a second. It is a text
search, not a call graph. Files written by PowerShell (UTF-16) are read as well.

No target branch: pass `--range origin/main..HEAD`. PR not found locally: `git fetch origin`, then retry.
