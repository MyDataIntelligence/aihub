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
- Subagents only for long waits side by side (pipelines, runs), for two or more repositories that can really go on at the same time, or when I ask for them: then follow the skill `orchestrate` (one `aihub-repo` per repository, you read no code or logs yourself). Otherwise do it yourself, also small changes over several repositories, tool calls side by side. Say the approach in one line when you start subagents or when it changes, not above every answer.

## Steps
Do the steps in order; after the intake without asking; the final report has the outcome per step. A step that asks nothing here is skipped with the reason. What I ask on the way steers the running work. Only when I asked for a to-do list in this chat are the steps on it (`aihub todo done <n> --note "<result>"`).
- [ ] Read the story and its criteria | every criterion is testable, with How tested and Proof
- [ ] Intake, one message | `aihub goal suggest --id {{story.id}}` and the intake it prints: **What will happen**, at most 3 questions with a proposal, the goal with its `/goal` line for me; after my "yes" its `aihub goal set` line and go on ("direct": no questions)
- [ ] Branch and worktree | `aihub story start --id {{story.id}}`: branch linked to the story
- [ ] Build | `aihub guidelines show --paths <files you change>`: the rules first, code by them from the start
- [ ] Run the existing targeted tests | `aihub test changed --run` green; no new unit tests
- [ ] Commit and push | `aihub commit --type <type> --subject "<what>" --push`
- [ ] Draft pull request at once, team template filled in | `aihub pr create --draft` (in a set `--all-repos`: every PR at once): the link; its pipeline runs while you prove the criteria
{{criteria.steps}}
- [ ] Pull request ready | every criterion proven in the PR (`aihub pr tests add`), then `aihub pr update --draft false`
- [ ] Pipeline of the PR | `aihub wait --pr <n>` green
- [ ] Review threads | `aihub comments get`: every thread answered and resolved
- [ ] Final report | what was done and what is proven

## Definition of done
Done is done only when everything below is true. If something is not true, say so; do not make it look better.
1. Acceptance criteria: they are there, with How tested and Proof: nothing to agree on.
   - A vague criterion ("fast", "good")? Sharpen it with the most literal reading and put that assumption in the PR; show it to me only when two readings lead to different work.
   - How tested or Proof missing: propose them with /story-criteria {{story.id}} and build on that proposal (put it in the PR).
   - No criteria, or I ask for the criteria first ("eerst de AC"): propose them and wait for my OK; no writing work (no edit, no commit, no subagent that writes) before that OK.
2. Functional proof per criterion, of the kind the story asks for: a run{{#if fabric}} (a Fabric run in {{workspace}}){{/if}}, a pipeline run, a data check with a query and the expected outcome,
   or a Robot test where the story asks for one; an end-to-end or integration story gets only its scenario in the existing integration test. A unit test only when the story asks for it: no extra unit tests unless I ask; never more test than code. No criterion without proof.{{#if fabric}} Test on Fabric only in {{workspace}}.{{/if}}{{#if noFabric}} Run nothing on Fabric.{{/if}}
   An error in a run: a line `known fix:` with it comes first; else `aihub errors search "<error line>"`.
3. Only the targeted tests (the files and models you touch), never the whole suite.
4. Guidelines: once, before writing, with `aihub guidelines show --paths <files>`; no `guidelines check` after each step: `aihub commit` checks them on its own lines. It stops on a violation: fix it and commit again. A violation that stays goes in the PR as an open point, in one plain sentence.
   Commit with aihub, small, with the story number in the message; a push is a push, without a question.
5. Record the outcome per criterion: `aihub criteria record --id {{story.id}} --criterion <n> --result pass|fail --evidence <link> --reason "<why>"`.
   A criterion that did not run stays "not run yet". Never invent an outcome.
6. A pull request to {{target}} by the team template, in {{language}}, described functionally and without technical noise.
   aihub writes the title and the section Acceptance criteria (from the criteria and their status). Not all proven: create it only as a
   draft (`--draft`) and say what is missing.
7. The PR's pipeline is green. One `aihub wait` at a time, no loop of your own (several repositories: `aihub wait --id {{story.id}}`; exit 6: still running, do the review threads meanwhile and wait again); red: read the log, fix, push, again.
8. Report: PR link, pipeline, criteria (x of {{criteria.count}} proven), what did not run and why. What you added or changed (tests too) comes from `git diff {{target}}...HEAD --stat` per repo, never from memory. Goal reached: `aihub goal done --id {{story.id}}`.
9. aihub says the chat is big: `aihub handoff --new-chat --id {{story.id}}` and give me its line.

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
