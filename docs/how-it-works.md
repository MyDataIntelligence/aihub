# How it works

```
you / the agent
   |  "maak een PR"                      (words, or a slash command)
   v
skill (SKILL.md)          tells the agent when and how; one command at the end
   |  aihub pr create --body-file pr.md
   v
aihub CLI                 reads team.yaml + templates, runs git, calls the Azure DevOps REST API
   |-- git                (branch, merge-base, commits, push)
   '-- Azure DevOps REST  (pull request, work items, comments, pipelines)
```

The agent decides and writes the prose; the CLI does the precise parts (template, target branch, links, API calls)
in one call. There is no daemon and no MCP server.

## Where files live

| What | Where |
|---|---|
| The CLI | npm package `@ferronhooi/aihub` (or your own scope), `aihub` command |
| Generic skills and slash commands | bundled in the package under `pack/`; `aihub skills install` copies them to `~/.config/opencode/{skills,command}`, `~/.codex/{skills,prompts}`, `~/.copilot/skills` |
| Which files are ours | `.aihub-manifest.json` in each skills folder (checksum per file) and an `aihub <version>` marker in each file |
| Team knowledge | in the team repository: `.agents/skills/_shared/references/team.yaml`, `.agents/skills/_shared/assets/*`, `.azuredevops/pull_request_template.md` |
| Preflight scratch area | `<git common dir>/aihub/preflight/`: the snapshot and source checkouts `aihub preflight` runs in, and its `state.json` (never committed; see [preflight.md](preflight.md)) |
| Team-specific skills and guidelines | in the team repository (`.agents/skills/`, files listed under `guidelines:`) |

## How update works

`aihub update` asks the registry in your npm config for the newest version. For a global npm install it runs
`npm i -g <package>@latest`; the new CLI then prints the changelog lines between the old and the new version and
rewrites the skills of every client that has them. For other installs it prints the exact command. `--check` only
reports. Files you edited are never overwritten; `aihub skills diff` shows what you changed.

## See and test what happens

`aihub explain <command>`, `--dry-run` (writes are printed, not done) and `--verbose` (real calls on stderr).

Azure DevOps reads an agent repeats from one call to the next (`status`, then `pr update`, then `status` again) come from a
small cache in the aihub config folder (`ado-cache/`): pull requests, threads and runs for 20 s, work items 30 s, pipeline
definitions, policies and templates 10 min, iterations 1 hour, repositories, projects and teams 1 day. Every write and every
push drops what it changes; a command that writes reads the pull request, the work item and the runs live. `--fresh` (any
command) or `AIHUB_ADO_CACHE=0` skips the cache. No token or secret is ever kept.
`aihub doctor` checks sign-in, remote, team file, templates, guidelines and installed skills.
## A new chat when a chat gets big

Every turn sends the whole conversation to the model again, so a long chat costs more per turn. aihub says so itself, at a
natural point (after `commit`, `pr create`/`update`, `comments reply`, `story finish`, `goal done`, `pipeline follow`, `jobs done`;
never after `status` or a read), once per threshold per chat, in the team language:

```
Nieuw gesprek: dit gesprek is groot (162K tokens, ongeveer €3,15). Een nieuw gesprek scheelt kosten. Plak daar: Ga verder met story 4711: draai eerst "aihub resume --id 4711" en ga door met de volgende stap.
```

It is never a stop: who goes on, goes on. With an active goal (`aihub goal`) the agent goes on by itself and the run state gets
`newChat` (see [cli-json.md](cli-json.md)), so the bar can show it.

- **Thresholds** (`<config home>/settings.json`, `0` switches one off): `suggestNewChatAtContextTokens` (default 150000: what the
  context of the last model call held), `suggestNewChatAtCostEuro` (default 3: opencode's price in dollars times 0.9, an estimate;
  0 on a subscription login) and `suggestNewChatAfterCompactions` (default 2).
- **The size** comes from the opencode 2.0 plugin `aihub-session-size` (installed by `aihub skills install`): it reads opencode's
  own events (`session.step.ended` tokens, `session.usage.updated` cost, `session.compaction.ended`) of the top-level chat of its
  folder (subagents do not count) and writes one small file `<config home>/sessions/<folder key>.json` when a turn ends (and within a long
  turn each time the context passed another 10K tokens); never in a work folder. Other clients (GitHub Copilot, Codex, Claude Code, opencode 1.x) have no size: there `start-here` gives the line
  of `aihub handoff --new-chat` only when the user says "nieuw gesprek" (not measured). With an active goal nothing stops the
  run for a new chat: the size, the budget and a restart of opencode are said, and the goal goes on. When the model's window
  runs full anyway (opencode stops with "Context overflow ... Please start a new session"), the plugin has the chat summarised
  (`opencode api POST /api/session/<id>/compact`) and the goal goes on in the same chat.
