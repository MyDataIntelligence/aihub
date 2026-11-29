---
name: repos
description: "Use when a change must move between branches: 'cherry-pick to release', 'cherry-pick naar', 'zet de wijziging ook op', 'update my branch', 'werk de branch bij met main', '/cherry-pick' (one command: aihub cherry-pick --from <pr|sha|story> --to <branch>). Also stories or PRs to release ('maak een release', 'release story 12 en 13 naar main en staging', 'release train', 'release alle repos', 'batch cherry-pick', '/release'); other repositories ('look in repo X', 'clone the other repo', 'welke repositories zijn er', 'staat dat in een andere repo', 'zoek in alle repos', 'waar wordt X gebruikt', 'pas dit bestand aan in repo Y zonder clone', 'vraag over deze repos', 'search across repositories', 'change this in repo Y', 'zoek overal naar X', 'search everywhere'); a change or test resource into another repository ('zet deze wijziging ook in repo X', 'port naar developers', 'maak de testresources in ...', 'port this to the other repo', 'how are the PRs of this story doing across repos', 'koppel de PRs'); worktree sets ('maak een worktree set voor story 123', 'open groep X op branch Y', 'open mijn repos op dezelfde branch', 'werk in worktrees', 'ruim de worktrees op', 'welke branches horen bij story 123', 'deze is mijn nieuwste', 'zet repo-b op branch X', 'wissel de branch van repo-b', 'switch repo-b to X', 'voeg repo-d toe aan deze set', 'haal repo-d uit de set', 'toon al mijn sets en repos', 'waar was ik gebleven', 'open story 123', 'verwijder de set van story 123', 'worktree already exists')."
---
# Repos: branches, releases, other repositories, worktree sets

## When
A change to other branches or repositories, a release, a repository that is not here, or several repositories on one branch.

## Steps
### Cherry-pick and branch update (/cherry-pick)
Run this ONE command, nothing before it (`--from`: a PR number or link, a commit sha or a story id):

```sh
aihub cherry-pick --from <pr|sha|story> --to <branch> --summary-text "<1-2 sentences: what and why, in the team language>"
```

It cherry-picks in a temp worktree, pushes a branch and opens the PR per target. Repeat `--to`, or `--to-group <name>` (`cherryPick.groups`). Show the PR links. No `git checkout`, `git cherry-pick`, `git log`, `aihub pr create` or `--help` yourself. Example: "cherry-pick PR 42 naar release/1.2" -> `aihub cherry-pick --from 42 --to release/1.2 --summary-text "Zet de fix ook op release 1.2."`

Own branch behind its target: `aihub branch update` (any git remote; it prints the target and why). The user names a branch ("werk bij vanuit staging"): `aihub branch update --target staging`. The printed target is not what the user meant, or a `hint:` names it: run again at once with `--target <meant>`; never ask.

### Release (/release)
`aihub release plan --stories 12,13 --target main --also-cherry-pick-to staging --out plan.yaml`; show the plan, ask once only when something was skipped; `aihub release run --plan-file plan.yaml`. Options, environments, batches: [release](references/release.md).

### Another repository
In the project: `aihub repos list --filter billing`; needed and not cloned: `aihub repos clone --name billing-api` (next to this one, never an existing folder), then search there with your own tools; say which you cloned and where; clone nothing nobody needs. Where is it: `aihub search all "<text>"`. Without a clone (read, ask, change): [remote](references/remote.md). Port a change or test resources: [cross-repo](references/cross-repo.md).

### Worktree sets
A set for a story: `aihub worktree create --story 123 --repos repo-a,repo-b`; one branch, one window: `aihub worktree open --group pipeline --branch feature/4711-search`. Inside an open set, switching, adding, dropping, listing, story branches: [worktrees](references/worktrees.md). Inside a set, `commit`, `pr create|update`, `pipeline follow`, `status` take `--all-repos`.

## What the CLI fills
Branch names, merge commits, ordering, protected-branch checks (`branches.protected`), PR title, description and story link; project, remote URL, default branch and clone folder (never ask for URLs); repositories, path maps and the test target from `team.yaml` (`repositories[]`, `crossRepo`).

## If it fails
Conflict: nothing is pushed; resolve it with your own git tools, then rerun. Not signed in or clone refused: `aihub doctor`. Unknown repository name: show the list, pick the closest only when unambiguous. Never invent branch names, ids or links; never force-push.

Rules: direct commands, 0 questions (unless a reference names one). Prose goes in files (`--body-file`). Local git with your own tools. Content in the team template's language.
