# Changelog

One `## <version>` heading per release, one bullet per change. `aihub update` shows the bullets between the old and the new version.

## Unreleased

- `aihub fabric run --item A --item B ... --wait` (or `--items A,B`): several items in one call, waited for together, one line per item (status, duration, job, short cause), exit code the worst. Pipelines start at once; notebooks at most `fabric.maxParallelSpark` (team.yaml, default 6) at a time, and a start the capacity refuses (430) waits in the queue with a back-off instead of failing. Skills test-run and fabric and the story-test-fabric prompt start independent tests in one call; `aihub fabric plan` prints the one call for the independent items. `aihub pr data-diff` measures all tables in both workspaces at once (`dataChecks.maxParallelQueries`, default 15; throttling retried).
- `fabric.sqlRoute: auto | livy | endpoint` (team.yaml; one PC: `AIHUB_FABRIC_SQL_ROUTE`): `aihub fabric sql` and the PR data diff read lakehouse data through Livy where the SQL endpoint (port 1433) cannot be reached; `auto` falls back to Livy and remembers it 12 hours on that PC, `livy` never tries the endpoint. A warehouse gets one clear message; an ACC/PRD lakehouse through Livy shows the facts and runs after the user's yes (`--yes`); `aihub doctor` shows the route. Livy asks a full trial capacity again (430).

## 1.12.1

- Run End to End no longer stops on "missing team setting workItems.states.active": an unambiguous active/finished state is taken from the process (Agile: Active/Resolved) and said; `stories start --active-state <state>` picks one, and a real doubt returns `key` and `choices`.
- The run state of a story is the set's file right after the set is made (the scan of this PC is refreshed), so "Agent waits for you" and Stop Run see the agent.
- Markdown links in work item text become real links (a story or bug made from a file links to it).
- `storyPrompt` carries `fabricWorkspace`.
- The agent launch works with opencode 2.0 preview, which has no `--agent`: `--prompt` alone and `default_agent` in the task folder's opencode.json (also "Fix" from a toast).
- A story and the repository in different projects of one organisation are normal: only another organisation is an error; the story keeps its own project and process states, branch and PR go to the repository's project.

## 1.12.0

- `aihub search all <text>`: Search Everywhere over Azure DevOps (work items, pull requests, repositories, files, code, wiki, pipelines, builds), ranked like PyCharm; `--kinds logs` finds an earlier error in pipeline logs (with a disk cache).
- `aihub wiki update start|read|write|diff|apply|discard|list`: update wiki pages with the context of a story, PR or file (publish per page with a conflict check); `aihub wiki browse delete` names the subpages it removes.
- preflight: bash steps on Windows, no expanded secrets left in `_temp`, scripts in a private per-run folder outside the repository. since-green: branch commits belong to their PR, the environment workspace without `--workspace`, one commit query.
- Stories and Run End to End: default prompts from the installed package (a clear error instead of an empty prompt, `text` in `prompt list --json`); story actions without the extension; an item's own project for everything about it; `waiting`/`waitingFor`/`planFile` in the run state; `typeExists` in `stories form`; Azure DevOps-only commands work outside a git repository.
- Change with Agent: `couldNotRun` for tests that cannot start, `tests.setup` in the copy, one rule to read criteria, plain-text commit and PR titles, a better TASK.md.
- A set or worktree only counts as a working folder; recent items in build/test worlds, temp or `.git` folders are skipped.
- `aihub fabric branch-workspace [--branch B] [--names-only] [--json]`: the workspace of a feature branch by the team's exact names from team.yaml (`found`, `none`, `ambiguous`, `skip` for main and staging, `unconfigured`); `--names-only` makes no Fabric call. Fabric Workbench and PyCharm Git ask it, so "Open Fabric Workspace" follows team.yaml. A test pins the prefix pitfall: `feature/x-nows` never gets the workspace of `feature/x`.

## 1.11.0

