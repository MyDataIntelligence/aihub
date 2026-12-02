---
name: review
description: "Processes the review threads of your pull request, or pre-reviews someone else's. Use when review comments on your own pull request must be handled: 'verwerk de comments', 'verwerk de review', 'process the review', 'reageer op de review', '/review', open threads on a pull request; or when someone else's pull request must be reviewed: 'review PR 42', 'bekijk deze PR', 'beoordeel PR 42', a dev.azure.com pullrequest link plus 'review', '/review-pr', 'pre-review'."
---
# Review: your threads, someone else's PR

## When
Open reviewer threads on your own PR, or a pre-review of a PR written by someone else. Everything comes from the commands below: no `aihub --help`, no `workitem` or `story` lookup, no `team.yaml` or PR template read (the CLI applies them).

## Steps
### Your own PR: process the threads ("verwerk de comments", /review)
1. `aihub comments get` (add `--pr <url|N>` when the PR is not the branch's): every open thread with its id, file, line and text. Open threads are to-do points already (`aihub pr threads --todo` shows each and what happened): work them down without asking.
2. Fix each valid point in code with your own tools; take the reviewer's choice unless it clashes with the story or an earlier choice of the user. A question or a disagreement: answer it (or ask the user in one line) and leave the thread open, do not guess.
3. Commit and push in one call: `aihub commit --type fix --subject "<what>" --push`.
4. Answer ALL threads in ONE call: a fix gets `fixed` with what changed and the commit; a question or disagreement gets an answer and no status (stays open); `wontFix` only when the user declined:

```sh
aihub comments reply --reply "7:fixed:Null-check toegevoegd (commit 1a2b3c4)." --reply "8::De grens komt uit de story; zal ik hem 50 maken?"
```

Format `<threadId>:<status>:<text>`; the text may contain colons. Long replies: `replies.yaml` (`threadId`, `text`, `status`) with `--replies-file replies.yaml`.
5. One line (what changed, threads answered); stop. Three threads: `comments get`, edits, `commit ... --push`, one `comments reply`.

### Someone else's PR: pre-review ("review PR 42", /review-pr)
1. `aihub review prepare --pr 42`: the description, the changed files with numbered diff lines, the open threads and the findings file (its folder exists). That is all the context: no `rg` or file reads unless a line is unclear.
2. Only concrete findings: bug, missing test, unclear name, risk. Skip style nits the pipeline checks.
3. Write them to that file as a numbered YAML list: [format](references/pre-review.md).
4. "zet ze er direct op", "post them": `aihub review post --pr 42 --pick all`, no question. Otherwise show the numbered list (number, severity, file:line, text), ask which, then `aihub review post --pr 42 --pick 1,3`.
5. One line with the threads created; stop. Example: "review PR 42 en zet je bevindingen er direct op" is `review prepare`, write the file, `review post --pick all`: two calls.

## What the CLI fills
PR id, thread lookup and status change; diffs with line numbers, the findings path, threads on the right file and line, the `[severity]` prefix and the suggestion. Never post replies one by one; resolve a thread only when it is fixed.

## If it fails
Unknown thread id: rerun `aihub comments get`. Disagree with a comment: reply with the reason and leave it open. Pre-review: `aihub doctor`; a huge PR is cut off: `--max-files`, or per file. Never invent ids. Never vote.

Rules: comments in the team language, polite and specific; a pre-review changes no code. Done is done: end with the result and at most one statement about the next step, never with a question.
