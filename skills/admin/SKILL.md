---
name: admin
description: "Looks at and changes Azure DevOps itself and the team settings. Use when Azure DevOps itself must be looked at or changed, not code: 'welke branch policies', 'maak een variable group', 'zoek in de code', 'wiki pagina verplaatsen', 'sprint planning', 'test plan', 'wie mag hier mergen', 'welke feeds'; boards, test plans or artifacts beyond one story: update a work item field, comment, link, tag, attach, history, my work or a query, the sprint, capacity, board columns, test plans and test points, test results of a build, package feeds. Also team settings missing, unclear or to change: no team.yaml yet, a command stopped with 'missing team setting', 'pas team.yaml aan', 'andere branchnaam-regel', 'welke state bij start', 'change the PR template', 'add a release branch'."
---
# Admin: Azure DevOps and the team settings

## When
Policies, variable groups, server-side branches, PR administration, search, wiki pages, permissions; work items, boards, test plans and feeds beyond one story; `team.yaml` and the templates.

## Steps
Read first, write second. Reads run at once; writes take `--dry-run`, deletes need `--yes`, lists take `--json`. Show a dry-run before a write the user did not ask for literally.

| Need | Command |
|---|---|
| Branch policies | `aihub policy list [--branch main]`, `create --type min-reviewers\|build\|work-item-linking\|comment-resolution\|required-reviewers\|merge-strategy\|status`, `update`, `delete --id N --yes` |
| Variable groups | `aihub library list\|show\|set\|diff\|usage` (a secret only with `--secret --value-stdin`) |
| Server side git | `aihub repo branch list\|create\|lock`, `tag`, `tree`, `file`, `commits`, `diff` |
| PR admin | `aihub pr reviewers\|vote\|labels\|status\|workitems\|abandon\|publish` |
| Search | `aihub search code\|wiki\|items --text "..."` |
| Wiki | `aihub wiki read\|pages\|create\|move\|history` |
| Who may do what | `aihub devops permissions check --namespace Git --token T --actions A` |
| What a pipeline (its build identity) may do: push, tag, cancel, resources | `aihub pipeline permissions --pipeline P [--branch b] --need contribute,stop-builds`; a change only after the user's go: `permissions set ... --dry-run`, then `--yes`. A right is missing: show its who-to-ask and message, never "not verified" |
| Work items, boards, test plans, feeds | `aihub workitem`, `aihub boards`, `aihub testplan`, `aihub artifacts`: [boards](references/boards.md) |

Example: "wie moet hier goedkeuren" is `aihub policy list --branch main`, then `aihub pr reviewers list`.

### Team settings
Never read or edit `team.yaml` yourself: `aihub team show` prints the values aihub uses with their source (`--missing`: only the open ones). No `team.yaml`: `aihub team setup`, only when the user asks for it; a command stopped with `missing team setting <key>` (exit 3): ask that one question with the choices shown, never guess, then `aihub team set <key> <value>` and repeat the command. Setup, templates, sharing the change: [team](references/team.md).

## What the CLI fills
Organisation, project, repository, team and the default branch from the remote and team.yaml; types and ids looked up by name; field names, link types, paging.

## If it fails
403: the account lacks the permission or, for Test Plans, the license. Not signed in: `aihub doctor`. ACC and PRD (names with acc, prd) are refused unless `--allow-env` and the developer asked. `team set` names the schema problem: fix that value only.

Rules: never print or log secret values; secrets never go into `team.yaml`. A delete (work item, variable group) is blocked: tell the user what it deletes; after their "ga door" for that one delete, `--override --yes`. Prose goes in files; `--json` when you parse.
