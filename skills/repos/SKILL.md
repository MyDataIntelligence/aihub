---
name: repos
description: "Moves changes across branches and repos. Use when a change moves between branches: 'cherry-pick to release', 'cherry-pick naar', 'zet de wijziging ook op', 'update my branch', 'werk de branch bij met main', '/cherry-pick' (one command: aihub cherry-pick --from <pr|sha|story> --to <b>). Releases ('maak een release', 'release story 12 en 13 naar main en staging', 'release train', 'release alle repos', 'batch cherry-pick', '/release'); other repositories ('look in repo X', 'clone the other repo', 'welke repositories zijn er', 'staat dat in een andere repo', 'zoek in alle repos', 'waar wordt X gebruikt', 'pas dit bestand aan in repo Y zonder clone', 'vraag over deze repos', 'search across repositories', 'change this in repo Y', 'zoek overal naar X', 'search everywhere'); a change or test resource into another repository ('zet deze wijziging ook in repo X', 'port naar developers', 'maak de testresources in ...', 'port this to the other repo', 'how are the PRs of this story doing across repos', 'koppel de PRs')."
---
# Repos: branches, releases, other repositories

## When
A change to other branches or repositories, a release, or a repository that is not here.

## Steps
### Cherry-pick and branch update (/cherry-pick)
Run this ONE command, nothing before it (`--from`: a PR number or link, a commit sha or a story id):

```sh
aihub cherry-pick --from <pr|sha|story> --to <branch> --summary-text "<1-2 sentences: what and why, in the team language>"
```

It cherry-picks in a temp worktree, pushes a `feature/...` branch (hotfix source: `hotfix/...`; only the team's prefixes) and opens the PR per target. Repeat `--to`, or `--to-group <name>` (`cherryPick.groups`). Show the PR links. No `git checkout`, `git cherry-pick`, `git log`, `aihub pr create` or `--help` yourself. Example: "cherry-pick PR 42 naar release/1.2" -> `aihub cherry-pick --from 42 --to release/1.2 --summary-text "Zet de fix ook op release 1.2."`

Own branch behind its target: `aihub branch update` (any git remote; it prints the target and why). The user names a branch ("werk bij vanuit staging"): `aihub branch update --target staging`. The printed target is not what the user meant, or a `hint:` names it: run again at once with `--target <meant>`; never ask.

### Release (/release)
`aihub release plan --stories 12,13 --target main --also-cherry-pick-to staging --out plan.yaml`; show the plan, ask once only when something was skipped; `aihub release run --plan-file plan.yaml`. Options, environments, batches: [release](references/release.md).

### Another repository
`aihub repos list --filter billing`; needed and not cloned: `aihub repos clone billing-api` (also outside a repo: it finds it in Azure DevOps or reuses the clone on this PC; a bare clone too; never ask for a path or to open a clone; a story link outside a repo: `aihub story start <link>` makes its worktree), then work in the folder it prints with your own tools; say which you cloned and where; clone nothing nobody needs. Where is it: `aihub search all "<text>"`. Without a clone (read, ask, change): [remote](references/remote.md). Port a change or test resources: [cross-repo](references/cross-repo.md).

### Worktree sets
Several repositories on one branch, a set per story, switching a repository in a set: skill `worktrees`.

## What the CLI fills
Branch names, merge commits, ordering, protected-branch checks (`branches.protected`), PR title, description and story link; project, remote URL, default branch and clone folder (never ask for URLs); repositories, path maps and the test target from `team.yaml` (`repositories[]`, `crossRepo`).

## If it fails
Conflict: nothing is pushed; resolve it with your own git tools, then rerun. Not signed in or clone refused: `aihub doctor`. Unknown repository name: show the list, pick the closest only when unambiguous. Never invent branch names, ids or links; never force-push.

Rules: direct commands, 0 questions (unless a reference names one). Prose goes in files (`--body-file`). Local git with your own tools. Content in the team template's language.
