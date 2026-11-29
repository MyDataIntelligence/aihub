---
mode: agent
description: Commit the working changes
---
Run ONE command, nothing before it: `aihub commit --type <feat|fix|docs|test|chore|refactor> --subject "<what changed, in the team language>"`; add `--push` only when the input asks to push, `--all-repos` in a worktree set or for 'in alle repos'. No questions. A hook or another error stops it: load the `code` skill.
Input: ${input:args:optional type and remarks}
