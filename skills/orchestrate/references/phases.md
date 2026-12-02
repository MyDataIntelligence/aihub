# Orchestrate: when, phases and the contract

## When a subagent pays off
Measured (situation measurements, opencode 2.0):

| Situation | Subagents |
|---|---|
| long waits side by side: pipelines, log searches over many runs, several test or pipeline runs at once | yes, about 2.5x faster |
| a big story over several repositories, much work in each | yes, about 1/3 faster |
| a review of one pull request | no, about 2.5x slower |
| diagnosing one red run | no, about 25x slower |
| short parts (a few minutes or less), small changes over repositories | no, slower and about 3x the tokens |
| Fabric parts on one capacity | no: they queue on the same capacity; one `aihub fabric run --item A --item B` |

Besides that the parts need no output of each other, share no key (the same repository, pull request, work item or Fabric workspace), and the contract is fixed or the part only reads. No other threshold: the table decides.

Measured: a subagent takes about 100 s to start (it loads its skills) and a small story over 3 repositories was slower with subagents (189 s against 165 s) at about 3 times the tokens. Small changes over several repositories: one agent, tool calls side by side. The rule is met when it is never slower than one agent. A quick fix (1 repository, 3 files or fewer, the cause known or in one log) never gets a subagent: search and check in one message (log, file, test; then `aihub test changed --run` and `aihub guidelines check` side by side), one approval for `aihub commit --push`.

## Decide at the start, again on the way, and as the user says
- At the start of every task one line, in the chat and on the board: `approach: alone | N subagents, because <independent parts, estimated minutes per part, long waits for tests, Fabric or pipelines>`.
- On the way: a part turns out bigger (3+ minutes, many files, a long test or Fabric run): start subagents for the rest and say so in one line (`scale up: 2 subagents for tests + Fabric`). Smaller than thought: start nothing new.
- The user says "do it with subagents", "parallel" or "only you": follow that at once, whatever the rule says. It counts for that request: a later small request in the same chat follows the table again (a quick fix: yourself).
- While a job runs, "doe gewoon snel" or "doe het zelf": `aihub jobs update --job <job> --state waiting --reason "user takes over"`, then do it yourself.
- "Waarom doe je X?" about a subagent: first `aihub jobs card` and the `git log` of its repository, then answer with what it really did.
- A change of state by you (`jobs update --state`, `done`, `answer`) prints the card: show that, no second call. Several chats or folders: one `aihub session status --folder <a> --folder <b>`.

## Signals to count again after each step
| Signal | Choice |
|---|---|
| a part turns out to touch 5+ files or a second repository | that part to `aihub-repo` |
| a test, Fabric run or pipeline takes over 2 min and other work is left | the other work to a subagent; waiting stays `aihub wait` |
| your own reading goes past about 30K tokens (a big log, many files) | a subagent reads it and reports in 5 lines |
| 2+ red PRs, each with long runs | one subagent per PR; one red run you diagnose yourself |
| one part left, or the rest is under 2 min | finish it yourself |
| parts turn out to share a key (repository, PR, workspace) | one after the other, one writer |
| the board keeps a job queued twice (memory, model limit) | do that part yourself after the running jobs |

The user's "with subagents" on a small task: 1 cheap subagent (you read no code). "Alone" on a big task: no subagent, and say the fact once ("alone, as you asked; 3 repositories one after the other").

## A chat of its own instead of a subagent
`aihub chat start --task-file <the user's words> --folder <worktree> --job T1` starts a top-level chat on the same opencode service (opencode 2.4 or later). The user sees it in opencode's session list, can type in it and steer it, and it lives on when you stop or are summarised. A subagent is hidden from that list and ends with you.

| Part | Choice |
|---|---|
| the user says "eigen sessie", "eigen gesprek", "own chat", "a new session for this" | a chat of its own |
| big work the user wants to follow or steer: a whole repository of a story, a long diagnosis of a pipeline, work in another repository | a chat of its own |
| short and well-defined, nothing to steer | a subagent, or yourself (the table above) |

- The part goes on the board first, as always (`aihub jobs add`, then `--job T1`; `--id <story>` or `--board <name>` adds the job for you). The task is the user's words, word for word; criteria and context go as files (`--criteria-file`, `--context-file`); `--model provider/model` for a cheaper model on simple work.
- After the start: one line to the user (what runs, and where: its title in opencode's session list; `aihub chat open` puts it in a VS Code window when the user asks), then end your turn. Its outcome, an error or a question comes into your chat by itself: report it at once, never poll. Blocking instead: `aihub chat wait` (exit 6: again).
- Steer it or answer its question with the user's words: `aihub chat send --text "<message>"`. Look: `aihub chat status`, `aihub chat result`, `aihub chat list`.
- The same limits as for subagents: one writer per repository, the brakes of the board. A chat of its own sends its whole context itself at every step (nothing shared with you): never for short parts.

## The board
A subagent's own `aihub jobs start` puts its session id on the board (opencode); else `aihub jobs update --job <job> --session <id>`. Follow-ups go to that session.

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
