# Orchestrate: when, phases and the contract

## When a subagent pays off
All four must be true, else do it yourself:
- two or more parts that do not need each other's output;
- each part is real work: its own repository, or about 3 minutes or more, or 5 files or more;
- the parts share no key (the same repository, pull request, work item or Fabric workspace);
- the contract is fixed, or the part only reads.

Starting a subagent costs about 20-40 s and 5-10K tokens: a part shorter than about 2 minutes is faster in the main chat. A quick fix (1 repository, 3 files or fewer, the cause known or in one log) never gets a subagent: search and check in one message (log, file, test; then `aihub test changed --run` and `aihub guidelines check` side by side), one approval for `aihub commit --push`.

## Phases
- F0, you, one after the other: `aihub doctor` (so a sign-in question does not come halfway), the story and its criteria (`aihub story context`), the plan, the contract, the board.
- F1, the parts side by side: one subagent per part.
- F2, you again: integration (merge order follows the data: source, then dbt, then the service) and the report.

You read no code, diffs, logs or test output yourself: ask the subagent that has them (a follow-up in its session, one line back).

## The contract
A file `contract-<id>.md` next to `.aihub-run-<id>.json`, at most about 60 lines:
- interfaces between the parts (a column, an endpoint, a table);
- the owner per part (its files);
- per criterion the test that proves it;
- the guidelines per repository (`aihub guidelines show --paths <files>`);
- the assumptions (the reading you chose; they go into the PR).

A subagent that must deviate sets its job to `waiting` with the reason; you change the contract and tell the other owners in their sessions.

## One writer per repository
Never two subagents changing the same repository (`--key repo:<name>`). Several writers in one repository only for 2+ separate modules of 5+ files each: then one owner per set of files, the same worktree, and only one of them commits.
