# Agents (optional)

`aihub skills install` also installs optional agents for opencode, GitHub Copilot, Codex and (on request) Claude Code. They are a thin layer over the skills: the skills stay the source of truth, the agent only says "use the matching skill and its one `aihub` command, ask nothing a skill or `team.yaml` answers". Your default agent is never touched; an aihub agent is only used when you pick it.

| Agent | Kind | For |
|---|---|---|
| `aihub` | primary | Stories, pull requests, pipelines, reviews, Fabric through the skills. With two or more parts that can go on at the same time it is the orchestrator (skill `orchestrate`): it puts the parts on the jobs board (`aihub jobs`), starts the subagents below in the background and shows the board in the chat after every event |
| `aihub-repo` | subagent (cheap model) | One repository of a story: the change, its tests, commit, push |
| `aihub-tests` | subagent (cheap) | The tests of the acceptance criteria, recorded with `aihub criteria record` |
| `aihub-pipeline` | subagent (strong) | One red pipeline: log, fix, push |
| `aihub-review` | subagent (cheap) | The open threads of one pull request |
| `aihub-pr-text` | subagent (cheap) | The PR text and impact into a file while the tests run; never creates the PR |
| `aihub-retry` | subagent (strong) | A job that failed once, again on the stronger model (without asking) |
| `aihub-runner` | subagent | One long job on request (a story run, a red pipeline, a PR watch, review threads), reported in at most 5 lines |
| `aihub-researcher` | subagent | One research angle of a feasibility question (docs, community or live probes); read-only; reports with sources |
| `aihub-diagnose` | subagent (cheap) | One log source of a red run (pipeline, Robot, Fabric, the changes since green); changes nothing; answers in 5 lines: cause, a literal evidence line, certainty, the notes file (`aihub jobs done --details-file`) |

Every board subagent starts with `aihub jobs start`, updates the board only when its state changes (`aihub jobs update`; a follow-up from the orchestrator stays under the same job), ends with `aihub jobs done` and answers its caller in at most 3 lines. Models: `AIHUB_MODEL_CHEAP` and `AIHUB_MODEL_STRONG`, or `"subagentModels": { "cheap": "<provider/model>", "strong": "<provider/model>" }` in `<config home>/settings.json`, then `aihub skills install` again. The main agent: `AIHUB_MODEL_ORCHESTRATOR` or `"subagentModels": { "orchestrator": "<provider/model>" }` (default the strong one). Without them an agent uses the model of the chat, except with GitHub Copilot as opencode's provider: then the main agent `aihub` gets `github-copilot/gpt-6.1-terra` and the cheap subagents `github-copilot/gpt-6-luna`. A model the user chose stays: the settings above, a chat model in opencode's config that is not the cheap one, and the model picked in the chat itself. `aihub doctor` shows the three models and where each comes from, and warns when the cheap model is the main agent's model.

opencode: after `aihub skills install` (and `update`) a new chat starts with the `aihub` agent: `"default_agent": "aihub"` in opencode's global config. A default agent the user named there stays. Off: `aihub skills install --default-agent off` (remembered as `"aihubIsDefaultAgent": false` in `<config home>/settings.json`; `on` switches it back). `aihub doctor` says which agent a new chat starts with. opencode 2.0 runs subagents in the background always; opencode 1.x only with `OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS=true`.

The source files live in `agents/<format>/` (`opencode`, `opencode2`, `copilot`, `codex`, `claude`): one body, a front matter per client. `npm run lint:skills` checks that the bodies are equal and that every front matter is valid.

## Light by default, and "zonder aihub"

A question or a small change (one repository, a few files, "even", "ff") is done with the agent's own tools: no worktree, no story, no research report, no to-do list. The full process (the skills, their steps in order) is for a story run, or when the user asks for it.

"Zonder aihub", "negeer aihub", "gewoon even snel", "geen proces" (also "without aihub", "no process"): for the rest of that chat there is no aihub process at all. The agent uses its own tools and git/az; a skill may be read as reference; an `aihub` command runs only when the user asks for it. What always stays refused: PRD, an own force push, a push to a protected branch, the workspaces in `fabric.neverTouchWorkspaces`. "Met aihub" ("aihub weer aan") switches it on again. opencode: the plugin notes the choice per chat (`<config home>/sessions/mode-<session>.json`, one small file, no process), and while it is there the plugins send nothing into that chat: no follow-up for a goal or a list, no new-chat line, no retry line. After a summary one line says that aihub is still off, so the summary cannot bring the process back. The CLI adds no hint in such a chat, refuses `aihub todo add`, puts one line under any other aihub command ("run it only when the user asked for this one"), and `aihub session status` shows it (`"aihub": "off"` with `--json`). Other clients have no plugin: there the agent's rule is all there is.

## Subagents and a chat of its own

Subagents only in three cases: long waits side by side (pipelines, runs), two or more repositories that can really go on at the same time, or when the user asks for them. A chat of its own (`aihub chat start`) only on the user's words ("eigen sessie", "nieuw gesprek hiervoor"); the agent never starts one by its own choice. With a new, loose topic or a big chat the agent proposes a new chat in one line and goes on; when the user proposes one, the agent never advises against it.

