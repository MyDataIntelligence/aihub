# Work across repositories

The same change must also land in a second repository whose paths differ, test resources must be copied into another
repository's active branch, or a story spans several repositories. Repositories, path maps and the test target come from
`team.yaml` (`repositories[]`, `crossRepo`). When the sentence names the repositories or target, run the command at once; never ask.

0. What does a change reach? `aihub crossrepo impact --from 42` (PR or sha) lists the files that map into other repositories.
1. Port a change (PR, commits or all merged PRs of a story) with path mapping, into a new branch `feature/<source>-from-<repo>` (a hotfix source: `hotfix/...`) of
   the other repo:

```sh
aihub port --from-repo test-project --from 42 --to-repo test-developers --map dev --pr --body-file pr-body.md
```

2. Test resources into the other repo's active branch, then its pipeline:

```sh
aihub crossrepo test-resources --from-repo test-project --to-repo test-developers --target integration --paths "tests/data/**" --run-pipeline test-developers-robot
```

3. Story spanning repos: `aihub crossrepo status --story 7`, then `aihub crossrepo link-prs --story 7`.

Example: "zet PR 42 ook in test-developers": run the port command, show the PR link and the files not ported.

The CLI fills clone location, default target branch, isolated worktree (your checkout is never touched), path rewriting,
commit message, push, PR template, work item link, related-PR sections. Defaults for `--map`, `--target`, `--paths` come from
`crossRepo`.

If it fails: a conflict means nothing was pushed; the files are named. Port them by hand in a worktree of the other repo with
your own tools. Unmapped files are listed, never dropped silently: add a `--path-map` or tell the user. Protected target: use
`--pr` or another branch.

Rules: direct command, 0 questions. Prose goes in files (`--body-file`, `--message-file`).

# Cross-repo reference

## Commands

| Command | Does |
|---|---|
| `aihub port --from-repo A --from <pr N\|sha,...\|story N> --to-repo B [--to-branch T] [--path-map "src=>dst" ...\|--map NAME] [--strict] [--pr [--body-file F]] [--json]` | Takes the diff of the source in repo A, rewrites the paths, applies it commit by commit in a temporary worktree of repo B on `feature/<source>-from-<A>` (a hotfix source: `hotfix/`; detached; no local branch is left), commits with a message that names the source, pushes, and with `--pr` creates the PR per B's template (story and source PR linked). A story source means its merged PRs in A. |
| `aihub crossrepo status --story N [--json]` | Per repo of the story: branch, ahead/behind, PR status, latest pipeline runs. |
| `aihub crossrepo link-prs --story N [--pr repo!42 ...]` | Writes the section "Gerelateerde PR's" (language `nl`) or "Related PRs" in every PR of the story with links to the others; replaces an existing section. `--pr` adds a PR that is not yet linked and links it to the story. |
| `aihub crossrepo test-resources [--from-repo A] [--to-repo B] [--target BRANCH] [--paths GLOB,...] [--to-path DIR] [--message-file F] [--run-pipeline NAME] [--no-follow]` | Copies the files of repo A that match the globs (tracked, or untracked and not ignored: generated files count) into B's branch in a temporary worktree, commits and pushes there. Then queues the pipeline and follows it. A protected target is refused. |

## Path maps

`src=>dst` rewrites a directory prefix; the longest source prefix wins; `.` is the repository root. Without any map paths stay the same. Files outside every map are reported under "not ported"; `--strict` refuses instead of porting the rest.

## Locating repositories

Repo names and aliases come from `repositories[]`. Order: the current clone, the entry's `path`, a sibling directory whose origin is that repository, else a temporary clone of the same organisation and project (removed afterwards).

## Results

`ok`, `already-applied` (the target contains the change), `nothing-to-port` (no file inside the map), `conflict` (files named, nothing pushed), `refused`, `failed`. `--json` prints the same as one object with `files` and `unmapped`.