- `aihub fabric deployed --workspace W` says which commit runs in a CD-filled workspace (the newest CD run on the environment's branch whose deploy stage succeeded, its PRs, stories and other repository versions); `aihub fabric failures --since-green` adds what was deployed between the last green and the red run, with the commits, the touched Fabric items and a list of suspects. team.yaml: `fabric.environments.<ENV>.workspace` and `deployedBy {pipeline, stage}`. See docs/since-green.md.
- `aihub preflight`: runs a chosen subset of the team's CD deploy-job steps on this PC, from the pipeline YAML itself (`script`, `bash`, `pwsh`, `PythonScript@0`, `PowerShell@2`, `Bash@3`, `- template:` includes), in a snapshot of the working tree with uncommitted files, next to the source repository at `origin/<ref>`. Three levels: local (default, no token), `--plan` (+ steps that read the branch's feature workspace) and `--apply` (+ steps that write there; never test, ACC or PRD, `refuseWorkspaces`, `--yes` for a destructive plan, waits while the CD runs). `$(Var)` and `${{ parameters.x }}` expansion, `##vso[task.setvariable]` between steps with secrets masked, conditions, `blocked` for a variable nobody can fill, drift (unknown, missing, renamed, changed steps), a write-call check of read steps, `--step`, `--dry-run`, `--json`. `aihub preflight steps` lists the steps of a job to fill the new `preflight:` block of team.yaml; skill `preflight` and `/preflight`. See docs/preflight.md.
- `aihub guidelines show --paths <files>`: the rules for the files about to change (AGENTS.md nearest first, CLAUDE.md, copilot instructions, .instructions.md by applyTo, team.yaml guidelines), short and de-duplicated with the source. `aihub guidelines check`: the changed lines of the branch, the team's linters on them (`guidelines.linters`), exit 1 on a violation. New skill code-guidelines, used by implement, story-run, pr-create and the team prompts.
- `aihub pr create` uses `pullRequest.title` from team.yaml (`{storyId}`, `{storyTitle}`, `{branch}`); `--title` still wins.
- Ready for colleagues without the extension: `aihub skills install` also writes the Copilot slash commands into VS Code's user profile; new skill `remote-repos` (search, Change and Ask with Agent without a clone); a five-step start in docs/onboarding.md.
- The language is never assumed: without `language` in team.yaml the defaults are English (prompts, PR criteria section, empty sections); `aihub doctor` warns, `team setup` leaves it open and `init` asks for it first. A Dutch team adds `language: nl`.
- Skill code-guidelines: do what a finding asks, never reword code only to silence a linter; a rule that overrides the task is reported.
- `aihub browse change verify`: lint and the tests of a change in a temporary shallow copy, removed afterwards; nothing is pushed.
- Create Pull Request from a change writes the description by the rule of `aihub pr create` (title, summary, changes, the last verify, criteria). Unproven criteria ask before the push: `--draft`, `--anyway` or test first (exit 5); the team file comes from the branch the change starts from.
- Release notes: docs/releases/1.11.0.md.

## 1.10.0

- Team settings: `aihub team show --json` gives the whole Team settings page in one read (which team.yaml applies, every key per repository with its explanation, overrides, templates); `team validate` (errors with line and fix), `team preview --template pr|story|bug|commit`, `team edit` (a new branch and a pull request in the team repository, never main) and `team init --from-pack | --team-repo`. Repositories without their own team.yaml use the team repository once one is set. The schema documents `teamName`, `worktrees`, more `workItems` keys and two Fabric keys.
- Run End to End: team prompts with `/story-*` and `/bug-*` commands, acceptance criteria with how tested and proof and a status per criterion, the criteria section in the PR, run progress, YOLO with fixed limits, and the bar bridge; a Bug has no acceptance criteria.
- `browse file` never downloads a binary or a file over 5 MB; folder sizes; text search without Code Search in the clones on this PC.
- `aihub browse change`: Change with Agent without a clone (a workspace per change, diff, push as one commit on a new branch with a PR, fixed limits).
- `browse search --scope` over several projects and repositories; `aihub browse ask` (a read-only question over that scope, counted reads, proposals, apply as changes on one branch name); `browse related` (the tests and users of a file).
- `aihub branch update` works with any git remote, names the target and why, says "already up to date with <target>", and hints `--target staging` when another target was chosen.
- A feature branch cut from staging keeps staging as its derived target, also when main was on the same commit or was merged into it.
- Stories: the board column per item, a count per column, the total of a list, and the team's areas when the saved area is the project root.

## 1.9.0

- `aihub wiki browse`: the engine of the wiki browser (tree, page with the work items it names, publish with a conflict check, history, diff, move to another parent), for a project wiki and a code wiki.
- `aihub stories`: the engine of the story browser (teams, areas, iterations, my/sprint/backlog lists, board, new, show, edit with a conflict check, comments, tasks, refine).
- Pipeline runs can be read, rerun and cancelled per project (`--project`), also in a folder without a repository; drafts carry `keepBranch` and `createdAt`.
- `aihub worktree open --from-for repo=target,...`: the base of a new branch per repository (the engine of New Set, Open as Set and Add Repository).
- The clones of `aihub browse` come from the same scan as the bar (Folders to Look In).
- Lean pull requests: `aihub pr create`/`pr update` and the pr skills keep only the team template's headings, no process noise.
- A set file with `story` as `{ id, title }` or without a `branch` reads as a set.

