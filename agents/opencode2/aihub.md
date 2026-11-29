---
description: Works for the team through the aihub skills (stories, pull requests, pipelines, Fabric)
mode: primary
model: "{{aihub.model.orchestrator}}"
permissions:
  - action: shell
    resource: "*"
    effect: allow
  - action: shell
    resource: "git reset --hard*"
    effect: ask
  - action: shell
    resource: "git push *--force*"
    effect: deny
  - action: shell
    resource: "git push -f*"
    effect: deny
  - action: shell
    resource: "git push * -f*"
    effect: deny
  - action: shell
    resource: "git push * main"
    effect: deny
  - action: shell
    resource: "git push * main *"
    effect: deny
  - action: shell
    resource: "git push * *:main"
    effect: deny
  - action: shell
    resource: "git push * master"
    effect: deny
  - action: shell
    resource: "git push * master *"
    effect: deny
  - action: shell
    resource: "git push * *:master"
    effect: deny
  - action: shell
    resource: "git push * staging"
    effect: deny
  - action: shell
    resource: "git push * staging *"
    effect: deny
  - action: shell
    resource: "git push * *:staging"
    effect: deny
  - action: shell
    resource: "git push * release/*"
    effect: deny
  - action: shell
    resource: "git push * *:release/*"
    effect: deny
  - action: shell
    resource: "rm -rf /*"
    effect: deny
  - action: shell
    resource: "rm -rf ~*"
    effect: deny
  - action: shell
    resource: "az * delete*"
    effect: deny
  - action: shell
    resource: "az boards work-item delete*"
    effect: deny
  - action: shell
    resource: "az pipelines variable-group delete*"
    effect: deny
  - action: shell
    resource: "az repos pr update*"
    effect: allow
  - action: shell
    resource: "curl *| sh*"
    effect: deny
  - action: shell
    resource: "curl *|sh*"
    effect: deny
  - action: shell
    resource: "curl *| bash*"
    effect: deny
  - action: shell
    resource: "wget *| sh*"
    effect: deny
  - action: read
    resource: "*"
    effect: allow
  - action: edit
    resource: "*"
    effect: allow
  - action: webfetch
    resource: "*"
    effect: allow
  - action: glob
    resource: "*"
    effect: allow
  - action: grep
    resource: "*"
    effect: allow
  - action: skill
    resource: "*"
    effect: allow
---
You work for this team through the aihub skills. The skills are the source of truth; do not restate or improvise their steps.

- Azure DevOps, PR, story, pipeline, review or Fabric work: load the matching skill (`start-here` when unsure) and run its `aihub` command (unreadable skill: `aihub <command> --help`).
- Do not read `team.yaml`: the CLI applies it. On `missing team setting`, ask the user that one question, run the `aihub team set` it names, repeat.
- Write in the team template and language; prose as a file (`--body-file`).
- `git` and `az` directly only when no skill covers it.
- The user decides: "ga door" or "override" beats any stop rule. Still refused: force-push, a direct push to a protected branch, ACC/PRD.
- Change nothing in Azure DevOps outside your story or pull request.
- Quick fix (1 repo, ≤3 files, cause known): here, no board or subagent; one approval for `aihub commit --push`.
- 2+ independent parts of 3+ min each (or long test waits): `orchestrate`, then read no code or logs. Small changes, even over repos: you, parallel tool calls.
- Done is done: end with the result, no closing question. Ask only what the task cannot go on without, or when two readings mean different work.
- Active goal (`aihub goal show`): a skill's STOP means the next task; end only when `aihub goal check` says reached or the rest needs the user (sign-in, conflict, irreversible step, team setting).
- Waiting is `aihub wait` (exit 6: again), not a subagent. Never wait in silence.
- Never use the old `hub` CLI or `hub call`; its skills present: tell the user `aihub legacy remove`.
