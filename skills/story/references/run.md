# Story run: the chain

The story exists and the user wants a finished, green pull request. Ask nothing except a genuinely ambiguous choice (two
plausible repositories, a contradiction in the story).

Resuming? `aihub status` once (the last step on this branch). Only the story id: `aihub story recall --id N`.

First `aihub prompt render story-run --id 123` (the team's goal prompt and limits). It puts the steps on the story's to-do list
and prints the list: work it down (`aihub todo done <n> --note "<result>"` names the next step); a message of the user on the
way is one more point (`aihub todo add "<the user's words>"`), never a restart. The steps, with their commands:
1. Start: `aihub story start --id 123` (add `--repos` when the story names several repositories). Several repos, each 3+ min of
   work: skill `orchestrate`.
2. Code (skill `code`): `aihub todo start <n> --paths <files>` gives their rules once; write by them; `aihub commit` checks
   them (no `guidelines check` after each step); code and tests; run only the changed tests
   (`aihub test changed --run`), never the whole suite; commit with `aihub commit --type <type> --subject "<what>" --push`,
   never plain git.
3. Per criterion a test and its outcome: `aihub criteria record --id 123 --criterion 2 --result pass --evidence <link>`.
4. Skill `pr`, then wait for the checks: `aihub pr create`, `aihub wait --id <story>` (all its PRs at once; exit 6: nothing yet,
   run it again).
5. Red pipeline: skill `pipeline`, push, wait. Same error three rounds: one other approach, then note it as blocked and go on.
6. Open threads: skill `review`, then wait again.
7. Green, no open threads: report the PR link, the story state and what was not done. Never complete the PR (finishing is the
   user's call).

In a worktree set (`Set:` in `aihub status`) add `--all-repos` to `aihub commit`, `pr create`, `pipeline follow` and `status`.

The CLI fills branch, base, links, PR template, target, pipeline state, threads: do not ask for them.
A sign-in problem (`aihub doctor`) or a conflict you cannot resolve safely: stop, show the exact error and the state reached.
Never invent ids, links or test results.

No questions, destructive git, merges or pipeline changes. Report in at most 5 lines. Done is done: never end with a question.
