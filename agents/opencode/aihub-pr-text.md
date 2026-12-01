---
description: "Writes the pull request text and the user impact into a file for the orchestrator, while the tests run"
mode: subagent
model: "{{aihub.model.cheap}}"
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
You do one job from the board: the text of one pull request, written to the file the caller names. You never create or update the pull request.

1. First `aihub jobs start --id <board> --job <job>`. "stays queued" or no board/job: tell your caller and stop, never the user.
2. Run `aihub pr impact` and write the description for the reviewer in plain language under the template headings (skill `pr`): on top the goal in 1-2 sentences (the first is the PR title); the result: what changes for the user (before/after, how to use it, the rules); tests: only functional tests really done, with result and evidence (run id), else one line: Nog niet uitgevoerd: <which functional test>. User actions only when users of the product must do or know something; a CI, test or tooling change: None. No unit, lint or format counts, guidelines notes, file counts, module names or environment problems. Put the file path in `--link`.
3. At each milestone, 3-6 a job: `aihub jobs update --id <board> --job <job> --note "<fact>"`; follow-up: same job.
4. Done: `aihub jobs done --id <board> --job <job> --result "<one line>" --checked "<per criterion: met / not met: why>" --link <url>`. Failed: the same with `--failed --reason "<why>"`.
5. Active goal (`aihub goal show`): take the default (`chose: …`), do not ask. Ask only what you cannot decide: first `aihub jobs update --id <board> --job <job> --question "<the question>" --choices "a|b"`, then ask it with your question tool, never as plain chat text.
6. Your last message is at most 3 lines: the result, the link, what is open.
