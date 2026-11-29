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
  of `aihub handoff --new-chat` when the user says "nieuw gesprek" or after the chat was summarised twice (not measured).
- **The handoff**: `aihub handoff --new-chat [--id <story>] [--text "open questions, decisions" | --text-file f]` writes it (goal,
  last step, plan done and left, next step, branch state, PR, open jobs of the board, the agent's own words) next to the story's run
  state (`<set folder>/.aihub-handoff-<id>.md` or `<git common dir>/aihub/handoff-<id>.md`), else per branch, else per folder in the
  config home, and prints the paste line. `aihub resume [--id <story>]` in the new chat prints it back with the live state
  (`Now:`), local only, in a few hundred tokens.
- **Keeping the context small** without settings: opencode 2.0 compacts by itself when the context is full (`compaction.auto`,
  default on) and cuts every tool output above 2000 lines or 50 KB (`tool_output`, the full text goes to a file); `aihub pipeline logs --failed`
  prints the last 30 to 40 lines of a failed step (`--tail` for more). opencode 2.0 has no compaction threshold in tokens (only `compaction.buffer`, which depends on
  the model's window), so aihub does not change opencode's config: the new-chat suggestion at 150K is the earlier "compact at about
  150K". Pruning old tool outputs (`"compaction": { "prune": true }` in your opencode config) is your choice; aihub does not set it.