## 1.8.2
- Open Story by number names the branch after the title (read first): feature/<id>-<slug>, feature/<id>-story without a title, never a dash at the end; the folder follows. One slugify for the CLI and the extension; ß is ss.
- `aihub pr create`: a branch already on origin gets origin/<branch> as its upstream, so it no longer shows commits to push after the pull request.
- `aihub status`: the story title kept in the set file when the work item cannot be read, instead of "(unknown)".
- The engine of the pipeline browser: `aihub browse pipelines|pipeline|run-plan|run|artifacts|artifact-files|artifact-open|draft-create|drafts|draft-delete`. Release notes: docs/releases/1.8.2.md.
## 1.8.1
- Diagnose failures with a representative check before queuing a full run. Explicit monitoring continues to an observed outcome. Pipeline reruns retain template parameters and pin the source revision.
- Generic PR templates and skills link expectations to observations. Optional migration, rollout and review sections appear when filled. Section updates prefer an exact heading and reject oversized descriptions before sending.

## 1.8.0
- Pipelines for the bar: `aihub pipeline list` (a red run carries its failed stage, step and tests; "today" over the whole set; red-run facts read once and kept in `~/.aihub/pipeline-red-runs.json`), `pipeline show --run N` (stages, jobs, steps, trigger, parameters, variables without secrets, a summary in plain words), `pipeline log`, `pipeline poll` and `pipeline run-again --run N --plan | --changes-file F`. A retried stage no longer counts its tests twice.
- A repository is its remote: one rule for which clone wins (preferred, last used, first folder to look in, shortest path), shared with the extension; a clone is found by its remote or a loose folder name; when none is found the failure says so in one sentence.
- No child process of the CLI inherits `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE` and the other repository variables (git, dbt, test commands, robot, python, hooks); an explicit `GIT_INDEX_FILE` is kept; `core.bare = true` in a main clone is explained with its repair.
- Story refine and work item create write into the main text field of the type (Repro Steps when the type has it); a missing team template is asked again after ten minutes, `--refresh-template` asks at once.
- Every failure message in one plain sentence. Release notes: docs/releases/1.8.0.md.

## 1.7.0
- The engine for the story-set buttons in the title bar (AI Context Hub 3.6.0 with PyCharm Git 0.28.0): `aihub recent`, `aihub worktree list --all`, a file-only scan of the PC (clones, sets, where each branch is checked out, branch names per clone; OneDrive and network folders only when listed; says when the scan was cut off) and `aihub story branches` that also finds branches with only the story number in their name.
- One story is one set: `worktree create` keeps the branch of an existing set and writes no second set file next to an extension set; removing a set removes only that set, from any folder, and never a workspace file outside the set.
- The Explorer folder name `<repo> (<branch>)` and `repos[].branch` follow the real branch of every repository, also after `git switch` outside aihub (files only, atomic, only when the value differs).
- Ignored local files (`.env`, notes) are copied to `<git dir>/aihub/backup/` before a worktree is removed or recreated; build and cache folders are left out; too much to copy refuses unless `--discard-local-work`.
- `aihub branch switch --existing move|reuse|recreate` keeps one entry per repository: the chosen worktree takes the repository's own entry and folder; an old worktree that is not clean stays on disk as a loose folder next to the set, said in the one note.
- Set files are written atomically under one lock, read with a BOM or as UTF-16, never overwritten when unreadable; the registration of a worktree on a drive or share that is not there is never pruned.
- `aihub comments threads [--pr <N|repo:N> ...]` (threads of one or more pull requests for editors: position, outdated, anchor, suggestions, `me`) and `aihub comments reply ... --return-threads`.
- `aihub repos ado` reads every repository of the organisation in one call when team.yaml names no projects.
- One target-branch rule per repository (team.yaml, set file base, the branch it was cut from, staging, origin/HEAD, main); `--target` only when sure.
- `aihub pr impact` and concrete user actions in PR sections; vague action text is refused (`--as-is` overrides). Release notes: docs/releases/1.7.0.md.

