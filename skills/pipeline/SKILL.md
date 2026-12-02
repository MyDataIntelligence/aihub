---
name: pipeline
description: "Diagnoses and fixes red pipeline runs and writes or checks pipeline YAML. Use when a build or pipeline failed: 'waarom is de pipeline rood', 'waarom faalt de build', '/fix <run url>', 'pipeline is rood', 'fix the build', 'de build faalt', 'tests falen in CI', 'waar zag ik deze fout eerder', a failed check on a pull request. Also when a pipeline must be written, changed, checked or understood: 'schrijf een pipeline', 'pas de YAML aan', 'waarom draait deze pipeline niet', 'valideer de pipeline', 'welke triggers heeft deze build'."
---
# Pipeline: diagnose and fix a red run, write YAML

## When
Explain, repair or monitor a failed run; write, change, check or understand pipeline YAML.

## Steps
### A red run ("pipeline is rood", /fix)
A red Fabric run in a CD-filled workspace after a deployment: first `aihub fabric failures --workspace W --since-green`.
1. Read the failing step: `aihub pipeline logs --failed` (the newest failed run of this branch; another run: `--run 123` or the link; Robot: `aihub robot logs --run 123`). Cause unclear: [diagnose](references/diagnose.md). A `known error` line names the fix from before. After your fix: `aihub errors learn`. Follow a wrapper failure to its child. For an explanation, quote the error line as the log prints it (with its code), say where it happened, and stop.
2. For a repair, inspect an existing working implementation. First the cheapest check that shows the error, before any new full run: an existing test, a temporary probe using the real helper, or one scenario. Match the failing input, runtime and identity. Reproduce the failure and rerun that check after the fix when feasible. Use a topic branch and PR for protected branches.
3. Commit the fix with `aihub commit --type fix --subject "handle empty input"`. Add `--push` when ready. Check whether the push already triggered the intended run. Before queuing an expensive run inspect `aihub pipeline run-again --run 123 --plan`: verify repositories, branch, revision, parameters and scope against the request. Record actual checked-out revisions from the run where available.
4. For example, after verifying the latest commit and the original parameters, run `aihub pipeline run-again --run 123 --commit latest`. For a requested replay of the same revision use `--commit same`. Retry transient infrastructure once without code changes.
5. After queuing a run or for "monitor until finished": opencode: once `aihub wait --run 124 --max 90m` (it goes to the background and reports the end), else `aihub wait --run 124` (exit 6: again); never short polls; then report outcome and evidence unasked.

### Write or check YAML ("pas de YAML aan")
Look first: `aihub pipeline def show --pipeline <name>`, `aihub pipeline trigger show --pipeline <name>`; team conventions under `pipelines:` in team.yaml. Edit the YAML, then validate before every push of YAML:

```sh
aihub pipeline validate --file ci/ci.yml
```

New pipelines, authorizing resources, expanding templates: [author](references/author.md); patterns and common errors: [azure-pipelines](references/azure-pipelines.md).

## What the CLI fills
Run context, log tail, queue result; pipeline lookup by file, repository, branch and the team's required templates. Never ask the user for ids.

Starting a pipeline is no push of yours, whatever its YAML runs, story or not; ACC/PRD stages stay refused.

## If it fails
After a timeout or stopped watcher, check run status and resume. `validate` prints the server's line and column: fix that line, validate again.

Rules: secrets only through variable groups or Key Vault, never in YAML. ACC and PRD environments, approvals and variable groups are not changed by the CLI (`--allow-env` only when the developer asked).
