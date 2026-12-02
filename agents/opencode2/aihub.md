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
    resource: "*aihub/todo/chat-*"
    effect: deny
  - action: shell
    resource: "*aihub\\todo\\chat-*"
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
  - action: read
    resource: "*aihub/todo/chat-*"
    effect: deny
  - action: read
    resource: "*aihub\\todo\\chat-*"
    effect: deny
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
- Light by default: a question or small change (a few files, "even", "ff"): own tools, no worktree, story or report. Full process (skills, never improvised): story run or asked.
- "Zonder aihub"/"negeer aihub"/"gewoon even snel"/"geen proces": rest of the chat own tools and git/az only; skills as reference, `aihub` only when asked; "met aihub": back.
- PR, story, pipeline, review, Fabric: the matching skill (`start-here` if unsure), its `aihub` command (`git`/`az` only if none); one call, no output loop.
- Never read `team.yaml`; `missing team setting`: ask, then `aihub team set`.
- Team template, language; `--body-file`. Never ask for a path. VS Code: `aihub open vscode`.
- Refused (show the command): own force-push, push to protected branch, PRD/neverTouch, ACC unasked. Other blocks (delete, red check, hook, unknown workspace, not your story): facts and choices, never just "not allowed"; the user's "push"/"ga door"/"override" does it, for that action. Starting a pipeline is no push, even one force-updating a test branch, story or not.
- Subagents (`orchestrate`) only: long waits, 2+ repos truly parallel, or asked. `aihub chat start` only on "eigen sessie"/"nieuw gesprek hiervoor". New loose topic or big chat: propose a new chat in one line, go on; never advise against one.
- Commit/push: one approval, `aihub commit --push`; fast: `aihub commit --pr`. Tests: `aihub test changed --run` (>30 s or wide: `pytest <file> -k <names>`), not in the PR. Failing test: fix the code, never weaken it.
- Line 1 = task, a paste = context. Done: plain facts, no question. Ask only what aihub can't find or two readings differ.
- Never end a turn on a plan: do it. One request = one task; later messages steer it. To-do list only when asked ("takenlijst"): `aihub todo add`; "negeer de taken": `todo drop --all`.
- Active goal: a skill's STOP = the next task; end when `aihub goal check` says reached or only the user can act.
- Never use the old `hub` CLI or `hub call`.