## The to-do list of a chat

Off by default. Without a list one request is one task and a later message of the user steers the running task: the agent adds nothing to a list, and the opencode plugin never puts a message on one. The list starts only when the user asks for it ("maak een takenlijst", "zet dit op een lijst", "plan dit eerst"): `aihub todo add "<one order>" "<the next order>"`. Where the chat's own messages are known (opencode) and none of them asks for a list, `aihub todo add` adds nothing and says so. On: one point per order (a question, a confirmation, a correction or an image is no point), a point is closed in one call (`aihub todo done <n> --note "<result>"`, no `start` first), an answer is the head, the points it touched and one `next:` line (`aihub todo list` shows all). "Negeer de taken": `aihub todo drop --all`, and the list is off again. Review threads and Sonar findings (`aihub status`, `pr update`, `wait --pr`) and the steps of a story run become points only while the list is on; without one the same commands name the open threads in one line and the agent reports per step at the end.

The list is of one chat: its key is the session id (`<config home>/todo/chat-<session>.json`; without a session id there is no list), so two chats in the same folder or on the same story share nothing and a new chat starts empty. The open points of an earlier chat come along only when the user asks: `aihub resume` after `aihub handoff --new-chat` (the points of the handed-off chat), or "neem de taken van het vorige gesprek over" (`aihub todo take`). A subagent has no list. `aihub session status` (field `todo` with `--json`, for a status bar) shows the list of the chat of that folder's window and nothing when that chat has none; `aihub goal check` counts the open points of the chat that runs it. Kept in the config folder, never in a work folder; no git process, no network; a file is written only when something changed.

opencode 2.x: when a turn ends with open points on a list the user asked for, the plugin sends one follow-up with those points (one model turn). Not while subagents of the chat still run, while an opencode goal (`/goal`) pushes the chat on already, after `aihub handoff --new-chat`, or when every open point waits. Brakes: two follow-ups while nothing was closed, twelve per message of the user. After a summary in the middle of a turn the open points go back into the chat. The plugin keeps the user's own messages of a chat (the last 12, in `<config home>/sessions/asks-<session>.json`) so `aihub todo add` can tell whether the user asked for a list and give a point the user's own words.

## Where the files go

| Client | Global (`aihub skills install`) | In the repository (`--into-repo`) |
|---|---|---|
| opencode 1.x | `~/.config/opencode/agent/aihub.md`, `aihub-runner.md` (`OPENCODE_CONFIG_DIR` or `XDG_CONFIG_HOME` move it) | `.opencode/agent/` |
| opencode 2.x | `~/.config/opencode/agents/` | `.opencode/agents/` |
| GitHub Copilot (VS Code and Copilot CLI) | `~/.copilot/agents/aihub.agent.md`, `aihub-runner.agent.md` (`COPILOT_HOME` moves it) | `.github/agents/` |
| Codex | `$CODEX_HOME/agents/aihub.toml`, `aihub-runner.toml` (agent name `aihub_runner`: the Codex docs only show underscore names) (default `~/.codex/agents/`) | `.codex/agents/` |
| Claude Code (opt-in: `--client claude`) | `~/.claude/agents/aihub.md`, `aihub-runner.md` (`CLAUDE_CONFIG_DIR` moves it) | `.claude/agents/` |

- **opencode format follows the installed version.** `aihub skills install` runs `opencode --version`: 2.x and newer gets `agents/` with a `permissions` list, everything else (1.x, or opencode not found) gets `agent/` with a `permission` map, which 2.x still translates. If the version changes, `aihub skills update` moves your unmodified aihub files to the other folder; `aihub doctor` shows the version, the format and a fix when the folder is the wrong one.
- Claude Code is not part of `--client all`: opencode also reads `~/.claude/skills`, which would list every skill twice. `--client claude` installs the skills, the slash commands and the agents for Claude Code.
- `--no-agents` skips the agents; `aihub skills uninstall` removes them; `aihub skills update` refreshes them only where they are installed.
- Every file is recorded with its checksum in `.aihub-manifest.json` next to it. A file you edited, or a file with the same name that aihub did not write, is skipped with a message and never overwritten, the same rule as for skills. Your own agents in the same folder are never touched.
- `aihub doctor` has an `agents:<client>` line per client: optional when absent, a fix when the installed copy is older than the CLI.

## Picking the agent

