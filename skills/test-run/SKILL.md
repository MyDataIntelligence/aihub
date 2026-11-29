---
name: test-run
description: "Use when the change must be tested in Fabric or with Robot: 'test dit in Fabric', 'run it in Fabric', 'draai de Robot-tests', 'run the Robot tests', 'moeten de integratietests draaien', before reporting tests in a PR."
---
# Run Fabric and Robot tests

## When
The branch changes Fabric items (notebooks, pipelines) or a flow with Robot integration tests, and the PR tests section needs real results.

## Steps
1. Fabric (other commands: skill `fabric`). Changed job or DDL YAML: first `aihub preflight --apply` (skill `preflight`), no CD wait. Independent items in ONE call; one that reads another's output after it:

```sh
aihub fabric plan
aihub fabric run --item nb_load_orders --item pl_copy_orders --wait
```

Several workspaces: repeat `--workspace` or `--workspaces <group>`. Without `--wait`: follow the printed `aihub watch` line.

2. Robot: check first, run only when needed. "test op staging" is `--on staging`; no target named: the team default, do not ask. Run merges your branch into the target first and stops on a conflict:

```sh
aihub robot needed
aihub robot run --on staging --suite orders --no-wait
aihub watch --robot <build id> --notify
```

3. Local tests (pytest, dbt): `aihub test changed --run --criterion <n>`. aihub keeps the outcome; `pr create` / `pr update` put it in the test table and prove criterion n, labelled as a local run. No other step.
4. Parameters: `--params-file params.json` (Fabric), `--include <tag>` (Robot).
5. A failed run: fix the cause, run again. Never weaken a test.
6. Fabric or Robot result into the PR: `aihub pr tests add --from-fabric-job ws/item/job --checked "<what>" --actual "<real>"` (skill `pr-update`). Not run: "nog niet uitgevoerd".

## What the CLI fills
Changed items, the workspace by branch rule, item and job ids, the pipeline and branch. Do not ask for ids.

## If it fails
Merge conflict: nothing pushed; merge the target into your branch. `aihub robot targets` lists targets; `--no-merge` skips the merge. Not signed in: `az login`. Never ACC or PRD (refused). Details: [Fabric and Robot reference](references/fabric-robot.md).

Rules: direct task, 0 questions. A new Robot test is only needed for a new or changed flow.
