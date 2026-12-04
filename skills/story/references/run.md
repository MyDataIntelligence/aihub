# Story run: the chain

The story exists and the user wants a finished, green pull request.

Intake first, once, short (also for a loose request like "ga E2E door tot de integratietest slaagt"). Read the story, the
repositories and the failing run first (`aihub story show --id 123`, `aihub pipeline since-green --run <id>` when one is
red), so the questions are about choices, not facts you can look up. Then one message:

1. **Wat er gaat gebeuren**, the spec, concrete and short:
   - Probleem: what is wrong or missing, in one or two lines (with the error line when there is one).
   - Wijziging: per repository the files or objects that change and how (a fix in `x.sql`, a new test, a parameter).
   - Niet: what is left alone (other repositories, the pipeline definition, unrelated refactors).
   - Testen: which tests run where (the targeted tests, the integration test on the branch and/or PR, functional tests per
     criterion) and what counts as proof.
   - PR: from which branch to which target, what goes in its template (tests and results).
2. At most 3 questions, only for real choices, each with your proposed answer so "ja" is enough.
3. The goal from `aihub goal suggest --id 123` (done = PR to the target with the template filled, the integration test green
   for the branch and/or PR, every functional test in the PR): its `/goal` line for the user to set in the chat.

After "ja" (or the corrections): run the `aihub goal set` line yourself and start; the spec is the plan, changes to it are
said in one line. "direct" or "geen vragen": the spec and the goal without questions, and start at once. After the intake ask
nothing except a genuinely ambiguous choice (two plausible repositories, a contradiction in the story).

Resuming? `aihub status` once (the last step on this branch). Only the story id: `aihub story recall --id N`.

First `aihub prompt render story-run --id 123` (the team's goal prompt and limits). Do its steps in order and report the
outcome per step at the end; a message of the user on the way steers the running work, never a restart. No to-do list, unless
the user asked for one in this chat (the steps are then on it). The steps, with their commands:
1. Start: `aihub story start --id 123` (add `--repos` when the story names several repositories). Several repos, each 3+ min of
   work: skill `orchestrate`.
2. Code (skill `code`): `aihub guidelines show --paths <files>` gives their rules once; write by them; `aihub commit` checks
   them (no `guidelines check` after each step); code and tests; run only the changed tests
   (`aihub test changed --run`), never the whole suite; commit with `aihub commit --type <type> --subject "<what>" --push`,
   never plain git.
3. Per criterion a test and its outcome: `aihub criteria record --id 123 --criterion 2 --result pass --evidence <link>`.
4. Skill `pr`, then wait for the checks: `aihub pr create`, `aihub wait --id <story>` (all its PRs at once; exit 6: nothing yet,
   run it again).
5. Red pipeline: skill `pipeline` (first `aihub pipeline since-green --run <id>`), push, wait. Same error three rounds: one other approach, then note it as blocked and go on.
6. Open threads: skill `review`, then wait again.
7. Green, no open threads: report the PR link, the story state and what was not done. Never complete the PR (finishing is the
   user's call).

In a worktree set (`Set:` in `aihub status`) add `--all-repos` to `aihub commit`, `pr create`, `pipeline follow` and `status`.

The CLI fills branch, base, links, PR template, target, pipeline state, threads: do not ask for them.
A sign-in problem (`aihub doctor`) or a conflict you cannot resolve safely: stop, show the exact error and the state reached.
Never invent ids, links or test results.

No questions, destructive git, merges or pipeline changes. Report in at most 5 lines. Done is done: never end with a question.