- **opencode**: press Tab in the prompt to cycle through the primary agents and choose `aihub` (or `opencode --agent aihub`), or set `"default_agent": "aihub"` in `opencode.json` to start with it. The opencode 2.0 preview has no `--agent` on its chat (only on `run` and `mini`): aihub reads `opencode --help` once, leaves the flag out there, and gives its own Ask, change and wiki folders an `opencode.json` with `default_agent`. `aihub-runner` is a subagent: the `aihub` agent does long jobs itself so you can follow them, and uses the runner only when you ask (write `@aihub-runner` in the prompt) or for independent jobs side by side.
- **VS Code (Copilot Chat)**: open chat, select the Copilot harness in the session target, then pick `aihub` in the Agent dropdown. `aihub-runner` is hidden from the dropdown (`user-invocable: false`); the `aihub` agent calls it as a subagent.
  Checked live in VS Code 1.146 (isolated profile, not signed in): `Chat: Open Customizations` > Agents (Local harness) lists `aihub` and `aihub-runner` from `.github/agents/`, from the profile folder `<user data dir>/User/prompts/` and from `~/.copilot/agents/` (it also listed an existing agent there, so the global install location is read). The Copilot harness list stayed empty without a sign-in.
- **Copilot CLI**: type `/agent` and choose `aihub`, or start with `copilot --agent aihub`.
- **Claude Code**: `claude --agent aihub` runs the whole session as the aihub agent; or write "use the aihub-runner subagent to ...". `/agents` shows them.
- **Codex**: agents are subagents of the main thread: write "use the aihub agent for this" or "let aihub-runner follow the pipeline"; `/subagents` shows the threads.

## Permissions

- **opencode**: the agent file carries the permissions, and the `aihub` and `aihub-runner` agents **allow by default**: shell commands (pytest, python, npm, dbt, cat, ls, ...), edits, reads and web fetches run without a prompt. Only a force push (`git push --force`/`-f`) and a direct `git push` to `main`, `master`, `staging` or `release/*` (use a pull request) are denied, next to ACC/PRD in the CLI. Every other risky command asks the user, the override for that one command: `git reset --hard*`, `rm -rf /*` and `rm -rf ~*`, every `az ... delete` (`az boards work-item delete` and `az pipelines variable-group delete` named on their own) and `curl|wget ... | sh|bash`. `aihub` blocks a delete of a work item or variable library (also Fabric SQL that removes data) with the facts until the user says go; then the same command with `--override`. Patterns are ordered, the last match wins. The `aihub-researcher` stays read-only (it asks for anything but `aihub` and `git`). `opencode run` (no terminal to answer) therefore no longer stops on `python -m pytest`. Checked live with opencode 1.19.5 (see docs/live-verification.md); the 2.x `permissions` list is written to the same rules but was not run (no opencode 2.x on the test machine).
- **VS Code and Copilot**: an agent file lists tools (`execute`, `read`, `edit`, `search`, `web`, `agent`) but cannot grant terminal approval. That is the VS Code setting `chat.tools.terminal.autoApprove`, in your user settings. A suggested pattern:

  ```json
  "chat.tools.terminal.autoApprove": {
    "/^aihub\\b/": true,
    "/^git push\\b.*(--force|\\s-f\\b)/": false
  }
  ```

  Allow the commands you trust, for example `"/^(aihub|git|az|npm|python|pytest|dbt)\b/": true`. A `false` rule always asks, and it wins over a `true` rule. VS Code calls the setting a convenience, not a security boundary.
- **Codex**: a custom agent file cannot change the sandbox or approvals; subagents inherit them from the session (`/permissions`). The files therefore carry instructions only. To stop the prompts, start Codex with a profile that sets `approval_policy = "never"` and `sandbox_mode = "workspace-write"` in `~/.codex/config.toml` (`[profiles.aihub]`, then `codex --profile aihub`); the sandbox, not the prompt, then limits what it can touch.
- **Claude Code**: an agent file only lists tools (`Bash, Read, Edit, ...`). Allow the commands in `settings.json`, for example `"permissions": { "allow": ["Bash(aihub:*)", "Bash(git:*)", "Bash(python:*)", "Bash(npm:*)", "Bash(dbt:*)"], "deny": ["Bash(git push --force:*)", "Bash(rm -rf /:*)"] }`. `aihub skills install` prints these settings for the clients it installed.

## The old AI Context Hub

If the old Hub is still installed (its `hub` CLI, skills `aihub-*` with the Hub marker, the Hub rules block, hooks), its skills and rules win over aihub and an agent runs `hub call ...` even when the `aihub` agent is selected. Every aihub agent says never to use the old `hub` CLI; `aihub doctor` reports `legacy-hub` with the fix `aihub legacy remove --dry-run`, and `aihub skills install` prints the same warning. See docs/legacy-removal.md.

## Sources (checked 2026-11-18)

- opencode agents: https://opencode.ai/docs/agents/ ; V1 to V2 changes (`agents/` folder, `permissions` list, `shell` action): https://opencode.ai/docs/migrate-v1 and https://opencode.ai/docs/permissions
- Copilot custom agents: https://docs.github.com/en/copilot/reference/custom-agents-configuration ; https://code.visualstudio.com/docs/agents/reference/custom-agent-file-reference ; https://code.visualstudio.com/docs/copilot/customization/custom-agents
- Terminal auto approve: https://code.visualstudio.com/docs/agents/run/approvals
- Claude Code subagents: https://code.claude.com/docs/en/sub-agents
- Codex custom agents (TOML, required keys `name`, `description`, `developer_instructions`): https://learn.chatgpt.com/codex/agent-configuration/subagents
