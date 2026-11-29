# Write and check a pipeline

A YAML pipeline, template, trigger, schedule, environment or variable group is created or changed, or you must understand one.

1. Look first: `aihub pipeline def show --pipeline <name>` and `aihub pipeline trigger show --pipeline <name>` (triggers,
   schedules, resources, parameters). Team conventions are under `pipelines:` in team.yaml (`validates`, `requiredTemplates`).
2. Edit the YAML in the repository. Patterns, conditions, templates and common errors: `azure-pipelines.md` (the other reference of this skill).
3. Check it before pushing, with Azure DevOps itself:

```sh
aihub pipeline validate --file ci/ci.yml          # exact errors, or the line count after template expansion
aihub pipeline expand --file ci/ci.yml            # the final YAML with templates resolved
```

4. A new pipeline: `aihub pipeline def create --name ci-<repo> --yaml ci/ci.yml`; let it use a stage or group:
   `aihub pipeline authorize --pipeline ci-<repo> --resource environment:dev`.
5. Push, then `aihub pipeline follow`. When red: `aihub pipeline timeline --run <id>` and `aihub pipeline tests --run <id>`
   (the red-run steps of the `pipeline` skill).

Example: "voeg een testjob toe" -> read `pipeline def show`, add the job with the team template,
`aihub pipeline validate --file ci/ci.yml`, commit, push, follow.

The CLI looks pipelines up by file, repository, branch and the team's required templates. Never ask the user for ids.
`validate` prints the server's line and column: fix that line, validate again. ACC and PRD environments, approvals and variable
groups are not changed by the CLI (`--allow-env` only when the developer asked).

Rules: validate before every push of YAML. Secrets only through variable groups or Key Vault, never in YAML.