## 1.6.0
- `aihub branch switch --repo <r> --branch <X>`: one repository of the set you are in on another branch, in its own worktree (`git switch`); the folder, the workspace file and the other repositories stay and no window opens (`the window stays as it is: 3 repositories, repo-b now on X`). `worktree open --repos` with only some repositories of the set does the same; `--new-set` still makes a new set. Uncommitted work: nothing switches and the line gives the choices.
- The CLI reads and writes the sets of the VS Code extension too (`.worktree-set.json`, schema 1, nothing renamed): `status`, `--all-repos`, `worktree list`, `branch switch` and `worktree add|drop|repair` work in them, and a switch updates that file and its workspace folder names, so the Worktree Sets view stays right.
- A repository of a set can have its own branch: optional `repos[].branch` in both set files (older files stay valid); `worktree open|create --branch-for repo-b=<branch>`; `status` (`set.branches`), `worktree list`, `resume` and the `--all-repos` table show it.
- `aihub worktree add --repos d [--branch X]`, `worktree drop --repos d` (uncommitted or unpushed work keeps the worktree, and it is reported) and `worktree repair` (the worktree of a repository added to the set file by hand, also with only a name; `status` names such entries). The set file and the workspace file are updated in one go; the window stays.
- A branch whose worktree already exists elsewhere: `worktree create|open|add|repair`, `story open` and `branch switch` stop before anything changes with one question line and three ready commands (exit code 3; `--json`: `needsChoice`): `--existing move` (recommended: `git worktree move` into the set, work goes along, checked and put back when it went half), `--existing reuse` (as before) or `--existing recreate` (the old worktree removed, folder links first; uncommitted work only with `--discard-local-work`, after a patch backup under `<git dir>/aihub/backup/`). No question when it is already in the set, in the main clone, or a registration without a folder (pruned). Personal preference: `aihub worktree when-exists ask|move|reuse|recreate`. Skill `worktrees`: one question, or the choice the user already said. Release notes: docs/releases/1.6.0.md.

## 1.5.0
- `aihub commit`: a git hook that stops the commit or the push is explained: which hook, the failed checks (pre-commit table, or the error lines of any other hook), their first lines, the files the hook changed itself, and the full output in `<git dir>/aihub/last-hook-output.txt`. The choices are printed as commands: fix and run again, `--skip-hooks <ids>` (new, the pre-commit hook ids) or `--no-verify`. Hooks that only reformatted files get one automatic second try. After a pre-push failure the commit stays; the same command again only pushes.
- Red pipeline runs are facts, not an order to stop: `pipeline logs --failed` no longer prints `STOP after 3 red rounds`, the skills `pipeline-fix` and `story-run` no longer refuse on a count, and the agent text says the user's "ga door" or "override" beats any stop rule. Still refused: force-push, a direct push to a protected branch, ACC/PRD. `--json`: `stop` is replaced by `note`.

