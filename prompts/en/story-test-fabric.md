---
title: Test on Fabric
slash: /story-test-fabric
goal: Proof per criterion that the feature works, with a link to the proof.
reads: The criteria with how tested and proof; the feature workspace from team.yaml.
produces: A table criterion, how tested, outcome, link; the test status on the story.
---
# Test on Fabric
Test story #{{story.id}} per criterion in the workspace of the feature branch.

## Read
- the story's criteria with "How tested" and "Proof":
{{criteria}}
- the workspace of the feature branch: {{workspace}}

## Do
1. Find the workspace: {{workspace}}.{{#if wsUnknown}} Not known yet: `aihub fabric workspaces`, or let `aihub fabric run` pick it by the branch; dev/test only, never ACC/PRD.{{/if}}{{#if wsFallback}} None linked to this branch: run and test in the workspace of {{workspace.fallbackBranch}}.{{/if}}{{#if wsNoFallback}} None linked and no fallback branch in team.yaml: look it up yourself; to make it fixed: `aihub team set fabric.branchWhenNoWorkspaceLinked feature/integration_test`.{{/if}}{{#if wsUnknown}} An unknown workspace is never a reason to skip Fabric or to ask.{{/if}} It does not exist: stop and say so.
2. Sync the branch {{branch}} and run what "How tested" names (`aihub fabric run`, `aihub fabric sql`): independent items in one `aihub fabric run --item A --item B --wait`, only a step that needs another's result after it. After a copy aihub refreshes the SQL endpoint itself: no refresh notebook.
3. Run the check per criterion: a query with the expected outcome, or the run.
4. Record per criterion: `aihub criteria record --id {{story.id}} --criterion <n> --result pass|fail --evidence <link> --reason "<outcome>"`.

## Deliver
A table: criterion, how tested, outcome, link. Every criterion gets an outcome; write "not run yet" when something did not
run. `aihub criteria status --id {{story.id}}` shows the state.

## Limits
{{limits}}