- **The handoff**: `aihub handoff --new-chat [--id <story>] [--text "open questions, decisions" | --text-file f]` writes it (goal,
  last step, plan done and left, next step, branch state, PR, open jobs of the board, the agent's own words) next to the story's run
  state (`<set folder>/.aihub-handoff-<id>.md` or `<git common dir>/aihub/handoff-<id>.md`), else per branch, else per folder in the
  config home, and prints the paste line. `aihub resume [--id <story>]` in the new chat prints it back with the live state
  (`Now:`), local only, in a few hundred tokens.
- **Keeping the context small** without settings: opencode 2.0 compacts by itself when the context is full (`compaction.auto`,
  default on) and cuts every tool output above 2000 lines or 50 KB (`tool_output`, the full text goes to a file); `aihub pipeline logs --failed`
  prints the last 30 to 40 lines of a failed step (`--tail` for more). When opencode summarises a chat is a personal setting,
  `opencodeCompaction` in `<config home>/settings.json` (or `AIHUB_OPENCODE_COMPACTION`), applied by `aihub skills install`:
  `late` (default: opencode's own moment near the model's window, about 1M tokens; `/compact` any time; aihub removes the
  150K input limit it set before), `manual` (`"compaction": { "auto": false }`: only `/compact`) or `150k` (aihub's input limit
  per model, a summary at about 150K tokens: cheaper turns, but more often a summary that loses the detail before it). A limit
  you set yourself stays. Pruning old tool outputs (`"compaction": { "prune": true }` in your opencode config) is your choice; aihub does not set it.
- **ADHD-friendly answers** in every opencode chat: `aihub skills install` installs the third-party skill
  [i-have-adhd](https://github.com/ayghri/i-have-adhd) (MIT, copied unchanged in `extras/i-have-adhd/`, see `SOURCE.md` there)
  with its plugin and the always-on flag: the next action first, numbered steps, no preamble or closer. "stop adhd mode" in a
  chat turns it off for that chat; `"iHaveAdhd": false` in `<config home>/settings.json` and `aihub skills install` remove it
  for you.

## Idle chats are closed (opencode 2.0)

Every open opencode chat is its own terminal program of about 190 MB next to the background service. The conversation lives in
the service: closing the program loses nothing, the chat stays in opencode's session list.

- **By itself**: a chat on screen that did nothing for `closeIdleChatsAfterMinutes` (`<config home>/settings.json`, default 30,
  `0` = never) is closed. First the handoff of its folder is written (`aihub resume` shows it), then the program ends.
- **By hand**: `aihub chats close-idle [--dry-run] [--minutes <n>]`; `aihub chats list` shows every chat on screen with what it
  does, and the closed ones with the command that shows each again (`opencode --session <id> "<folder>"`).
- **Never closed**: the chat that runs the command, a chat that works or waits for an answer or an approval (also through a
  subagent or a chat of its own), a chat with open to-do points or a running story run, the background service, and, when aihub
  closes by itself, the chat that was used last. In doubt a chat stays open: a chat started as plain `opencode` on Windows has
  no known folder and stays while any chat nobody else shows works or waits.
- **One line** for the bar and `aihub status`: `3 idle chats closed (570 MB freed); reopen: aihub chats list`
  (`<config home>/sessions/idle-chats.json`: `line`, `at`, `freedMb`, `closed[]`).
- **What it costs**: the plugin `aihub-idle-chats` has no repeating timer: one one-off timeout for the moment the chat that is
  quiet longest passes the idle time, and only while there is a chat that did something since the last look. Then
  `aihub chats close-idle --auto` runs once: one process for the list of programs, two requests to the service when a chat is on
  screen, one end-process call per closed chat.
- **One definition of idle** for every bar: `aihub chats close-idle --dry-run --json` (`chats[]`: `pid`, `session`, `title`,
  `directory`, `memMb`, `idleMinutes`, `close`, `why`, `reason`); `--keep-pid <pid>` keeps the chat of the asking window.

## Branches whose pull request is done

A branch is judged by its newest pull request (`aihub branch cleanup [--repos a,b | --all-repos] [--abandoned] [--list-all]
[--dry-run] [--offline] [--json]`; worktrees themselves: `aihub worktree cleanup`):

- **Completed**: deleted at once, local and on origin, also old ones. `aihub pr complete` already asks Azure DevOps to delete the
  source branch and deletes the local one (`--keep-branch` keeps both).
- **Abandoned**: listed with the reason (its commits are not merged) and the command; deleted only with `--abandoned`.
- **No pull request**: never deleted, also when merged; listed only with `--list-all` or in `--json`. An active pull request
  is kept the same way.
- **Never**: a protected branch (team.yaml), the default branch or a usual target name; a branch checked out in a worktree (the
  line says where, and names `aihub worktree cleanup` for a clean worktree); a local branch with commits that are not in the
  pull request's last source commit and on no remote; on origin a branch whose head is not that source commit, or of a
  colleague's pull request.
- **Cost**: one `git for-each-ref` per repository for the local and remote branches, one request for origin's refs, the pull
  request lookups through the shared pool (`ADO_PARALLEL` at a time), one ref update request for every remote delete and one
  `git branch -D` for every local delete.
- **By itself**: `aihub status` (the text; not `--json`, which the editor bar polls) runs the completed part for the branches
  that are not checked out, at most once per 24 hours per repository (a stamp per git common dir in
  `<config home>/branch-cleanup.json`), only signed in and never with `--dry-run`; an error is swallowed. Within the day it is
  one file read. It prints one line only when it deleted something. Off: `"autoBranchCleanup": false` in
  `<config home>/settings.json`.

## A budget per chat (% of the monthly GitHub Copilot allowance)

"This chat at most 5%": `aihub budget set 5%` (or "budget 5%" in the first request), or for every chat
`"chatBudgetPercentOfMonthlyCopilot": 5` in `<config home>/settings.json` (default off). `aihub budget` shows where the chat stands:

```
deze chat: 2,1% van je maandtegoed (21,0 van 1000 premium requests), grens 5,0% · maand: 12,1% gebruikt, reset 2026-12-01 · methode: verschil in 'used' van het Copilot-usage-endpoint sinds het begin van deze chat; ander Copilot-gebruik in die tijd telt mee
```

- **At 80%** of the limit, after a finished step (any aihub command that changes something; never after `--json`): one line in the
  chat, `budget: {state: "warning", ...}` in a story's run state, and the folder's budget file
  (`<config home>/sessions/<key>.budget.json`, field `state`), which `aihub session status --folder <dir> [--json]` shows for the bar
  without a request. **At 100%**: the agent finishes the step it is in, aihub writes the handoff (`aihub handoff --new-chat`) and the agent
  asks whether it may go on. "ga door" is `aihub budget raise` (the limit once more by the same step, 5% -> 10%); "ga door zonder
  grens" is `aihub budget off` (for this chat). A story run then waits for the user (`waitingBy: "budget"`): the run-state plugin
  sends no follow-up, also with an active goal.
- **How it is measured**: the Copilot usage endpoint (`GET https://api.<host>/copilot_internal/user`, what VS Code's Copilot status
  reads) gives the month's allowance and what is used (credits, else premium requests, else chat on a free plan). A chat's use is
  the difference in "used" between the chat's first reading (its first aihub command; `budget set` reads at once) and now. So
  subagents count with their chat, and so does every other Copilot use of the same account in that time (another chat, the
  editor): the number is an upper bound for the chat, not exact. opencode 2.0's own cost of the session and its subagents
  (plugin `aihub-session-size`, the provider's list price) is shown next to it as an estimate (1 credit = $0.01) when it is above 0,
  and it measures when the endpoint cannot be read at that moment (credits only, against the allowance of the chat's first reading).
- **Host and sign-in, without a new login**: the host is `AIHUB_COPILOT_USAGE_URL`, else `copilotEnterpriseHost` in the aihub
  settings, else the host of opencode's own GitHub Copilot login, else VS Code's `github-enterprise.uris` (first entry) or
  `github-enterprise.uri`, else github.com. The token is `AIHUB_COPILOT_TOKEN`, else `COPILOT_GITHUB_TOKEN`, else opencode's own
  GitHub Copilot login for that host (opencode 2.0: `opencode.db`, table `credential`, read-only and in memory, needs Node 22.5+;
  opencode 1.x: `auth.json`; opencode sends this same token to `copilot_internal/user` itself), else the GitHub CLI's sign-in
  (`gh auth token --hostname <host>`). The token goes only into the request header: never stored, logged or printed;
  `aihub budget` names where the host and the sign-in came from. One request per reading, kept `copilotUsageCacheSeconds` (120)
  seconds; a failure 10 minutes. A chat is opencode 2.0's session (the `aihub-session-size` plugin); other clients: from `aihub budget set`
  on, per folder.

## Git sign-in with aihub's token (optional, off by default)

Every git call over the network (`fetch`, `push`, `pull`, `ls-remote`) to Azure DevOps first gets a 401 and then asks git's credential
helper; Git Credential Manager (the default of Git for Windows) starts about 30 processes for that, seconds on a slow laptop.
`"gitSignInWithAihubToken": true` in `<config home>/settings.json` (or `AIHUB_GIT_SIGN_IN_WITH_AIHUB_TOKEN=1`; `0` switches it off
for one call) makes the git processes aihub starts sign in with the token aihub already has (`AIHUB_ADO_PAT`, else its cached `az`
token), for the Azure DevOps host of `origin` only. The token goes in the environment of that git process; it is never on a command
line, in `.git/config` or in a log. No token at hand: git signs in as before; a token Azure DevOps refuses: git falls back to the
credential helper. Before you switch it on, check that the credential manager is what costs the time on your PC: in a clone,
`GIT_TRACE2_EVENT=<empty folder> git fetch` writes one file per git process (about 30 means the credential manager runs).
`aihub speed check` measures exactly that, and `aihub speed fix` switches the setting on for you (see below).

## A slow PC: `aihub speed check` and `aihub speed fix`

`aihub speed check` only reads: how long aihub and git take to start, how many processes one `git fetch` starts and how many of
them sign in (git's trace2 files, counted and deleted), whether Microsoft Defender is the antivirus in charge, whether there is a
Dev Drive, and where the repositories, worktrees and the npm/pip caches are. Every point has a plain advice line. `aihub doctor`
points to it when git needs more than 300 ms to start.

`aihub speed fix` shows what it would change; with `--yes` (after the user said yes once) it does it, and `aihub speed fix --undo
--yes` puts back exactly what it changed (recorded in `perf-advisor.json` in aihub's home):

- **git sign-in** (`gitSignInWithAihubToken`): only when the credential helper starts more than 10 processes per fetch and aihub
  has a token. It first fetches with the token alone (no helper to fall back on); refused: nothing changes. Then it switches the
  setting on, fetches again and shows before and after; that fetch fails: the setting goes back off.
- **git in a large repository** (more than 5,000 files, or `git status` more than 300 ms slower than a bare git start):
  `core.fsmonitor` (the built-in FSMonitor; one light background process per repository, Windows and macOS only),
  `core.untrackedCache`, `feature.manyFiles` (index v4), `fetch.writeCommitGraph` plus one `git commit-graph write`, and
  `git maintenance register`, per repository; `git status` is timed again and before/after shown. Undo unsets what aihub set and
  stops the FSMonitor process (the commit-graph file and the v4 index stay; they do no harm). `speed check --json` lists the
  ready commands in `fixes` (empty: nothing to do).
- **Dev Drive**: aihub never makes one (it is a disk of the user: Settings > System > Storage > Advanced storage settings > Disks
  & volumes). When there is one, new worktrees go there (`worktreesFolder` in settings.json; it wins over team.yaml
  `worktrees.root` on this PC) and so do the npm and pip caches. Repositories are not moved: the fix prints the `robocopy` and
  `git worktree repair` commands per repository.
- **Defender, only with `--defender`**: folder exclusions for the repositories, the worktree folder, aihub's config and home and
  the npm/pip caches, in one administrator PowerShell (one UAC prompt) that checks afterwards with `Get-MpPreference` that they
  are there; not there means Defender is managed centrally: ask IT. Only folders: never a program (`-ExclusionProcess`) or a file
  type (`-ExclusionExtension`), never a drive, the user folder or a parent of it, nothing on a Dev Drive. Only when the
  employer's security policy allows it; aihub warns before.