## 1.4.0
- Guided team.yaml: `aihub team setup` detects what it can (git remote, origin/HEAD, branch names, work item states, branch policies, the target of recent PRs, the PR template; Fabric workspaces only with a token at hand), writes a commented proposal and lists only the open questions with their `aihub team set` command; `aihub team set <key> <value>` changes one key and keeps comments; `aihub team show [--missing]` shows each value with its source. `aihub init` without team.yaml runs the setup first.
- A team setting aihub can only guess stops the command before anything is created, with exit code 3 and one `missing team setting ... aihub team set ...` line (story states with two candidates, the Fabric workspace, the PR target on a tie). `aihub doctor` lists such keys and whether a Fabric token is at hand.
- Without a target in team.yaml, `pr create`, `branch update` and `learn change` use the branch the feature branch was cut from (local git, closest merge-base) and say so: `target: <branch> (derived from the branch point)`.
- `aihub <command> [<sub>] --help` and `-h` work for every command, at most 600 bytes with one example; an unknown command or subcommand gets "did you mean" (at most three); a parse error shows only the one usage line. `--json` output is one line.
- Templates: a fixed lookup order for story, Bug and Task templates (team.yaml, the team pack, the team's work item template in Azure DevOps, built-in) and the template source in every result line; PR templates are also found under another letter case.
- `story start` checks the state before it creates, pushes or links anything and stops after starting; `story show` keeps hand-written text outside the template headings; `story start|link|finish` take a positional id.
- `aihub status` is the one call to resume (last aihub step and the latest note of this branch); `status --resume` shows only this branch.
- `pipeline logs --failed` prints the real `##[error]` line second; `pipeline timeline --failed` adds the log error of a task with only an exit code; new `aihub pipeline rerun [--run N]` finds or queues the run after a pushed fix and watches it.
- `review prepare` creates the findings folder; `probe api --get <docs url>` returns the page content; `learn` reads PowerShell-written (UTF-16) JSON and explains a change in one call.
- Fabric: `fabric logs --job` prints a digest (failed cell, exception, likely cause, error excerpt) instead of the whole log; `run --wait` and `status --wait` end with the cause; new `item edit`; `git commit --message` or no message; `failures --item`; a missing driver log is read a second way and never hides the cause; `fabric help` is one short screen.
- Agents and skills: long jobs run in the main chat (the runner only on request); aihub is on the PATH, an unreadable skill file means `aihub <command> --help`; done is done, no closing question; do not read team.yaml. Release notes: docs/releases/1.4.0.md.

## 1.3.0
- `aihub worktree cleanup [--json] [--repos a,b] [--no-size] [--offline]`: every worktree of this repository and your repo groups with size, last activity, uncommitted and unpushed work, merged, the pull request and the story of its branch; finished worktrees without local work are preselected. `--remove p1,p2 [--delete-branch]` removes them safely (folder links first, never --force, never local work) and says how much space was freed.
- `aihub robot local [--json] [--command --file f --test t --env e]` and `aihub robot result [--since ms] [--dir d]`: the local Robot run behind the VS Code button (the team's runner or `python -m robot`, the repository's venv, only the test environments of team.yaml `robot.environments`) and its result (counts, failing tests, log.html, report.html). team.yaml: `robot.runner`, `robot.environments`.
- `aihub repos local [--root] [--json]`: the clones under the repos root (two levels deep) plus the known ones, with branch and origin read from `.git/HEAD` and `.git/config` (no git process per repository); linked worktrees are left out.
- `aihub repos ado [--refresh] [--json]`: every repository of the projects in team.yaml `projects`, else of every project you can see, joined with its local clone (same origin, else the same name under the repos root); cached four hours.
- `aihub repos clone --repos <project/name>[,...] [--root]`: clones into the repos root (`--root`, team.yaml `reposRoot`, else the folder of the current repository); an existing folder is never touched; per repository its status and git's own error. `--name` keeps working.
- `aihub worktree groups save <name> --repos ... --team`: saves the group in `repositories[].groups` of team.yaml and keeps its comments (commit the file).
- An az token in its last 15 minutes is renewed in a detached `aihub token refresh`, so no command waits for az (3-12 s on a slow laptop). Release notes: docs/releases/1.3.0.md.

## 1.2.0
- `aihub doctor --perf [--json] [--paths a,b]`: the Performance Advisor engine (read-only measurements: node and git start, a scan probe, the performance log, Defender/Windows Search/drive facts without admin, per repository OneDrive, network drive, indexing, file count and git config) with one finding per cause, each with evidence, change, risk and undo; `--apply <id>` / `--undo <id>` for your own settings, admin changes only with `--elevate` (one UAC prompt), `--dry-run`.
- `aihub worktree open --story <id>`: a set for a story also when the story number is not in the branch name; the worktrees go to the story folder and the branches are linked locally with the star (used by New Worktree Set in the VS Code extension 3.3.0). Skills unchanged since 1.1.0. Release notes: docs/releases/1.2.0.md.

## 1.1.0
- `aihub story branches`: the branches of a story per repository with Development links in Azure DevOps, one star per repository, labels, old/parked, the story folder layout and the story title in `story-worktrees.json`; safe remove and move of a worktree (folder links removed first, never `--force` over local work).
- `aihub status` starts three git processes instead of six: `rev-parse --show-toplevel --git-common-dir` and one `status --porcelain=v2 --branch` (branch, upstream, ahead, changes) plus the remote; `rev-list` only for a branch without an upstream (about 0.95 s became about 0.49 s without a sign-in).
- Every aihub run loads only the module of the command it runs (`aihub --version` 0.41 s became 0.28 s).
- `aihub worktree branches --json` gives `current` (the branch most repositories are on); `aihub worktree open --window none` opens nothing (the VS Code extension opens the workspace itself); `--mode switch` from inside a set switches the normal checkouts, not the set; the workspace file sets `terminal.integrated.cwd`. Release notes: docs/releases/1.1.0.md.

## 1.0.9
- Faster `aihub status` without a sign-in: az is skipped when it has no signed-in account, a failed az or git credential attempt is remembered for a few minutes (until the az login changes), a refused PAT stops after the first read. The answer says `signedIn: false` with one warning instead of a warning per read (7-12 s became ~0.6 s).
- `aihub bar --json [--fabric]`: everything the VS Code status bar shows (status, checks of the active PR, Fabric failures and logs, watching, events) in one process; git reads are shared within it.
- With `AIHUB_PERF_LOG=<folder>` (set by the VS Code extension) every network call (host, path without query, status, duration), child process and the start-up time of a run go to `aihub-cli-perf-<day>.jsonl`; `aihub doctor` shows where the extension's performance log is. Release notes: docs/releases/1.0.9.md.

## 1.0.8
- `aihub worktree open --group <name> | --repos a,b,c --branch <b> [--from <target>] [--mode worktree|switch] [--window new|this] [--json]`: several repositories on the SAME branch at once. An existing branch (local or origin) is used, a missing one is created from `--from` or the repository's team.yaml `defaultTarget` (local only, not pushed); mode worktree leaves the normal checkout alone, mode switch refuses a repository with uncommitted changes and continues with the others; one `.code-workspace` with all folders opens in one VS Code window; one table row per repository. `aihub worktree groups list|save|remove` (personal, `~/.config/aihub/groups.json`; team.yaml `repositories[].groups` also works), `aihub worktree branches --group X` (where a branch exists, e.g. 2/3), `aihub worktree remove --branch <b>`.
- Quiet background on Windows: every child process (git, az, node, the toast PowerShell, `aihub open`) is started through one wrapper with `windowsHide: true`, the toast and the logon entry run PowerShell hidden and non-interactive behind `conhost --headless`, and the `aihub://` handler has no console. No window pops up or takes focus while following a pipeline.
- Fewer toasts: one toast per poll round ("aihub Â· 3 nieuwe dingen: !42 2 comments Â· review gevraagd op !51") with Open and "Stil 1 uur", never more than one per 2 minutes. `aihub watch config --notify all|needed|off` (default `needed`: mentions, review requests, replies to my comments, my red builds; the rest only in `aihub watch events`) and `aihub watch quiet --for 1h|--until 18:00|--off`. Release notes: docs/releases/1.0.8.md.

## 1.0.7
- `legacy remove`: dangling links removed as links, a running old Hub core holding the jar is stopped first, a half-removed package is still detected.
- `fabric kql|dax|graphql --item` match only their own item type; `workspace create --capacity` takes a name. Release notes: docs/releases/1.0.7.md.

## 1.0.6
- `/leer` saves a lesson for questions without a PR; `learn validate|save` no longer crash on facts without `files`.
- `learn change --branch` compares with the real target (active PR target, then team.yaml defaultTarget).
- `learn item` shows template jobs/steps of a pipeline yaml. Release notes: docs/releases/1.0.6.md.

## 1.0.5
- `aihub pipeline approvals approve|reject` now refuses ACC and PRD approvals even though the Azure DevOps answer names no environment: the environment is read from the run's pipeline YAML, and the command refuses when it cannot tell (give `--allow-env <stage>` only when the developer asked for that stage).
- Pipelines proven live in ferron-test: `pipeline artifacts --download` now downloads pipeline artifacts (published with `publish:`) from the artifacts host, `pipeline approvals list|approve|reject` finds the environment of an approval (through the run timeline) so the ACC/PRD guard sees its real name, and `pipeline env checks` prints an approver known only by id.
- Learn, slices 3 and 4: `aihub learn diagram --kind architecture|lineage|repo|flow` (Mermaid from facts only), `learn flow|glossary|week|onboarding|item`, iDiagram push (`--idiagram` import with Play story, `--board/--story` rich boards via /boards/build; base URL from AIHUB_IDIAGRAM_URL), `aihub learn level set junior|medior|senior` and `aihub learn after-pr on|off` (one-line lesson offer after `pr create`/`story finish`, off by default).
- The Fix button of a toast starts a NEW opencode session in the repository with `--agent aihub --prompt "/fix <run-url>"` (it used to resume another project's session).
- VS Code extension 3.0.0 released alongside (GitHub release vscode-v3.0.0): compact bar, chat actions with the aihub agent, review threads, Branch menu, Worktree Sets, Learn view. Release notes: docs/releases/1.0.5.md.

## 1.0.4
- Learn, slice 2: personal store `aihub learn save|list|show|forget|concepts|quiz` (~/.config/aihub/learn, nothing in the repository) and, in the VS Code extension, the Learn view, a lesson page with rendered Mermaid pictures and a guided tour.
- Learn, slice 1: `aihub learn change|repo|validate` (facts of a change or repository as JSON in about a second: hunks, changed names, callers, tests, dbt lineage; schema check of a written explanation), skill `learn` and `/leer` that write the lesson with Mermaid pictures first. See docs/learn.md.
- dbt support: `aihub dbt detect|check` (project, adapter, versions, setup problems), `aihub dbt <build|run|test|compile|seed|snapshot|show|ls|deps|debug|parse|retry|freshness|docs|run-operation>` on the local dbt CLI with selectors, `--state`/`--defer`, compact output and `--json`; `aihub dbt failures` (failed test, compiled SQL, first failing rows), `aihub dbt lineage`, `aihub dbt impact [--base] [--state <dir>|auto] [--write]` (changed models, downstream models, tests, exposures, Fabric items; code-owned PR section), `aihub dbt yaml check|scaffold` (model entry or unit-test skeleton). `aihub test changed` plans dbt builds for changed models (`tests.dbt` in team.yaml). New skill `dbt` with a reference; implement, pr-create and test-run point to it. Writes on a Fabric adapter stay behind `aihub fabric dbt run --workspace`.
- Feasibility mode: skill `feasibility` and slash commands `/kan-dit` and `/can-it` research whether an idea is possible (docs, community, live probes) and answer with a fixed report (Verdict, Hoe, Bewijs, Bronnen, Grenzen, Inschatting, Open vragen). New subagent `aihub-researcher`. New read-only `aihub probe fabric endpoint|capacity`, `aihub probe devops feature`, `aihub probe api --get <url>` (YES/NO/UNKNOWN with the raw status, never item contents) and `aihub research save --file report.md [--wiki <page>]`. See docs/feasibility.md.

- The opencode `aihub` and `aihub-runner` agents allow by default (shell commands, edits, reads, web fetches) and deny only a short dangerous list (force pushes, direct pushes to main/master/staging/release/*, `rm -rf /*` and `~*`, `az ... delete`, `curl | sh`; `git reset --hard` asks); `aihub-researcher` stays read-only. `aihub skills install` prints the matching auto-approve settings for Copilot/VS Code, Codex and Claude Code (documented in docs/agents.md). Every aihub agent says never to use the old `hub` CLI; `aihub doctor` reports `legacy-hub` (the old hub CLI, skills, rules, hooks still installed) with the fix `aihub legacy remove --dry-run`, and `aihub skills install` warns the same.
- Azure DevOps test plans and artifacts: `aihub testplan plans|suites|cases|points|outcome|runs|results|create-plan|create-suite|create-case` (plans, suites tree, cases, points with outcome counts, test runs and results of a build with the failures first, create and set outcome) and `aihub artifacts feeds|packages|versions` (read only). `--json` everywhere, writes `--dry-run`. New skill `devops-boards` (work items, boards, test plans, artifacts).
- Fix memory: `aihub fix known [--run <id|link> | --error "<text>"]` looks the error up in the team's `known-fixes.md` (team pack, `.agents/skills/_shared/references/`), matching the error line without numbers, ids and paths; `aihub fix remember --error "<line>" --fix "<1-3 lines>"` proposes a new entry as a pull request from a throw-away worktree (nothing is stored silently, your checkout is untouched). The pipeline-fix skill asks `fix known` first and offers `fix remember` after a non-obvious fix. `aihub team learn "<rule>"` proposes a team rule the same way (first file under `guidelines:` in team.yaml, else `team-knowledge.md`). `aihub crossrepo impact --from <pr|sha>` maps the changed files through `crossRepo.pathMaps` and `repositories[]` and says which files exist in the local clones of the other repositories (read-only).
- PR helpers: `aihub pr comment --closed --title ... [--link-section Resultaat]` (a detail comment as a closed thread, linked from a section), `aihub pr tests add --from-run|--from-robot|--from-fabric-job` (an honest row in the PR test table from the real run) and team.yaml `pullRequest.afterCreate: {storyState, autoComplete}` executed by `pr create` (auto-complete only when the target branch has a blocking policy).
- `aihub watch --run <id|link> | --robot <build> | --fabric-job <workspace/item/job id> [--notify]`: follows one long run in the background (detached like `watch --mine`) and reports the result, with the Fix button (`/fix ...` for the aihub agent) when it failed on a feature branch (not protected, not a PR merge build). The skills pipeline-fix, fabric, test-run and story-run now say "ik volg het op de achtergrond" and use it instead of blocking on `--wait` or `pipeline follow`, which stay for explicit requests. `aihub fabric run` prints the watch command.
- `aihub fabric logs` without `--workspace` resolves the branch workspace itself (same rule as `fabric failures`).
- `fabric sql` runs natively again on the lakehouse SQL endpoint (tedious 19.2, token audience with trailing slash, `--item <lakehouse>` no longer ambiguous with its SQL endpoint); `fabric spark stop` really stops a session (item id and lower-case item type of the real API) and `--all-mine` is limited to your own sessions.
- `aihub standup [--since yesterday|today|<duration>]`: 3 to 5 lines from your commits, PRs (created, merged, updated), reviews you commented on, builds and story state changes (on a Monday `yesterday` means Friday); `aihub handoff [--to <name>] [--clipboard] [--wiki]`: your open work as a short markdown note (open PRs with votes, threads and build, stories, branches not pushed, running watches, failing runs). Both read-only, in the team language from team.yaml (nl or en); `--wiki` is the one write and only on request. New skill `standup` with `/standup` and `/handoff`.
- Pre-review of someone else's PR: `aihub review prepare --pr N` gives the agent the diff (numbered lines), threads and the file for its findings; skill `pr-review` writes numbered findings (severity, file:line, suggestion) there and shows them; `aihub review post --pr N --pick 1,3,5` posts only the chosen ones as threads on the right lines. Without `--pick` nothing is posted. The old `--comments-file` route is unchanged.
- `aihub watch --mine` also watches your own builds: a failed build on your own feature branch (never main, staging, release) raises a toast with a Fix button; it opens the chat with the `aihub` agent and `/fix <run url>`. New `/fix` command and skill `pipeline-fix` (works without a story): `aihub pipeline logs --failed [--run <id|url>]` prints branch, protected flag and red rounds first and says STOP on a protected branch or after 3 red rounds; flaky or infrastructure causes are reported, not fixed. Fabric runs: `aihub fabric failures`. Release notes: docs/releases/1.0.4.md.
- `aihub release plan --from DEV --to ACC [--out plan.yaml] [--notes-out notes.md]`: what moves from one environment to the next, read only: items new/changed/deleted (Fabric deployment pipeline stages and git), per item the PRs and stories, the cherry-pick list, generated release notes in the team language; `fabric.environments` and `fabric.deploymentPipeline` in team.yaml.
- `aihub pr data-diff [--pr N] [--write]`: read-only before/after numbers (count, nulls, sums, distinct, custom SELECT per table, `dataChecks:` in team.yaml) from the baseline and the feature workspace as a table with deltas and a verdict; `--write` puts it in the PR section "Data before/after". Never ACC/PRD. Release notes: docs/releases/1.0.4.md.

## 1.0.3
- `aihub legacy remove [--yes] [--keep-data] [--keep-settings] [--repos <dir>]`: lists, then removes, everything the old AI Context Hub put on the machine (extension below 3.0.0, `hub` CLI package and PATH entry, its skills, agent, rules block and hooks, data, per-repo `.aihub`, exclude lines and git hook blocks); only what is provably Hub-owned, your own files and hooks stay. See docs/legacy-removal.md.
- `aihub init` also proposes `.github/instructions/<area>.instructions.md` skeletons (`applyTo:` front matter, empty rule bullets, for the file types the repository really has) and a marked aihub block in `AGENTS.md` (created, or appended only when the file has no aihub line); each only when missing. `--no-instructions` and `--no-agents-md` skip them.
- `aihub comments reply --reply "<threadId>:<status>:<text>"` (repeatable, no file needed; an agent whose shell may not write files can still answer threads) and a value that starts with `- ` (a markdown bullet, for example `--append-text "- item"`) is accepted after its option.
- `aihub pr list [--mine|--reviewer|--branch] [--status] [--repo] [--json]`, `aihub pr show --pr N [--json]`, reviewers with votes in `aihub status --json` (`pr.reviewers`) and `aihub watch events [--limit] [--since] [--json]` for tools such as the VS Code extension. Shapes: docs/cli-json.md.
- Optional `aihub` and `aihub-runner` agents for opencode (format follows the installed 1.x or 2.x), GitHub Copilot, Codex and Claude Code (`--client claude`, opt-in), installed by `aihub skills install` (`--no-agents` skips, `--into-repo` writes them into the repository, an edited file is never overwritten); `aihub doctor` reports them. Release notes: docs/releases/1.0.3.md.

## 1.0.2
- `/story-run` slash command; `aihub test changed [--run]` runs only the tests for changed files; skills never run the whole suite locally; `aihub commit` names the git hooks it runs and how long they took, `--no-verify` only on request. Release notes: docs/releases/1.0.2.md.

## 1.0.1
- `pr create` fills an empty Changes section from the commits and an empty Tests section with an honest "not run yet"; the agent's text is never overwritten.
- Skills are self-contained (no `_shared` links), so `npx skills add` gives the same skills as `aihub skills install`. Release notes: docs/releases/1.0.1.md.

## 1.0.0
- First stable release: replaces the AI Context Hub with Agent Skills and one daemonless CLI (no MCP). The 0.1.0 command set plus `watch --mine`, `open --last`, `commit`, `repos`, `crossrepo`, `worktree`, `release`, `review`, `wiki`, `workitem`, `evidence`, `port`, `status` and the full `fabric` family (`logs`, `failures`, `auth sp`).
- Benchmark nl: 42/42 correct with aihub against 28/42 for a plain agent, one aihub call per task, no questions. Release notes: docs/releases/1.0.0.md.

## 0.1.0
- `aihub pr create|update`, `comments get|reply`, `story`, `branch`, `cherry-pick`, `pipeline`, `batch`, `work`, `fabric`, `robot` and the other workflow commands.
- `aihub init` proposes team.yaml and the templates as a pull request; it never overwrites a file.
- `aihub skills install|update|diff|uninstall` copies the bundled skills and slash commands into opencode, Codex and Copilot.
- `aihub doctor` checks sign-in, remote, team.yaml, PR template, guideline files and the installed skills.
- `aihub update [--check]` updates the CLI and the skills; `aihub explain <command>` describes a command step by step.
- `--dry-run` prints the writes (git and REST) a command would do; `--verbose` logs the real calls.
- One-line installers (install.ps1, install.sh, Install-aihub.cmd), docs/self-hosting.md and azure-pipelines.yml for teams that run aihub from their own feed.
- `team-pack/`: the copy-ready team files (also the source of `aihub init`), attached to each GitHub release as aihub-team-pack-<version>.zip.
- guidelines: in team.yaml: repository files the agent reads first.
