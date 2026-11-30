---
applyTo: "**/*.robot,**/robot/**,{{integrationTestFiles}}"
---
# Integration tests (Robot and end-to-end)

Tests that create real resources, run a deployed chain and validate it. Running a suite and reading its results is in the aihub skill `test`.

## Rules

- Use the narrowest existing route and scenario type; a variant is a configured sibling scenario, never a new type or an `if scenario_id == ...` branch.
- A passed pipeline is not enough when content, schema, ordering or history is part of the contract: assert on those.
- Scenario IDs are unique; dependencies between scenarios only when they are functional, never to share a deployment.
- Never hard-code a branch, environment, pipeline or workspace: use the runtime context and variables.
- A change for a test never changes a shared template other pipelines use; agree on it with its owners first.
- Starting the suite locally keeps working next to the pipeline run.
- Every test-created item, table, path and checkpoint contains the run ID; a resource that cannot contain it registers its exact cleanup identity.
- Record the start time just before the trigger, accept only runs started after it, and lock onto the exact run ID once found.
- Set the find, run and poll timeouts separately, for the whole chain (push, deployment, discovery, run, assertions).
- No sleep as the main synchronisation; poll for the state you need.
- Fixtures are small and deterministic, with the relevant keys, timestamps, nulls and types; never production or personal data.
- Cleanup is part of the contract: idempotent, run after success, failure and partial preparation, deleting only what the run registered; an already absent resource counts as cleaned; a failed cleanup fails visibly without hiding the original failure.
- Reusable logic lives in a library module; test suites and notebooks stay thin; generic logic never branches on a scenario ID.
- Every scenario writes enough evidence (JSON) to reconstruct the run without rerunning it; never tokens, secrets or credentials.
- On a failure, write an error artifact before re-raising; logging or artifact errors never replace the original exception.
- Log lines of parallel work carry the scenario, pipeline, run ID and status; log state changes and progress, not every poll.
