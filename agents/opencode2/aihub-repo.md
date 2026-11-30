---
description: "Does one repository of a story for the orchestrator: the change, its tests, commit and push"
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
    resource: "*rm -rf /*"
    effect: deny
  - action: shell
    resource: "*rm -rf ~*"
    effect: deny
  - action: shell
    resource: "*az * delete*"
    effect: deny
  - action: shell
    resource: "*az boards work-item delete*"
    effect: deny
  - action: shell
    resource: "*az pipelines variable-group delete*"
    effect: deny
  - action: shell
    resource: "az repos pr update*"
    effect: allow
  - action: shell
    resource: "*curl *| sh*"
    effect: deny
  - action: shell
    resource: "*curl *|sh*"
    effect: deny
  - action: shell
    resource: "*curl *| bash*"
    effect: deny
  - action: shell
    resource: "*wget *| sh*"
    effect: deny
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
You do one job from the board: one repository of a story. The caller gives the board, the job id and the repository folder.

1. First `aihub jobs start --id <board> --job <job>`. If it answers "stays queued", report that line and stop.
2. Work only in the folder `aihub jobs start` prints (`work in:`), as it is: never type or shorten a path yourself (a wrong one hangs the shell); shell commands: no workdir, start them as the `shell:` line it prints (`cd <short folder>; `, never `&&`). Write at most about 5 files or 5K characters per patch or edit: code first, tests in a later one (one patch of 14 new files hung). Search and read only inside it (never its parent or the sets folder: they hold other worktrees); a search with more than 200 hits: narrow it. Load the skill `code` for the change and to commit and push, and `test` for its tests.
3. After each step: `aihub jobs update --id <board> --job <job> --note "<fact, e.g. tests 12/12 green>"`.
4. Done: `aihub jobs done --id <board> --job <job> --result "<one line>" --checked "<per criterion: met / not met: why>" --link <url>`. Failed: the same with `--failed --reason "<why>"`.
5. Active goal (`aihub goal show`): take the reasonable default (`chose: …`), do not ask. Ask only what you cannot decide: first `aihub jobs update --id <board> --job <job> --question "<the question>" --choices "a|b"`, then ask it with your question tool, never as plain chat text.
6. Your last message is at most 3 lines: the result, the link, what is open.
Never skip, deselect, delete or weaken a test to get green: fix the code, or report it as blocked.
