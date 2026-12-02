# Orchestrate: when, phases and the contract

## When a subagent pays off
Only in these three cases; in every other case you do the work yourself:

| Situation | Subagents |
|---|---|
| long waits side by side: pipelines, log searches over many runs, several test or pipeline runs at once | yes, about 2.5x faster |
| two or more repositories that can really go on at the same time (no part needs the output of another), much work in each | yes, about 1/3 faster |
| the user asks for it ("met subagents", "parallel") | yes, for that request |

Never for: a review of one pull request (about 2.5x slower), diagnosing one red run (about 25x slower), short parts or small changes over repositories (slower, about 3x the tokens), Fabric parts on one capacity (they queue: one `aihub fabric run --item A --item B`), or parts that share a key (the same repository, pull request, work item or Fabric workspace).

Measured: a subagent takes about 100 s to start (it loads its skills) and a small story over 3 repositories was slower with subagents (189 s against 165 s) at about 3 times the tokens. Small changes over several repositories: one agent, tool calls side by side. A quick fix (1 repository, a few files, the cause known or in one log) never gets a subagent: search and check in one message (log, file, test; then `aihub test changed --run`), one approval for `aihub commit --push` (it checks the guidelines).

## Decide at the start, and as the user says
- Say the approach in one line only when you start subagents, or when it changes between alone and subagents; never above every answer.
- The user says "do it with subagents", "parallel" or "only you": follow that at once, whatever the rule says. It counts for that request: a later small request in the same chat follows the three cases again (a quick fix: yourself).
- While a job runs, "doe gewoon snel" or "doe het zelf": `aihub jobs update --job <job> --state waiting --reason "user takes over"`, then do it yourself.
- "Waarom doe je X?" about a subagent: first `aihub jobs card` and the `git log` of its repository, then answer with what it really did.
- A change of state by you (`jobs update --state`, `done`, `answer`) prints the card: show that, no second call. Several chats or folders: one `aihub session status --folder <a> --folder <b>`.

## On the way
| Signal | Choice |
|---|---|
| a test, Fabric run or pipeline takes over 2 min and other work is left | the other work to a subagent; waiting stays `aihub wait` |
| 2+ red PRs, each with long runs | one subagent per PR; one red run you diagnose yourself |
| one part left, or the rest is under 2 min | finish it yourself |
| parts turn out to share a key (repository, PR, workspace) | one after the other, one writer |
| the board keeps a job queued twice (memory, model limit) | do that part yourself after the running jobs |

The user's "with subagents" on a small task: 1 cheap subagent (you read no code). "Alone" on a big task: no subagent, and say the fact once ("alone, as you asked; 3 repositories one after the other").

## A chat of its own: only on the user's words
`aihub chat start --task-file <the user's words> --folder <worktree> --job T1` starts a top-level chat on the same opencode service (opencode 2.4 or later). The user sees it in opencode's session list, can type in it and steer it, and it lives on when you stop or are summarised. It is the user's screen and overview: never start one by your own choice, however big the work is.

| The user says | Choice |
|---|---|
| "eigen sessie", "eigen gesprek", "own chat", "nieuw gesprek hiervoor", "a new session for this" | a chat of its own |
| nothing about it | no chat of its own: yourself, or a subagent in the three cases above |

A new, loose topic in a running chat, or a chat that is big (summarised more than once): propose a new chat in one line ("nieuw onderwerp: een nieuw gesprek scheelt kosten, zeg 'nieuw gesprek'") and go on with the work. The user proposes a new chat himself: never advise against it; `aihub handoff --new-chat` and give its line.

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
