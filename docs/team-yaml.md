# team.yaml

`team.yaml` holds everything the CLI needs to know about one team. It lives in the team repository at
`.agents/skills/_shared/references/team.yaml` and is created by `aihub team setup` and `aihub init` (proposed as a pull
request, never overwriting an existing file). The generic pack never contains team knowledge.

## Guided setup

| Command | What it does |
|---|---|
| `aihub team setup [--refresh] [--json]` | Detects what it can (git remote, `origin/HEAD`, branch names, work item states, branch policies, PR template; Fabric workspaces only with a token at hand), writes a commented proposal when there is no `team.yaml`, and lists only the questions it cannot answer (at most five), each with its `aihub team set` command. |
| `aihub team set <key> <value>` | Changes one key (`workItems.states.active`, `repositories[0].releaseBranches`, ...), keeps comments and order, refuses a change that breaks the schema and any secret. Lists are comma-separated. |
| `aihub team show [--missing] [--json]` | The value aihub uses per key and its source: `team.yaml`, `detected` (sure or guess, and from where) or `default`. |
| `aihub team show --json [--no-detect] [--repo <r>] [--refresh]` | The Team settings page in one read: which team.yaml applies (the team repository or the repository's own file, its commit), every key per repository with its group and one-line explanation from the schema, the values that differ per repository, the templates with their path and where aihub looked. `--no-detect` skips the detection of `values`/`questions`. |
| `aihub team validate [--file f] [--json]` | YAML errors, unknown keys (with the closest key) and wrong values (`mergeMyBranchFirst: ja`) as errors with line and fix; a template path to a missing file and a missing required key as warnings. `--schema` prints every key with its explanation (for an editor's key help). |
| `aihub team preview --template pr\|story\|bug\|commit [--repo r]` | The template filled with the real data of this branch, through the same code that writes the real thing (`pr create --dry-run`, the story, the commit format), and where each value came from. Nothing is created. |
| `aihub team edit [--template k] [--content-file f --branch feature/... [--title t]]` | Where the file lives; with `--content-file` one commit on a new feature branch and a pull request in the team repository (the repository browser's save), never on main; a team.yaml with errors is refused first. |
| `aihub team init --from-pack [--repo r]` / `--team-repo <project>/<repo>\|<folder> [--everywhere]` | Team pack as a pull request in that repository (`aihub init`), or point this set (or every repository) to the team repository: repositories without their own team.yaml then use its file. The file is read once through the API and kept in the config folder (`team-source.json`, `team-copy/`), read again after 10 minutes or with `team show --refresh`. |

A command that needs a key `team.yaml` leaves open uses a sure detection silently. When it can only guess (two
InProgress states, for example) it stops before it creates or changes anything, with exit code 3 and one line:
`missing team setting workItems.states.active (found: Doing, Review): ask the user, then run: aihub team set workItems.states.active "<value>"`.
Detections are cached for a day in the aihub home (`team-detect.json`); a key that is in `team.yaml` costs no detection at all.

Where a branch goes, in this order: `--target` (for a new branch `--from` or `--base`) of the call; the `branches.targets`
pattern that fits the branch name; `repositories[].defaultTarget`. Without any of these, `aihub pr create` and
`aihub branch update` target the branch the feature branch was cut from (local git only, no fetch): of `origin/HEAD`, the
protected branches and what the upstream and reflogs name, the one whose merge-base is closest to HEAD. The result line says
`target: <branch> (derived from the branch point)`. A tie or no shared history stops with exit code 3 and the
`aihub team set repositories[0].defaultTarget` line; `--target` overrules it for one call. `aihub team set` also works
before there is a `team.yaml`: it writes the proposal first.

The documented schema is [`skills/_shared/references/team.schema.yaml`](../skills/_shared/references/team.schema.yaml).
Templates are separate files next to it (stories, commits) or in the repo (`.azuredevops/pull_request_template.md`).

## Synthetic example

```yaml
version: 1                                                      # schema version
language: nl                                                    # language of stories, PR text and comments

azureDevOps:                                                    # where the CLI talks to
  organization: ferron-test                                     # Azure DevOps organization
  project: test-project                                         # Azure DevOps project

repositories:                                                   # repositories of this team
  - name: test-project                                          # repository name in Azure DevOps
    aliases: [tp]                                               # short names people may say
    defaultTarget: main                                         # branch a new PR targets
    releaseBranches: ["release/*"]                              # release branch patterns

pullRequest:                                                    # pull request settings
  template: .azuredevops/pull_request_template.md               # PR template path
  title: "{storyId}: {storyTitle}"                              # PR title pattern
  emptySection: "Niet van toepassing"                           # text for an empty template section
  actionSections: ["Acties voor gebruikers"]                    # optional: template headings listing what readers must do after the merge; `aihub pr create/update` refuses vague text there (files, fields old -> new, how to check); --as-is skips the check. Headings like "Required user actions", "Migration", "Breaking changes", "Acties", "Handmatige stappen" count without this key
  titleReleaseLevel:                                            # optional: the release level in every PR title ("[Release minor] Daily export"); `aihub pr create/update/fill` add it when missing, never overwrite one
    enabled: true                                               # on by default; switch off: aihub team set pullRequest.titleReleaseLevel.enabled false
    format: "[Release {level}] {title}"                         # {level} one of levels, {title} the rest of the title
    levels: [major, minor, patch]                               # allowed levels; a PR-validation script that lists them wins
    targetBranches: ["staging"]                                 # globs of target branches; empty: every PR whose template has a required section (release metadata)
    levelPerChangeType:                                         # change type -> level over the default (feature: minor; bugfix, hotfix, config and other technical types: patch; major only on a breaking change)
      config: minor
  userImpact:                                                   # optional: lets `aihub pr impact` give the facts for the actions section
    audience: "developers who write job YAML for this platform"   # who the section is for
    contractPaths: ["schema/*.yaml", "templates/**"]              # globs of the public contract: a change here touches users
    userFiles:                                                  # where users keep their files; other repositories are searched only when cloned locally (entry path or a sibling folder)
      - repository: jobs-repo
        paths: ["jobs/*.yaml"]

workItems:                                                      # work item settings
  storyType: User Story                                         # work item type of a story
  storyTemplate: .agents/skills/_shared/assets/story-template.md# story template path
  templates:                                                    # optional: Bug and Task templates for `aihub workitem create`
    Bug: .agents/skills/_shared/assets/bug-template.md
    Task: .agents/skills/_shared/assets/task-template.md

branches:                                                       # branch rules
  feature: "feature/{storyId}-{slug}"                           # feature branch pattern
  targets:                                                      # optional: where a branch goes by its name; the first pattern that fits wins
    "feature/*": staging                                        # a feature branch starts from staging and its PR goes there
    "hotfix/*": main                                            # a hotfix branch starts from main and its PR goes there
  protected: [main, "release/*"]                                # branches the CLI never pushes to

cherryPick:                                                     # cherry-pick settings
  groups:                                                       # named sets of target branches
    supported: ["release/1.2", "release/1.3"]                   # group usable as --to supported

pipelines:                                                      # pipelines to follow
  - repository: test-project                                    # repository the pipeline belongs to
    name: test-project-ci                                       # pipeline name
    required: true                                              # a red run blocks the PR
```

## Fields

| Key | Meaning |
|---|---|
| `language` | Language of generated stories, PR text and comments. |
| `azureDevOps` | Organization and project the CLI talks to. |
| `repositories[]` | Repository name, spoken aliases, default PR target and release branch patterns. |
| `pullRequest` | PR template path, title pattern and the text for empty sections. |
| `workItems` | Story type, story template and the states `aihub story start` (`states.active`, default Active) and `aihub story finish` (`states.finished`, default Done) set. |
| `branches` | Feature branch pattern and protected branches. |
| `branches.allowedPrefixes` | The only prefixes of the branches aihub makes in the team's repositories: story and fix branches, port and cherry-pick branches, team-pack and team-rule PRs. Default `[feature/, hotfix/, release/]`. A port or cherry-pick branch is `feature/...`, or the type of its source branch (`hotfix/` stays `hotfix/`); never `port/`, `cherry-pick/`, `bugfix/`, `chore/` or `aihub/`. `aihub doctor` reports a `branches.feature` or `branches.bugfix` pattern outside the list. |
| `branches.targets` | Where a branch goes by its name, for a team whose branch types go to different branches: a map of pattern to target, such as `"feature/*": staging` and `"hotfix/*": main`. In a pattern `*` is any text; the first pattern that fits (in file order) wins. It goes before `repositories[].defaultTarget` and holds for every repository of the team. It is the target of the pull request (`aihub pr create`, `aihub commit --pr`), what `aihub branch update` merges in, and the base of a new branch (`aihub worktree open --branch <new>`, `aihub worktree create`, `aihub story start`): a new `feature/x` starts from `staging`, a new `hotfix/x` from `main`. A branch that was cut from another branch than its target still gets its pull request, with one `note:` line that says so. `--target`, `--from` and `--base` win for one call. One rule: `aihub team set "branches.targets.feature/*" staging`; all at once: `aihub team set branches.targets '{"feature/*": staging, "hotfix/*": main}'`. |
| `cherryPick.groups` | Named sets of target branches for `aihub cherry-pick --to <group>`. |
| `pipelines` | Pipelines to follow per repository. |
| `guidelines` | Optional list of repository files (for example `docs/CONTRIBUTING.md`) the generic skills tell the agent to read first; `aihub doctor` checks they exist. As a map: `files`, `linters`, and the error handling, logging and reuse standard below. |
| `guidelines.files` | A path, or `{ path, applyTo }`: then the file counts only for the files its globs fit (`**/*.sql`). |
| `guidelines.logging` | The team's shared logger: `sharedLoggerModule` (repo path), `sharedLoggerImport` (the import line), `getLoggerCall` (the line that gives a module its logger), `configureInEntrypoint` (the configure call, only under `if __name__ == "__main__"`), `debugFlagEnvVar` (the variable that turns debug on), `payloadsOnlyAtDebug`, `keepPrintStyleInPrintFiles` (default true: a file that already prints everywhere keeps its style), `levels` (what debug, info, warning and error are for), `printAllowedIn` (globs where `print()` is fine). Left empty, aihub finds the repository's own `*log*.py` module, the import and logger lines the other files use, its configure function and its debug variable. |
| `guidelines.errors.messageLanguage` | Default `followFile`: error messages in the language the file already uses (a new file: the code around it); or `nl`, `en`. |
| `guidelines.errors.messageStyle` | How an error message or error log reads. Default: what went wrong (with the value) and what to change (file, key or parameter, a valid example). |
| `guidelines.reuse.preferExistingFiles` | Default `true`: extend an existing file or function first; a new file only when nothing fits, or for a rename. |

Where the rules come from: `AGENTS.md` (nearest first), `CLAUDE.md`, `.github/copilot-instructions.md`, every
`.github/instructions/*.instructions.md` whose `applyTo` fits (globs as in VS Code: `scripts/**/*.py` also fits `scripts/x.py`,
`{a,b}` works), and the files it links to, one level deep, like Copilot reads them (an `AGENTS.md` link only into
`.github/guidelines/`). Of a linked guideline only its `## Rules` section counts when it has one; an indented continuation line
belongs to its rule. About 1500 tokens at most: each source keeps its first rules and names how many more it has.
A rule may carry a check: `<!-- check: forbid "##vso\[" in scripts/**/*.py except scripts/ado.py -->` (or `require`: the
whole new file must match; or `name`: the file name of a new file must match, e.g. `name "^(create|check)_" in scripts/*.py`);
`aihub guidelines check` then notes the changed lines that break it. `aihub guidelines lint` (and `aihub doctor`) names what
keeps rules from the agent: an `applyTo` that fits no file, a dead link, no `## Rules`, a rule over several lines, rules in a
table, a guideline over about 600 words.

### Guidelines that ship with aihub (`guidelines.builtin`)

aihub carries a generic guidelines set: python, structure (a small change, a script per task, generic shared functions; it applies also next to a repository's own Python guideline), logging, testing, azure-pipelines-yaml, yaml-configs, config-schemas,
integration-tests and pull-requests. It names no files, modules or teams. It is on in the team.yaml that `aihub init` writes and in a repository without
team.yaml; a team.yaml from before the set existed (no `guidelines.builtin`) keeps it off, and `aihub doctor` says once how
to switch it on:

```yaml
guidelines:
  builtin:
    enabled: true         # false switches the set off
    topics: []            # empty: every topic; or pick, e.g. [python, logging, testing]
    names:                # optional
      jsonHelper: "`read_json` (src/shared/json_tools.py)"
      jsonHelperModule: src/shared/json_tools.py
```

- On, `aihub guidelines show` and `check` (and so every subagent contract) add the topics whose files are changed; a guideline
  of the repository with the same topic name (`.github/guidelines/python.md`) wins, and `show` says so.
- A rule names a thing with the team's value from `names`, else in general words ("the repository's shared JSON helper"). A
  check marker that needs a name the team did not give is left out; the logger module comes from `guidelines.logging` or is
  found in the repository. Every name is explained in the schema (`aihub team settings` shows them).
- With `linters: [ruff]` the check runs Ruff with the set's extra rules (banned `logging.basicConfig` outside the logger
  module, HTTP only through `names.httpClient`, a timeout on every request, no f-strings in log calls) through a temporary
  config that extends the repository's own; findings count only on the changed lines, and nothing is written in the repository.

`aihub guidelines show` always adds these rules (the defaults where team.yaml is silent), so every agent and every subagent
contract gets them without the user asking. `aihub guidelines check` lists deviations on the changed lines as notes, never as
a failure: `print()` or an own logging setup beside the team logger, a `raise` or error log that says what broke but not what
to do, and a new file next to a file with a similar name in the same folder.

Check the file with `aihub doctor`. Change it through a pull request (see [onboarding](onboarding.md)).

## Tests of the changed files (optional)

```yaml
tests:
  command: "python -m pytest {tests}" # {tests} becomes the quoted test files; default python -m pytest for .py (puts the repo root on sys.path, so top-level packages import), npx vitest run for JS/TS
  map:                             # rules for code the name/import heuristics do not match
    - source: "etl/**"             # changed files matching these globs (a string or a list)
      tests: "tests/etl/**"        # run the repository files matching these globs
```

`aihub test changed [--base <branch>] [--run]` lists the tests that belong to what the branch changed (committed since the merge base with the target,
uncommitted and untracked files) and with `--run` runs only those. Without `tests:` it uses the defaults: for Python `test_<module>.py`, `<module>_test.py` and test
files that import the module; for JS/TS `<name>.test.ts`, `<name>.spec.ts` and specs that import the file; a changed test file runs itself. Code without a test is
listed, docs and config are ignored, and it never falls back to the whole suite: the pipeline runs that.

### Tests on push

When the repository's pre-push hook runs tests through the pre-commit framework (a hook in `.pre-commit-config.yaml` with
`stages: [pre-push]`, or no stages, whose id, name or entry starts a test runner), `aihub commit --push` first runs only the tests
of the changed files itself (as `aihub test changed --run`), then pushes with `SKIP=<those hook ids>`: lint, secrets and format
hooks still run, and one line says how many test files ran and that the whole suite runs in CI. Failing tests stop the push
before the hook starts. The same work that passed already is not run again. A plain hook script that runs tests is left alone
(one note).

A team that wants the same without aihub can let its own hook run only the changed tests. Two examples for
`.pre-commit-config.yaml` (pick one):

```yaml
repos:
  - repo: local
    hooks:
      # pre-commit passes the files changed in the pushed commits; only changed test files run
      - id: pytest-changed
        name: tests of the changed test files
        entry: python -m pytest
        language: system
        files: ^tests/.*test_[^/]*\.py$
        stages: [pre-push]
      # or: the tests that belong to the changed code too (needs aihub on the PC)
      - id: aihub-tests-changed
        name: tests of the changed files
        entry: aihub test changed --run
        language: system
        pass_filenames: false
        stages: [pre-push]
```

## Preflight: the deploy job on your PC (optional)

```yaml
preflight:
  source: { repository: shared-templates, ref: main }   # holds the pipeline YAML and the scripts; default: this repository
  job: cicd/deploy.yaml            # the YAML whose steps preflight runs
  watch: ["jobs/**", "ddl/**"]     # the files this is about
  parameters: { workspaceName: "DEV-test-project {branchName}" }   # ${{ parameters.x }}; placeholders {repo} {branch} {branchName} {head} {lastPushed} {workspace} {workspaceId} {sources} {work} {source}
  variables: { ENVIRONMENT: dev }  # $(X) values preflight cannot work out
  tokens: { ACCESS_TOKEN: fabric, ONELAKE_STORAGE_TOKEN: onelake, SQL_ACCESS_TOKEN: sql }   # only read and apply steps get them
  steps:
    local: [Validate configs]      # no network, no token (default level)
    read: [Get workspace ids]      # with --plan and --apply
    apply: [Publish items]         # with --apply only
    skip: []                       # known, never run here
  apply:
    refuseWorkspaces: []           # globs --apply refuses
    destructive: [{ step: Get workspace ids, pattern: "DROP" }]   # that step's output matches: --apply needs --yes
```

Also `python`, `shell` (bash | cmd | pwsh), `setup` (commands run in the source checkout, once per commit of it and of its dependency files) and `cd.pipeline` (--apply waits while it runs on
the branch). `aihub preflight [--plan | --apply [--yes]] [--step "<name>"] [--dry-run] [--json]` runs the listed steps of the job in a snapshot of the working tree; a step in no list
never runs. `aihub preflight steps --job <path> [--source <repo>]` lists every step with its kind and works without the block. Details: [preflight.md](preflight.md).

## After a pull request is created (optional)

```yaml
pullRequest:
  afterCreate:
    storyState: Review      # the linked story moves to this state
    autoComplete: true      # auto-complete when the target branch has a blocking policy; never bypasses a policy
```

`aihub pr create` does this right after a NEW pull request exists (not when it only updates one). A failure never undoes the PR, it is reported on the result line
("story state not set: ..." lists the states of the process). Without a blocking policy on the target branch auto-complete is not requested, because Azure DevOps would
merge the PR at once.

## PR helpers: detail comment and test evidence

- `aihub pr comment [--pr N] --title "<what>" (--text <markdown>|--body-file f) [--closed] [--link-section <section>]` posts a detail comment as a thread (`--closed`: already resolved) and adds
  `Details: [<title>](<PR url>?_a=overview&discussionId=<thread>)` to the section, so long output stays out of the description.
- `aihub pr tests add [--pr N] --from-run <build> | --from-robot <build> | --from-fabric-job <workspace>/<item>/<job> [--name <n>]` adds one row to the test table of the PR from the REAL run: name, result
  (pass, fail or partial, from the run, with the test counts when Azure DevOps has them), link and duration. The template's placeholder row and the "Not run yet." line make room for it; the same run is
  refreshed, never duplicated; a run that is still going is refused.

## Data before/after in the PR (optional)

```yaml
dataChecks:
  item: lh_orders              # Lakehouse or Warehouse that exists in both workspaces
  itemType: Lakehouse          # Lakehouse (default) or Warehouse
  baseline: DEV-shared         # optional; default: the workspace of the PR's target branch, else the dev workspace
  feature: DEV-anna            # optional; default: the workspace whose fabric.workspaces branches match the source branch
  maxParallelQueries: 15       # optional; queries at the same time (both workspaces together), throttling (429/430) is retried
  tables:
    - name: gold.orders
      count: true
      nulls: [customer_id]
      sums: [amount]
      distinct: [customer_id]
      sql: ""                  # optional custom SELECT (one row, every column a metric)
```

`aihub pr data-diff [--pr N] [--write] [--baseline W] [--feature W] [--json]` runs the same read-only checks in the baseline and the feature workspace and prints a before/after table with deltas
and a one-line verdict. Every table is measured in both workspaces at the same time, at most `dataChecks.maxParallelQueries` (default 15) queries together; a throttled query is asked again. Identifiers are validated (plain letters, digits, underscore), a custom SELECT goes through the same read-only guard as `aihub fabric sql`. It reads through the SQL endpoint
(`fabric sql`) and falls back to Livy (Spark SQL in the Lakehouse), and says which one it used. ACC and PRD workspaces are refused. `--write` replaces the PR section "Data before/after"
("Data vóór/na" for a Dutch team, or `dataChecks.section`) with the table, like Changes it is code-owned.

## Release plan between environments (optional)

```yaml
fabric:
  deploymentPipeline: orders-pipe    # optional: the Fabric deployment pipeline to compare (stage items); without it the plan is git only
  environments:
    DEV:
      branch: develop                # git branch that holds the environment
      stage: Development             # deployment pipeline stage name or order (default: the environment name)
    ACC:
      branch: staging
      stage: Acceptance
```

`aihub release plan --from DEV --to ACC [--target <branch>] [--also-cherry-pick-to <branch>] [--out plan.yaml] [--notes-out notes.md] [--json]` is read only. Git (`origin/<ACC branch>..origin/<DEV branch>`, first-parent commits)
says which Fabric items changed (git-integration folders `<name>.<Type>/`) and through which pull requests and stories (the Azure DevOps merge-commit query, with "Merged PR n" in the message as the fallback).
The deployment pipeline stage items say which items are new (only in the from stage) or deleted (only in the to stage). The result lists per item the status, PRs and stories, the cherry-pick list in merge order,
and release notes in the team language; `--out` writes a plan that `aihub release run --plan-file` can execute (default target: the to-environment's branch). Deploying stays the guarded `aihub fabric deployment deploy`.

### Which commit runs in a CD-filled workspace (optional)

```yaml
fabric:
  environments:
    TST:
      branch: staging                  # the branch the CD pipeline deploys to this environment
      workspace: "Fabric {repo} test"  # workspace display name; {repo} is the repository name
      deployedBy:
        pipeline: cd_pipeline          # the CD pipeline definition in Azure DevOps (name or id)
        stage: DeployTestEnvironment   # the stage that deploys this environment
```

`aihub fabric deployed --workspace W` (or `--env TST`) and `aihub fabric failures --workspace W --since-green` read these keys: the deployed
commit is the newest run of `deployedBy.pipeline` on `refs/heads/<branch>` whose stage `deployedBy.stage` succeeded. See [since-green.md](since-green.md).

## Fabric and Robot (optional)

```yaml
fabric:                                  # optional: every workspace you can access works without this section
  workspaces:                            # optional shortcuts and branch rules (also fixes the environment of a workspace)
    - name: DEV-test-project             # workspace display name
      environment: dev                   # dev | feature | test | acc | prd; acc and prd are never run by the CLI
      branches: ["feature/*"]            # branch patterns whose changes are tested in this workspace
    - name: DEV-shared                   # a second dev workspace for the same branches
      environment: dev                   # same rules as above
      branches: ["feature/*"]            # a branch matching several workspaces is run in each of them
    - name: ACC-test-project             # a workspace the developer runs by hand
      environment: acc                   # refused by `aihub fabric run` unless --allow-env acc
  neverTouchWorkspaces: [orchestration-prd-test]  # aihub and agents never run, write, delete or read anything here
  workspaceGroups:                       # named sets of workspaces for `aihub fabric run --workspaces <name>`
    devs: [DEV-test-project, DEV-shared] # group name and the workspace names in it
    ci:                                  # object form: the same group with a service principal
      workspaces: [DEV-test-project]     # the workspace names in the group
      servicePrincipal: ci-runner        # name of a service principal registered on the user machine (secret never here)
  sqlRoute: auto                         # auto | livy | endpoint: how `aihub fabric sql` reads lakehouse data (livy: never the SQL endpoint)
  branchWorkspacePrefixes: [team data]   # prefixes of per-branch workspaces "<prefix> <branch label>" (`aihub fabric branch-workspace`, `failures`, Fabric Workbench)

robot:                                   # Robot integration tests for `aihub robot`
  pipeline: test-project-robot           # Azure DevOps pipeline that runs the Robot suites
  defaultTarget: feature                 # target used when `aihub robot run` has no --on
  targets:                               # named places to run Robot
    feature:                             # name to say: "draai Robot op feature"
      branch: integration                # branch the pipeline runs on
      mergeMyBranchFirst: true           # true: merge my current branch into this branch and push it, then run
      mustAlreadyContain: [staging]      # branches that must already be merged into it; merged in first when behind
    staging:                             # name to say: "test op staging"
      branch: staging                    # branch the pipeline runs on
      mergeMyBranchFirst: false          # false: run the branch as it is, merge nothing
  suites:                                # Robot suites, one per flow
    - name: orders                       # suite name, passed to the pipeline as parameter `suite`
      paths: ["src/flows/orders/**"]     # path patterns of the flow this suite covers
      tests: ["tests/robot/orders/**"]   # path patterns of this suite's Robot files
```

| Key | Meaning |
|---|---|
| `fabric.workspaces[]` | Optional. Name, optional id, `environment` and optional `branches` patterns (the default workspace of a branch). Without an entry, any workspace the signed-in user can access is used by name or id, and its environment is read from the name (`acc`, `acceptance`, `prd`, `prod`, `production` mark ACC and PRD). Writes and runs are refused in `acc` and `prd` (and `test` when listed) unless `--allow-env` names that environment. |
| `fabric.workspaces[].servicePrincipal` | Optional name of a service principal registered on the user's machine (`aihub fabric auth sp add`). Only the name lives here; tenant, client id and secret are in the user config and credential store. `--sp` and the environment variables still win. |
| `fabric.livyKeepWarmSeconds` | Optional, default 120. Starting a Spark session is most of a Livy query (about 30 of 38 seconds): after a statement aihub keeps the session of that lakehouse open this long, and the next `fabric sql` or `livy run` on it starts at once. A detached `aihub fabric livy reap` closes it when it has been idle that long, and always after an hour. 0 closes every session right away. One PC: `AIHUB_LIVY_KEEP_WARM_SECONDS`. Several queries in one call (`--query A --query B`) share one session; the PR data diff uses one call per workspace. |
| `fabric.maxParallelSpark` | Optional, default 6. `aihub fabric run --item A --item B ... --wait` starts pipelines all at once and Spark items (notebooks) at most this many at a time; a start the capacity refuses (430) waits in the queue instead of failing. When the capacity cannot run that many, the queue absorbs it; a small or trial capacity may set a lower number. |
| `fabric.refreshSqlEndpointAfterCopy` | Optional, default true. After a completed Copy job or pipeline with a Copy activity (`aihub fabric run`), aihub refreshes the SQL analytics endpoint of every lakehouse it copied into (REST `refreshMetadata`: no Spark, works where port 1433 is closed, also in ACC/PRD, which the output says), so a query sees the new tables and rows. `aihub fabric sql` through the endpoint refreshes first when a Copy job wrote into that lakehouse after the last refresh from this PC. By hand: `aihub fabric sql-endpoint refresh --workspace W --lakehouse L`. Livy reads the Delta tables directly and needs no refresh. |
| `fabric.sqlRoute` | Optional, default `auto`. (`aihub fabric sql` reads, adds and changes data — SELECT, CREATE, INSERT, UPDATE, MERGE, ALTER … ADD — and never removes it: DELETE, DROP, TRUNCATE, INSERT OVERWRITE, CREATE OR REPLACE and ALTER … DROP are always refused; a lakehouse is changed through Livy; a change in ACC/PRD asks first.) How `aihub fabric sql` (and the data diff of a PR) reads data: `endpoint` only the SQL endpoint (TDS, port 1433); `livy` a lakehouse only through Livy (Spark SQL over HTTPS) and the SQL endpoint is never tried, for networks where port 1433 is closed; `auto` the SQL endpoint first and, when it cannot be reached from this PC, the same read-only query through Livy, remembered on that PC for 12 hours. One PC can override it with the environment variable `AIHUB_FABRIC_SQL_ROUTE`. A warehouse has no Spark: it needs the SQL endpoint. Reading an ACC or PRD lakehouse through Livy starts a Spark session on its capacity: aihub shows that and runs after the user's yes (`--yes`). `aihub doctor` shows the route in use. |
| `fabric.branchWorkspacePrefixes` | Prefixes of the per-branch workspaces of feature branches: `aihub fabric branch-workspace` (the one rule Fabric Workbench and PyCharm Git ask for "Open Fabric Workspace") and `aihub fabric failures --branch B` look for them ("<prefix> <branch label>", compared without case and punctuation; repository names count as prefixes too). Two workspaces with the same normalised name are ambiguous and give no match. |
| `fabric.neverTouchWorkspaces` | Workspace names or ids where aihub and agents never do anything: no run, no write, no delete and no read, also not with `--override` or `--allow-env`, also not when the developer asks. Every `aihub fabric` command refuses such a workspace before any call, also when it comes in as a link, an abfss or OneLake path or an id; it never appears in a "did you mean", a choice or `aihub fabric workspaces`. An agent never starts, retries or approves an Azure DevOps pipeline that deploys it (as far as `fabric.environments.<ENV>.workspace` and `deployedBy.pipeline` say). `aihub team set fabric.neverTouchWorkspaces "<name or id>, <id>"` sets it and adds an opencode rule that denies shell commands naming it literally (`aihub skills install` does the same). Put the id next to the name: then no workspace list is needed to recognise a call by id. |
| `fabric.workspaceGroups` | Named lists of workspace names. `aihub fabric run --item X --workspaces devs` runs X in every workspace of the group; `--workspace a --workspace b` does the same ad hoc. The result is one table per workspace and a failure in one does not stop the others. `aihub fabric plan` lists every workspace the branch rules match. |
| `robot.pipeline` | Azure DevOps pipeline that `aihub robot run` queues (override with `--pipeline`). |
| `robot.targets` | Named branches to run Robot on. `mergeMyBranchFirst: true` merges the current branch into the target branch (in a temporary worktree, never your checkout) and pushes it before the run; a merge conflict stops the run and pushes nothing. `mustAlreadyContain` lists branches that must be in the target branch first. |
| `robot.defaultTarget` | The target used without `--on`. `aihub robot run --on staging` picks a target by name; an unknown name is taken as a branch that is run as it is. `aihub robot targets` lists them. |
| `robot.integrationBranch`, `robot.integrationBranches[]`, `robot.integrationRequires` | Older form of one merge target (a branch, optionally per repository, and the branches it must already contain). Used when `robot.targets` is absent. |
| `robot.suites[]` | Suite name, `paths` of the flow it covers and `tests` (its Robot files). `aihub robot needed` compares the branch diff with these patterns. |

`aihub robot run --no-merge` skips the merge for one run. Fabric items are found by the git-integration folder convention (`<name>.Notebook/`, `<name>.DataPipeline/`). Fabric auth: `az login` or the environment variable `AIHUB_FABRIC_TOKEN`.

## Known errors of the team's work (optional)

`aihub errors` keeps a log of the errors of your WORK on your own PC: a failed pipeline, Fabric job or notebook, a failing Robot, pytest or dbt test. Never an error of aihub itself. The log is written where aihub already shows the failure (`pipeline logs --failed`, `pipeline follow`, `robot logs`, `fabric failures`, `fabric logs --job`, `dbt failures`, `test changed --run`); an error that came by before gets one line under it with the known cause and fix. Nothing leaves the PC until the user approves it.

| Where | What |
|---|---|
| `<aihub config folder>/errors/<yyyy-mm>.jsonl` | The raw log, one line per error: time, source, repository, branch, story, the error line (secrets removed) and its fingerprint (the line without times, ids, GUIDs, paths and numbers). A file per month; after 90 days a month becomes counts in `summary.json`. |
| `<aihub config folder>/errors/index.json` | One entry per fingerprint: first, last, count and, once written down with `aihub errors learn`, when, cause, fix and links. The only file a lookup reads (plus `team-index.json`, the copy of the team's approved errors). |
| team repository `known-errors/<area>/<name>.md` | One file per approved error (When, Cause, Fix, Seen, Status, Links), with an `INDEX.md` per area, most seen first. Written only by the pull request of `aihub errors approve <id>`. |
| team repository `FAQ.md` | Generated from the approved errors in the same pull request. `aihub errors publish --wiki "/Page"` puts it on an existing wiki page, only when the user asks. |

```yaml
knownErrors:
  folderInTeamRepository: known-errors   # folder with one file per approved error and an INDEX.md per area
  faqFileInTeamRepository: FAQ.md        # the FAQ generated from the approved errors
  wikiProject: test-project              # project of the wiki that gets the FAQ (default: the team repository's project)
  wikiName: test-project.wiki            # name of that wiki (default: the only project wiki of that project)
  wikiPage: /Fabric FAQ                  # an EXISTING page; aihub never creates it
```

The team repository is the one of `aihub team init --team-repo <project>/<repository>`, else the repository that keeps its own team.yaml, else `--team-repo`. `AIHUB_ERROR_LOG=off` switches the log off.

## Cross-repo (optional)

```yaml
repositories:                            # repositories[] may also carry a local clone path
  - name: test-project                   # repository name in Azure DevOps
    aliases: [tp]                        # short names people may say
    defaultTarget: main                  # branch a new PR targets
  - name: test-developers                # second repository of the team
    aliases: [developers]                # "port naar developers"
    defaultTarget: main                  # branch a ported change targets
    path: ../test-developers             # optional local clone; default: sibling directory, else a temporary clone

crossRepo:                               # settings for `aihub port` and `aihub crossrepo`
  pathMaps:                              # named path mappings for `aihub port --map dev`
    dev:                                 # name to say
      - from: src/app                    # directory prefix in the source repository
        to: lib/app                      # directory prefix in the target repository
  testTarget:                            # default target of `aihub crossrepo test-resources`
    repo: test-developers                # repository that receives the resources
    branch: integration                  # its active test branch (never a protected branch)
  testResources:                         # what is copied
    fromRepo: test-project               # repository the resources come from
    paths: ["tests/data/**"]             # globs relative to the source repository root
    toPath: resources                    # optional directory prefix in the target repository
```

| Key | Meaning |
|---|---|
| `repositories[].path` | Local clone of that repository (absolute, or relative to the current repository). Without it the CLI looks for a sibling directory with that origin and otherwise clones temporarily. |
| `repositories[].groups` | Optional list of group names this repository belongs to. `aihub worktree open --group <name> --branch <b>` opens every repository of the group on that branch (personal groups from `aihub worktree groups save` work without this). |
| `crossRepo.pathMaps` | Named lists of `from`/`to` directory prefixes. The longest `from` wins; files outside every map are reported, never dropped silently. `aihub port --path-map "src=>dst"` adds an ad-hoc map. |
| `crossRepo.testTarget` | Repository and active branch that `aihub crossrepo test-resources` pushes to when `--to-repo`/`--target` are absent. |
| `crossRepo.testResources` | Source repository, glob list and optional target directory prefix for the same command. |
| `.agents/skills/_shared/references/known-fixes.md` | Errors the team fixed before (heading = error line, body = fix). Created by `aihub fix remember` through a pull request, read by `aihub fix known` and the pipeline-fix skill. `aihub team learn` appends rules to the first file under `guidelines:` (else `team-knowledge.md` next to it) the same way. |

`aihub port` writes a new branch `feature/<source>-from-<repo>` (a hotfix source keeps `hotfix/`) in the target repository (a conflict pushes nothing); `aihub crossrepo impact --from <pr|sha>` shows which files a change reaches in the other repositories (read-only); `aihub crossrepo status|link-prs --story N` follow a story over several repositories. See the `cross-repo` skill.
