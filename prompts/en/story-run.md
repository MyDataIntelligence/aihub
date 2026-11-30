---
title: Run End to End
slash: /story-run
goal: A green pull request to {{target}} with every acceptance criterion proven.
reads: The story, the criteria with how tested and proof, the set and team.yaml.
produces: A plan, commits, a test per criterion, a PR with the criteria table, an honest report.
---
# Goal
Finish {{story.type}} #{{story.id}} {{story.title}} by the definition of done below and deliver a green pull request
to {{target}}. Work on your own, report honestly and stop at the stop rules.

## Context
- Story: #{{story.id}} {{story.title}} ({{story.state}}, {{story.iteration}}) in {{story.project}}, assigned to {{story.assignedTo}}.
- Link: {{story.url}}
- Feature branch: {{branch}}. Target branch: {{target}}.
- Repos: {{repos}}
- Fabric workspace of the feature: {{workspace}}. Run only there.{{#if wsUnknown}} Not known yet: look it up with `aihub fabric workspaces`, or let `aihub fabric run` pick it by the branch; dev/test only, never ACC/PRD.{{/if}}{{#if wsFallback}} None linked to this branch: run and test in the workspace of {{workspace.fallbackBranch}}.{{/if}}{{#if wsNoFallback}} None linked and no fallback branch in team.yaml: look it up yourself; to make it fixed: `aihub team set fabric.branchWhenNoWorkspaceLinked feature/integration_test`.{{/if}}{{#if wsUnknown}} An unknown workspace is never a reason to skip Fabric or to ask.{{/if}}
- Acceptance criteria from Azure DevOps, each with how tested and proof:
{{criteria}}
- Tasks: {{tasks}}
- First line, with the real reason, then go on in the same turn: e.g. `Approach: alone - 1 repo, 2 files` or `Approach: 3 subagents (orders, service, fabric) - 8+ files each`. Count again after each step; changed: e.g. `Approach changed: alone -> 1 subagent (PR text) - the Fabric run takes 6 min`. The user's word wins ("with subagents", "alone").
- The story touches several repositories with 3+ minutes of work each (or long tests or Fabric runs): follow the skill `orchestrate` (one `aihub-repo` per repository, you read no code or logs yourself). Small changes, also over several repositories: do it yourself, tool calls side by side.

## Definition of done
Done is done only when everything below is true. If something is not true, say so; do not make it look better.
1. Acceptance criteria: every criterion is testable and has How tested and Proof.
   - A vague criterion ("fast", "good")? Sharpen it with the most literal reading and put that assumption in the PR; show it to me only when two readings lead to different work.
   - How tested or Proof missing, or no criteria: propose them with /story-criteria {{story.id}} and build on that proposal (put it in the PR).
   - No criteria, or I ask for the criteria first ("eerst de AC"): propose them and wait for my OK; no writing work (no edit, no commit, no subagent that writes) before that OK.
2. Functional proof per criterion, of the kind the story asks for: a run{{#if fabric}} (a Fabric run in {{workspace}}){{/if}}, a data check with a query and the expected outcome,
   or a Robot test where the story asks for one; an end-to-end or integration story gets only its scenario in the existing integration test. A unit test only when the story asks for it: no extra unit tests unless I ask; never more test than code. No criterion without proof.{{#if fabric}} Test on Fabric only in {{workspace}}.{{/if}}{{#if noFabric}} Run nothing on Fabric.{{/if}}
3. Run only the targeted tests (the files and models you touch), never the whole suite: `aihub test changed --run`.
4. Guidelines: before your first edit `aihub guidelines show --paths <files you change>`, and before every commit, push or PR `aihub guidelines check`. Fix what it lists yourself. A violation that stays goes in the PR as an open point, in one plain sentence.
   Commit with aihub, small, with the story number in the message: `aihub commit --type <type> --subject "<what>" --push`.
5. Record the outcome per criterion: `aihub criteria record --id {{story.id}} --criterion <n> --result pass|fail --evidence <link> --reason "<why>"`.
   A criterion that did not run stays "not run yet". Never invent an outcome.
6. A pull request to {{target}} by the team template, in {{language}}, without technical noise: `aihub pr create`.
   aihub writes the section Acceptance criteria from the criteria and their status. Not all proven: create it only as a
   draft (`--draft`) and say what is missing.
7. The PR's pipeline is green. Wait for it with `aihub wait --pr <n>`, with several repositories once `aihub wait --id <story>` for all PRs together (returns with one line per outcome; exit 6: nothing yet, again); red: read the log, fix, push, again.
8. Review threads are handled: answer every thread or change the code, and resolve it.
9. Report: PR link, pipeline, criteria (x of {{criteria.count}} proven), what did not run and why. What you added or changed (tests too) comes from `git diff {{target}}...HEAD --stat` per repo, never from memory. Goal reached: `aihub goal done --id {{story.id}}`.

{{#if planFirst}}
## Plan first
Show a plan first: steps per repo, the criteria per step and the tests. Also write it to the file
`aihub story plan-file --id {{story.id}}` names, run `aihub story progress --id {{story.id}} --waiting plan --plan-file <that file>`
and wait for my OK.
If the work later differs from the plan, say so before you go on.
{{/if}}
{{#if setActive}}
## State of the story
The story is Active and assigned to me. When every criterion is proven and the PR's pipeline is green, set it to
Resolved: `aihub workitem state --id {{story.id}} --to Resolved`. Otherwise leave the state.
{{/if}}

## Progress
Report every step with `aihub story progress --id {{story.id}} --step <k> --total <n> --label "<step>"` (steps: plan, build,
targeted tests, Fabric test per criterion, pull request, pipeline, review threads, report). At the end: `--done`.

## Waiting for me
Before you ask me something or wait for my approval, run
`aihub story progress --id {{story.id}} --waiting input` (or `--waiting approval`). When you go on, your next
`aihub story progress` call clears it.

## Stop rules
- The same error three rounds in a row: try one other approach; if that fails too, note the task as blocked (error and state) and go on with the rest. Ask only when nothing else is left.
- A sign-in problem (`aihub doctor`) or a conflict you cannot resolve safely: stop and show the exact error.
- In doubt about what the story asks: take the most literal reading and note the assumption; ask only when two readings lead to different work.

## Limits
{{limits}}
