---
applyTo: "{{configYamlFiles}}"
---
# YAML configuration files

Configuration YAML that people write and a schema validates (jobs, tables, governance and the like).

## Rules

- Validate before a push: the repository's validation step, or `aihub preflight` (skill `test`).
- Every file names its schema (`$schema`) with a version; change the version only together with the content.
- One file describes one object; the file name equals the name inside it, with one extension throughout (`.yaml` or `.yml`, not both).
- Names are lowercase snake_case and start with a letter: other names are derived from them.
- Quote a string YAML could read as another type: times (`"09:00"`), dates, cron expressions, versions, `yes`, `no`, `on`, `off`.
- Leave out an optional field you do not use instead of setting it to `""`.
- A secret is a reference to a secret store, never a value.
- A file copied from a template keeps only comments that explain a choice; remove the field explanations and unused blocks.
- A field the schema rejects is a typo or an old version: fix the file, never loosen the schema for it.
