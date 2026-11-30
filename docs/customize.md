# Adapting aihub without forking

Where each kind of change goes:

| You want | Change | Where |
|---|---|---|
| Other branch names, templates, states, release groups, pipelines | team knowledge | `team.yaml` and the templates in your team repository ([team.yaml](team-yaml.md)); open a pull request there |
| Your own rules the agent must follow (coding guidelines, naming, review checklist) | repo guideline files | list them under `guidelines:` in `team.yaml` |
| An extra workflow only your team uses | team-specific skill | `.agents/skills/<name>/SKILL.md` in your repository |
| A better generic behaviour | the generic pack | pull request to the aihub repository (or your fork, see [self-hosting](self-hosting.md)) |

## Guidelines

```yaml
guidelines:
  - docs/CONTRIBUTING.md
  - docs/review-checklist.md
```

The generic skills tell the agent to read these files before writing code or text. `aihub doctor` reports a listed
file that does not exist.

## Personal guidelines (only for you, outside the repository)

Rules you want for yourself without putting them in the team's repositories live in a folder on your own PC, named in
your aihub settings (`<config home>/settings.json`, never in `team.yaml`):

```json
{
  "personalGuidelines": {
    "dir": "C:/Users/me/my-guidelines",
    "linters": [{ "name": "ruff-personal", "command": "python -m ruff check --output-format=concise --no-cache --config \"{dir}/ruff-<repo>.toml\" {files}", "files": ["**/*.py"] }]
  }
}
```

- The folder has the layout of a repository: `guidelines/*.md` and `instructions/*.instructions.md` (also under `.github/`).
  A subfolder named after a repository (`<dir>/<repo>/.github/...`) holds the set for that repository only; the rest applies
  to every repository. `applyTo` is relative to the repository root.
- `aihub guidelines show` and `check` (and so every subagent's contract) add these rules to the repository's own; on the same
  guideline file name the repository wins, and `show` says so. Check markers (`<!-- check: ... -->`) work from here too.
- `linters` run in `aihub guidelines check` beside the team's (`{dir}` is the folder, `{files}` the changed files); the
  team's linter wins on the same name.
- `aihub guidelines import <folder|zip> [--to <dir>] [--force]` puts a guidelines package (`.../<repo>/.github/guidelines|instructions/...`)
  into the folder per repository and remembers the folder; it keeps your own edits unless `--force`.
- `aihub guidelines lint` checks the personal files too.
- GitHub Copilot without aihub: add the folder in VS Code's `chat.instructionsFilesLocations` (an object of folder -> true;
  absolute paths and `~` work), for example `"<dir>/<repo>/.github/instructions": true` in the workspace settings of that
  repository.

## Team-specific skills

Put them in the repository under `.agents/skills/<name>/SKILL.md`. Clients read the repository skills next to the
global ones. Where a client supports precedence, a skill with the same name as a generic one wins in that repository;
because not every client does, give a team skill its own name (for example `team-pr-checklist`) unless you really
mean to replace the generic one. Keep team knowledge in these files, never in the generic pack.

## Editing installed skills

You may edit the installed copies. `aihub skills diff` shows your edits against the bundled pack, `aihub skills update`
never overwrites an edited file and lists it. If an edit is useful for everybody, turn it into a pull request.

## See what a command does

`aihub explain <command>` prints the steps. `--dry-run` on any write command prints the git commands and the REST
calls (method, URL, body summary) without doing them; `--verbose` logs the real calls to stderr.