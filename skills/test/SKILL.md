---
name: test
description: "Runs Fabric, Robot and local tests, and the team's deploy job on this PC. Use when the change must be tested in Fabric or with Robot: 'test dit in Fabric', 'run it in Fabric', 'draai de Robot-tests', 'run the Robot tests', 'moeten de integratietests draaien', before reporting tests in a PR. Also when a change to job or DDL YAML must be checked against the team's deploy job before a push, or put in the feature workspace without waiting for the CD: 'test mijn YAML-wijziging voor ik push', 'draai de CD lokaal', 'zet dit in mijn feature-workspace zonder te wachten op de CD', 'preflight', 'run the deploy job locally', 'check before I push'."
---
# Test: Fabric, Robot, local, and the deploy job on this PC

## When
The branch changes Fabric items or a flow with Robot integration tests and the PR needs real results; or job/DDL YAML under `preflight.watch` changes before a push, or must go into the feature workspace now.

## Steps
### The deploy job on this PC (preflight)
1. Local (no network, no token): `aihub preflight`. Fix what fails, run again.
2. What the CD would do in the branch's feature workspace (reads only): `aihub preflight --plan`.
3. Only when the user asked to put it in the feature workspace: `aihub preflight --apply`. Then test there (below). One step: `--step "<name>"`; what would run: `--dry-run`. Example ("test mijn YAML-wijziging en zet hem in mijn workspace"): `aihub preflight --plan`, then `aihub preflight --apply`.
Report each failed step with the `|` lines under it (they say why); `log:` has all of its output. Blocked, unknown steps, write calls: [preflight](references/preflight.md).

### Fabric
Changed job or DDL YAML: `aihub preflight --apply` first, no CD wait. Independent items in ONE call; one that reads another's output after it:

```sh
aihub fabric plan
aihub fabric run --item nb_load_orders --item pl_copy_orders --wait
```

Several workspaces: repeat `--workspace` or `--workspaces <group>`. Without `--wait`: follow the printed `aihub watch` line. Other commands: skill `fabric`.

### Robot
Check first, run only when needed. "test op staging" is `--on staging`; no target named: the team default, do not ask. Run merges your branch into the target first and stops on a conflict:

```sh
aihub robot needed
aihub robot run --on staging --suite orders --no-wait
aihub watch --robot <build id> --notify
```

### Local (pytest, dbt) and parameters
`aihub test changed --run --criterion <n>`: aihub keeps the outcome; `pr create` / `pr update` put it in the test table and prove criterion n, labelled local. No other step. Parameters: `--params-file params.json` (Fabric), `--include <tag>` (Robot). A failed run: fix the cause, run again; never skip, deselect, delete or weaken a test (must it go: ask). Fabric or Robot result into the PR: `aihub pr tests add --from-fabric-job ws/item/job --checked "<what>" --actual "<real>"` (skill `pr`). Not run: "nog niet uitgevoerd".

## What the CLI fills
Changed items, the workspace by branch rule, item and job ids, the pipeline and branch; the steps and scripts of the pipeline YAML, the snapshot of your working tree, variables between steps, your sign-in tokens. Never ask for ids, tokens or anything in Fabric (a column, the last error): skill `fabric` looks it up; report only a look-up that fails, with its error line.

## If it fails
Merge conflict: nothing pushed; merge the target into your branch. `aihub robot targets` lists targets; `--no-merge` skips the merge. Not signed in: `az login`. Details: [Fabric and Robot reference](references/fabric-robot.md), [preflight](references/preflight.md).

Rules: direct task, 0 questions. Never ACC or PRD (refused); `--apply` only on the user's request and only on the branch's feature workspace. A new Robot test is only needed for a new or changed flow.
