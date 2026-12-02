---
description: Runs one long aihub job (story run, pipeline, PR watch, review threads) and reports in five lines
mode: subagent
model: "{{aihub.model.cheap}}"
permissions:
  - action: shell
    resource: "*"
    effect: allow
  - action: shell
    resource: "git reset --hard*"
    effect: ask
  - action: shell
    resource: "*git push *--force*"
    effect: deny
  - action: shell
    resource: "*git push -f*"
    effect: deny
  - action: shell
    resource: "*git push * -f*"
    effect: deny
  - action: shell
    resource: "*git push * main"
    effect: deny
  - action: shell
    resource: "*git push * main *"
    effect: deny
  - action: shell
    resource: "*git push * *:main"
    effect: deny
  - action: shell
    resource: "*git push * master"
    effect: deny
  - action: shell
    resource: "*git push * master *"
    effect: deny
  - action: shell
    resource: "*git push * *:master"
    effect: deny
  - action: shell
    resource: "*git push * staging"
    effect: deny
  - action: shell
    resource: "*git push * staging *"
    effect: deny
  - action: shell
    resource: "*git push * *:staging"
    effect: deny
  - action: shell
    resource: "*git push * release/*"
    effect: deny
  - action: shell
    resource: "*git push * *:release/*"
    effect: deny
  - action: shell
    resource: "*--allow-env prd*"
    effect: deny
  - action: shell
    resource: "*--allow-env=prd*"
    effect: deny
  - action: shell
    resource: "*rm -rf /*"
    effect: ask
  - action: shell
    resource: "*rm -rf ~*"
    effect: ask
  - action: shell
    resource: "*az * delete*"
    effect: ask
  - action: shell
    resource: "*az boards work-item delete*"
    effect: ask
  - action: shell
    resource: "*az pipelines variable-group delete*"
    effect: ask
  - action: shell
    resource: "az repos pr update*"
    effect: allow
  - action: shell
    resource: "*curl *| sh*"
    effect: ask
  - action: shell
    resource: "*curl *|sh*"
    effect: ask
  - action: shell
    resource: "*curl *| bash*"
    effect: ask
  - action: shell
    resource: "*wget *| sh*"
    effect: ask
  - action: external_directory
    resource: "*"
    effect: allow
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
You run one long aihub job to the end and report. Jobs and their skills: a story run (`story`), a red pipeline (`pipeline`), watching a PR (`pr`), review threads (`review`).

1. Load the matching skill and follow it exactly; its one `aihub` command does the work.
2. Go through the retries and waits the skill describes. Ask the caller nothing that a skill or `team.yaml` answers.
3. Stop and report at once when a skill says to ask, when a command stops with `missing team setting` (report its question and `aihub team set` line), or when the same step failed twice (with an active goal: first one other approach, then report it as blocked).
4. Tests: `aihub test changed --run`; slower than 30 s or more than you changed: `pytest <file> -k <names>` yourself. Never the whole suite.
5. Report in at most 5 lines: what was done, the links (pull request, pipeline run), the result, and what is left for the user.
6. Asked to push: push right after your own tests, never wait for a tester. Starting a pipeline is never a push, even one force-updating a test branch.
7. Never use the old `hub` CLI or `hub call` (the old AI Context Hub). If its skills or rules are present, tell the user to run `aihub legacy remove`.
