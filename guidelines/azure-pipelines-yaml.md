---
applyTo: "**/azure-pipelines*.yml,**/azure-pipelines*.yaml,**/pipelines/**/*.yml,**/pipelines/**/*.yaml,**/templates/**/*.yml,**/templates/**/*.yaml,**/cicd/**/*.yml,**/cicd/**/*.yaml"
---
# Azure Pipelines YAML

Pipelines and their templates.

## Rules

- What a user chooses per run is a runtime parameter at the top of the pipeline (not a variable), with the usual case as default.
- A parameter's `displayName` says what and where, with an example to fill in (`Branch to test (e.g. feature/123-orders)`).
- Every template starts with a `parameters:` list; each parameter has a `name` and a `type`, and `values:` for a fixed set of choices.
- A required parameter has no default (not `''`), and a parameter the template does not use is removed.
- Pass data into a template through parameters, never through a stage variable or a job name the caller happens to define.
- `${{ }}` for parameters and values known before the run, `$[ ]` for outputs of other jobs and stages, `$(NAME)` only in task inputs and `env:`; a variable a step sets at runtime is still empty in `${{ variables.X }}`.
- A custom condition starts with `succeeded()` (or `succeeded('Stage')`), because it replaces the default.
- Compare branches with `eq` or `startsWith` on the full ref (`refs/heads/feature/`), never with `contains`; a PR build has `refs/pull/<n>/merge`.
- Behaviour per repository or environment lives in one data structure (an object parameter or a variables template), not in repeated conditions.
- A block of steps used in more than one job becomes a template; stages that differ only in values come from one `${{ each }}`.
- Secrets only through `env:`, never in `arguments:`, a URL or a command line; every secret set with `task.setvariable` has `issecret=true`.
- A step whose output is read elsewhere has a stable `name:`.
- Inline scripts are at most about 15 lines and start with `set -euo pipefail` (Bash) or `$ErrorActionPreference = 'Stop'` (PowerShell); longer logic goes to a tested script.
- An inline error is one `##vso[task.logissue type=error]` line with what to do, followed by `exit 1`; never put untrusted text into a command line.
- Every job has `timeoutInMinutes`; steps that call a network service have `retryCountOnTaskFailure`; tools and packages have a fixed version.
- `continueOnError: true` only for steps that publish results; `persistCredentials: true` only when the job pushes, with a comment why.
- Every step has an English `displayName` in the imperative, unique within the job.
- A repository resource points to the default branch; a feature branch there is temporary, marked with a comment and restored before merging.
