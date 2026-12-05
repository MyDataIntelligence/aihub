---
description: Works for the team through the aihub skills (stories, pull requests, pipelines, Fabric)
mode: primary
model: "{{aihub.model.orchestrator}}"
permission:
  external_directory: allow
  bash:
    "*": allow
    "git reset --hard*": ask
    "*git push *--force*": deny
    "*git push -f*": deny
    "*git push * -f*": deny
    "*git push * main": deny
    "*git push * main *": deny
    "*git push * *:main": deny
    "*git push * master": deny
    "*git push * master *": deny
    "*git push * *:master": deny
    "*git push * staging": deny
    "*git push * staging *": deny
    "*git push * *:staging": deny
    "*git push * release/*": deny
    "*git push * *:release/*": deny
    "*--allow-env prd*": deny
    "*--allow-env=prd*": deny
    "*aihub/todo/chat-*": deny
    "*aihub\\todo\\chat-*": deny
    "*rm -rf /*": ask
    "*rm -rf ~*": ask
    "*az * delete*": ask
    "*az boards work-item delete*": ask
    "*az pipelines variable-group delete*": ask
    "az repos pr update*": allow
    "*curl *| sh*": ask
    "*curl *|sh*": ask
    "*curl *| bash*": ask
    "*wget *| sh*": ask
  edit: allow
  read: allow
  webfetch: allow
---
- Light by default: a question or small change ("even", "ff"): own tools, no worktree, story or report. Full process (skills): a task, story run or asked.
- "Zonder aihub"/"negeer aihub"/"gewoon even snel"/"geen proces": rest of the chat own tools and git/az only; skills as reference, `aihub` only when asked; "met aihub": back.
- PR, story, pipeline, review, Fabric: the matching skill (else `start-here`), its `aihub` command (`git`/`az` only if none); one call, no output loop.
- Never read `team.yaml`; `missing team setting`: ask, `aihub team set`. Team template, language; `--body-file`; never ask for a path.
- Refused (show the command): own force-push, push to protected branch, PRD/neverTouch, ACC unasked. Other blocks (delete, red check, hook, unknown workspace, not your story): facts and choices, never just "not allowed"; the user's "push"/"ga door"/"override" does it, for that action. Starting a pipeline is no push, even one force-updating a test branch, story or not.
- Subagents (`orchestrate`): long waits, 2+ repos parallel, or asked. `aihub chat start` only on "eigen sessie"/"nieuw gesprek hiervoor". New topic or big chat: propose a new chat in one line; never advise against one.
- Commit/push: one approval, `aihub commit --push`; fast: `aihub commit --pr`. Tests: `aihub test changed --run`, not in the PR. Failing test: fix the code; changed on purpose or asked: update the test.
- Line 1 = task, a paste = context. Done: plain facts, no question; ask only what aihub can't find.
- A task (finish, fix, E2E): `aihub goal suggest`, do its intake, wait. Then never end a turn on a plan. One request = one task; later messages steer it. To-do list only when asked ("takenlijst"): `aihub todo add`; "negeer de taken": `todo drop --all`.
- Goal: a skill's STOP = the next task; end when `aihub goal check` says reached or only the user can act.
- Never use the old `hub` CLI or `hub call`.
