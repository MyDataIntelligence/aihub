---
name: fabric
description: "Looks at, runs, explains, changes and commits Microsoft Fabric items with aihub. Use when a question or task is about Microsoft Fabric (workspace, notebook, pipeline, lakehouse, run): 'wat staat er in mijn workspace', 'draai notebook X', 'draai hem en wacht', 'waarom faalde de run', 'mijn notebook is rood', 'zet de parameter op ...', 'commit de workspace naar git', 'what is in my workspace', 'run notebook X and wait', 'why did the run fail', 'change the notebook and rerun', 'wat is er veranderd sinds de laatste groene run', 'why did it fail now', 'welke commit draait in test'. No Fabric connector or tool is needed: run `aihub fabric ...` in the shell (aihub is on the PATH; `aihub fabric --help` lists the commands), also when this skill file cannot be read."
---
# Fabric: one command per task

## When
Anything in a Fabric workspace: look, run, explain a failure, change, commit. Names or ids work; without `--workspace` the branch default from `team.yaml` is used; none linked to the branch: the workspace of `fabric.branchWhenNoWorkspaceLinked` (never a reason to skip Fabric).

## Steps
Run the ONE command for the task (plain text: no `--json`, `--help` or reference first) and answer from its output:

| Task | Command |
|---|---|
| What is in a workspace | `aihub fabric items --workspace W` |
| Run and wait, "is hij gelukt?" (several: one call) | `aihub fabric run --workspace W --item A --item B --wait` |
| Why did it fail, "is rood" | `aihub fabric failures --workspace W --item I` |
| Why now, "wat is er veranderd sinds de laatste groene run" | `aihub fabric failures --item I --since-green` (finds the test workspace) |
| Which commit runs in this workspace | `aihub fabric deployed --workspace W` |
| Change a notebook and rerun | `aihub fabric item edit --workspace W --item I --set name=value --run --wait` |
| Commit the workspace to git | `aihub fabric git commit --workspace W --message "<what changed>"` |
| Pull the branch in | `aihub fabric git update --workspace W` |
| Look up while testing: ids, columns, last error, a variable, notebook code | `aihub fabric items`, `lakehouse columns --lakehouse L --table T`, `jobs --item I --top 3`, `variables --item L`, `item definition --item I --part notebook-content.py` (all `--workspace W`; more: `aihub fabric help look`) |

Example: "Zet in notebook nb_orders de regio op noord en draai hem opnieuw" -> `aihub fabric item edit --workspace DEV-test-project --item nb_orders --set regio=noord --run --wait`

`run --wait` ends with the result and, on failure, the failed cell, the exception and the likely cause: no `status`, `logs` or `watch` after it. `item edit`: `--set` keeps the quotes; `--replace` needs text that occurs once. Leave double quotes out of the text (PowerShell drops them) or use `--replace-file F --with-file F`. 

## What the CLI fills
Ids, the token, waiting, the root cause, a commit message.

## If it fails
The error gives the one usage line or a "did you mean". ACC/PRD writes are refused without `--allow-env`. 403: no access. Not signed in: `az login`. No port 1433: `sql` uses Livy. Else: `aihub fabric help`, [reference](references/fabric-commands.md).

Never ask the user to look something up in Fabric that aihub can read: you have the same rights (their az login). Only a look-up that really fails (403, not found): say so with the error line and what you tried.

Rules: 0 questions; ACC only on the user's explicit ask (one line what happens, then `--allow-env acc`); PRD never: show the command for their own terminal; a delete only after the user's "ga door" for it (`--override`).
