# Skills: from 39 to 15 (coverage map)

The pack had 39 skills. Many were one command, and many referred to each other (`commit` was named in 14 skills), so one task
loaded three skills: three turns, each with the whole context. Now there are 15:

`start-here`, `story`, `code`, `pr`, `review`, `pipeline`, `test`, `fabric`, `dbt`, `repos`, `orchestrate`, `admin`,
`explain`, `research`, `worktrees`.

**Rule: nothing gets lost.** Every section, rule and trigger of an old skill has a place below:

| Place | Meaning |
|---|---|
| `x` | the body of `skills/x/SKILL.md` (loaded with the skill) |
| `x/<file>` | `skills/x/references/<file>.md` (read only when the body points there) |
| `desc:x` | the `description` of skill `x` (the triggers the agent picks a skill by) |
| `/name` | the slash command `commands/*/name.*`; the name stays, the command runs the CLI or names the new skill |
| `agent:<name>` | the text of a subagent in `agents/*/` (5 formats) |

Each skill starts with the one-command path ("maak een PR" is `aihub pr create --summary-text ...`), so a direct task still
costs one `aihub` call. Old skill folders disappear from a colleague's PC on the next `aihub skills install`; it removes
pack files that are gone, unless the user changed them.
Checks: `cli/test/skills-consolidation.test.ts` (each old name and slash command leads to a skill that exists, and every
old trigger phrase is in a description) and `npm run lint:skills` (at most 15 skills, at most 800 tokens per body).

## Overview

| New skill | Old skills |
|---|---|
| start-here | start-here, resume, standup |
| story | story-create, story-refine, story-start, story-finish, story-run, voice-notes |
| code | implement, code-guidelines, commit |
| pr | pr-create, pr-update, pr-watch, evidence |
| review | review-process, pr-review |
| pipeline | pipeline-fix, pipeline-author |
| test | preflight, test-run |
| fabric | fabric (unchanged) |
| dbt | dbt (unchanged) |
| repos | cross-repo, remote-repos, devops-repos, branch-sync, release |
| worktrees | worktrees (unchanged: with its triggers in `repos` that description would pass the 1024 characters of the Agent Skills spec) |
| orchestrate | orchestrate (unchanged) |
| admin | devops-boards, devops-admin, team-settings |
| explain | pr-explain, learn, wiki |
| research | feasibility, terraform |

## Slash commands (names unchanged)

| Command | Before | After |
|---|---|---|
| /pr | pr-create | `pr` |
| /commit | commit | runs `aihub commit` directly (the one-command rule of `commit`), else `code` |
| /pr-update | pr-update | `pr` |
| /cherry-pick | branch-sync | `repos` |
| /story | story-create | `story` |
| /fix | pipeline-fix | `pipeline` |
| /standup | standup | runs `aihub standup` directly |
| /handoff | standup | runs `aihub handoff` directly |
| /refine | story-refine | `story` |
| /review | review-process | `review` |
| /watch | pr-watch | `pr` |
| /preflight | preflight | `test` |
| /test | test-run | `test` |
| /start | story-start | runs `aihub story start` directly, then one line and stop |
| /finish | story-finish | runs `aihub story finish --dry-run`, then `aihub story finish` |
| /review-pr | pr-review | `review` |
| /explain | pr-explain | runs `aihub pr explain` directly, then the explanation in at most 8 lines |
| /release | release | `repos` |
| /kan-dit, /can-it | feasibility | `research` (with the `aihub research template` line, unchanged) |
| /leer | learn | `explain` |
| /wiki | wiki | `explain` |

The prompt commands (`prompts/*.md`: story-run, story-pr, ...) do not name a skill and stay as they are.

## Subagents

| Subagent | Before | After |
|---|---|---|
| aihub-repo | "Load the skill `implement` ..., `test-run` ..., `commit`" | `code` (and `test` for tests) |
| aihub-tests | `test-run` | `test` |
| aihub-pipeline | `pipeline-fix` | `pipeline` |
| aihub-review | `review-process` | `review` |
| aihub-pr-text | `pr-create` | `pr` |

## Per old skill

### start-here -> start-here
| Rule | Place |
|---|---|
| Any team request: route at once; a direct command needs no routing (PR create, PR update with a section) | start-here |
| Intent table (one row per old skill) | start-here: the same intents, pointing to the 15 skills or a direct command |
| New chat: `aihub status` | start-here |
| The CLI applies team.yaml; never read it or ask for templates, target, links | start-here |
| `missing team setting`: ask that one question, run its `aihub team set`, repeat | start-here |
| Read the `guidelines:` files first | start-here |
| Fails: `aihub doctor`; no team.yaml: `aihub team setup` | start-here |
| A direct command runs at once, 0 questions; unreadable skill: `aihub <command> --help`; no closing question; your own tools for local git; content in the team language; never invent ids | start-here |
| Triggers: unclear workflow, a dev.azure.com link, a slash command, "waar begin ik", "wat kan aihub", "help met mijn story/PR" | desc:start-here |

### resume -> start-here
| Rule | Place |
|---|---|
| Triggers: "waar was ik (gebleven)", "wat was de vorige keer", "ga verder", "continue", a new chat or a compaction, "welke story was dat", "zoek de story over ..." | desc:start-here |
| One call: `aihub status` (story, PR, pipeline, threads, working tree, `Last time:`, private note, `Next step:`); not also `status --resume` or `pipeline status`; no files or team.yaml first | start-here |
| Answer in two or three lines; stop, or do the next step only on "ga verder" | start-here |
| Offline: `aihub status --resume`; a worktree set: `--all-repos`; story id: `aihub story recall --id N`; words: `aihub story search "<words>"` | start-here |
| Park a decision: `aihub note add "<why>"` | start-here |
| The journal (`<git dir>/aihub/journal.md`) is the CLI's: never read or edit it yourself | start-here |
| Nothing recorded yet: the live state of `aihub status` is the answer; unknown story id: `aihub doctor`; never invent what was done | start-here |
| 0 questions, one command, end without a question | start-here |

### standup -> start-here, /standup, /handoff
| Rule | Place |
|---|---|
| Triggers: "/standup", "wat heb ik gisteren gedaan", "what did I do", "standup", "/handoff", "draag mijn werk over", "handoff note for <name>" | desc:start-here, /standup, /handoff |
| `aihub standup` (since yesterday, Monday since Friday), `--since today`, `--since 3d` | /standup, start-here |
| Show the 3 to 5 lines as they are; add nothing | /standup, start-here |
| `aihub handoff --to <name>`; `--clipboard`, `--wiki`, `--wiki-page` only when asked | /handoff, start-here |
| Both only read; `--wiki` is the one write, on request; 0 questions | /standup, /handoff |
| What the CLI fills (commits, PRs, reviews, builds, story states, language) and that a part that cannot be read is left out, Fabric not included | start-here (one line) |

### story-create -> story
| Rule | Place |
|---|---|
| Triggers: "create a story", "maak een story", "nieuwe story", "schrijf een story voor ...", "/story" | desc:story, /story |
| `aihub story template` is the only read; its headings, its first line (template used; built-in = the team has none, say so) | story |
| Write the file `aihub story draft-file` names with the file-write tool, not a heredoc; template headings in order; every section filled; user-story sentence in the template's form; 2+ verifiable criteria; the team's "nothing to add" word | story |
| `aihub story create --title ... --body-file ...`; `--project` for another project, unsure: `aihub devops projects` and ask | story |
| A bug or task: `aihub workitem create --type Bug ... [--parent 123]` | story |
| Report id and link; no questions; stop (starting or building is a separate request) | story |
| Example "maak een story voor CSV-export" | story |
| What the CLI fills (type, area, iteration, parent, tags from `workItems`, empty sections) | story/details |
| Fails: `aihub doctor`, fix the file, retry once; never invent ids | story/details |

### story-refine -> story
| Rule | Place |
|---|---|
| Triggers: "refine story 123", "verfijn deze bug", "werk story 123 uit", "vul de acceptatiecriteria aan", a _workitems link, "/refine" | desc:story, /refine |
| `aihub story show --id 123`: headings and "Current text (not in template form)" = facts to keep; nothing else needed | story |
| File from `aihub story draft-file --name refined.md`, one section per heading, only facts, guesses as open points | story |
| "zet het er meteen in", "direct": apply at once; otherwise show per section and wait for one yes | story |
| `aihub story refine --id 123 --body-file ...`; report link and changed sections in one line, stop | story |
| Example: two calls | story |
| What the CLI fills (template per type, Bug in Repro steps, history, links, untouched sections, bare id, `--refresh-template`) | story/details |
| Fails: `aihub doctor`, report the error; write in the template language; no code changes | story/details |

### story-start -> story, /start
| Rule | Place |
|---|---|
| Triggers: "start story 123", "begin met story 123", "/start", "maak een branch voor de story" | desc:story, /start |
| "Start" is only branch, link, state; not implement | story, /start |
| `aihub story start --id 123`; `--repos a,b`; `--base` only when named | story, /start |
| Report branch, base and state in one line, then "Bouwen: zeg 'pak story 123 op'." and STOP: no reading, implementing, committing or PR in the same turn | story, /start |
| No team.yaml or templates yourself; link an existing branch: `aihub story link --id 123` | story |
| What the CLI fills (branch pattern, base, push, link, state from team.yaml or the process, wrong state fails first, existing branch reused) | story/details |
| Fails: error in one line; `aihub doctor`; a dirty checkout is not switched | story/details |

### story-finish -> story, /finish
| Rule | Place |
|---|---|
| Triggers: "rond story 123 af", "finish story 123", "ruim de branches op", "complete the PR", "/finish" | desc:story, /finish |
| Not merged: `aihub pr checks --pr 42`; merge on request: `aihub pr complete --pr 42 --auto --squash` (`--delete-source` on request) | story |
| Preview `aihub story finish --id 123 --dry-run`, then run it; `--repos`; report per repository removed and kept, and the state | story, /finish |
| What the CLI fills (only merged branches, clean worktrees, finished state, other state with `aihub workitem state`) | story/details |
| A kept branch keeps its reason; never force or delete by hand; never discard local changes; no questions | story |

### story-run -> story
| Rule | Place |
|---|---|
| Triggers: "pak story 123 op", "pak story 123 helemaal op", "werk aan 123", "run story 123", "maak het af tot een groene PR", "story-run" | desc:story |
| Ask nothing except a genuinely ambiguous choice | story |
| Resuming: `aihub status`; only the id: `aihub story recall --id N` | story |
| `aihub prompt render story-run --id 123` first, then the chain: start (several repos, each 3+ min: `orchestrate`), code with guidelines, changed tests only, `aihub commit ... --push`, criteria record, `pr create`, `aihub wait --pr <n>` (exit 6: again), red: pipeline, same error three rounds: one other approach then blocked, threads: review, green: report; never complete the PR | story (short), story/run |
| `--all-repos` in a worktree set for commit, pr create, pipeline follow, status | story/run |
| No questions, destructive git, merges or pipeline changes; report in at most 5 lines; never end with a question | story |
| What the CLI fills; fails: sign-in or unresolvable conflict: stop with the exact error and the state | story/details |

### voice-notes -> story
| Rule | Place |
|---|---|
| Triggers: "verwerk mijn opname", "hier is het transcript", "maak stories van deze notities", a .txt/.md/.srt/.vtt file | desc:story |
| Audio: must be transcribed first, stop | story/voice-notes |
| Split and classify (new story, change, follow-up task, remark, noise); one table; ask once "create these?"; unclear items as open points | story/voice-notes |
| After yes: a body file per story from the template, `aihub story create`; changes via refine; remarks as comments; report ids and links | story/voice-notes |
| Nothing is created on a no; never invent ids, names or requirements; team language; no personal remarks about people | story/voice-notes |

### implement -> code
| Rule | Place |
|---|---|
| Triggers: "implement story 123", "implementeer deze story", "werk story 123 uit", "start met de story" | desc:code |
| `aihub story context --id 123`; follow its criteria; read the listed files with your own tools | code |
| Branch named per `branches.feature`, own git tools | code |
| `aihub guidelines show --paths` first; code and test with own tools; minimal change; `aihub test changed --run`, never the whole suite | code |
| dbt project: `dbt`; YAML under `preflight.watch`: `aihub preflight` first (`test`) | code |
| `aihub commit` checks the guidelines on its own lines (no `guidelines check` after each step); one logical change per commit; `aihub commit` with `commits.format`, else plain git and the commit template (else `<type>: <summary> (#<id>)`) | code |
| Push; hooks report and slowness; a hook stops it: fix, again; `--no-verify` only on the user's word; `--all-repos` in a set; then `pr` | code |
| The CLI fills story text, links, branch pattern; never ask for the story or the format | code |
| Unknown id: `aihub doctor`; unclear requirement: decide and note it in the PR | code |
| No ceremony; own tools for local git; commit language per template; never invent ids or links | code |

### code-guidelines -> code
| Rule | Place |
|---|---|
| Triggers: "follow the code rules", "volg de richtlijnen", "check the guidelines", "controleer de codestijl"; before and after a change | desc:code |
| `aihub guidelines show --paths ...` before the first edit: rules with source (AGENTS.md nearest first, CLAUDE.md, copilot instructions, `.instructions.md`, team `guidelines:`); do not open them yourself | code |
| `aihub commit` after (the safety net; `guidelines check` for the whole branch): its lines, linters, rules with a check; stopped: fix, again; never reword or hide code to silence a linter; a rule over the task: say so; exit 0: check the lines against the rules yourself | code |
| Rules contradict: nearest AGENTS.md wins | code |
| Example (CSV export) | code/guidelines |
| What the CLI fills; `base ... not found`: `git fetch` or `--base`; a linter `skipped`: go on and say so; an unfixable violation: name it under the open points in one sentence | code/guidelines |

### commit -> code, /commit
| Rule | Place |
|---|---|
| Triggers: "commit", "commit mijn wijzigingen", "commit en push", "commit and push", "/commit"; the whole task is one command | desc:code, /commit |
| The ONE command `aihub commit --type <...> --subject "<...>" [--push]`, nothing before it; `--push` only when asked; every changed and new file; `--all-repos` in a set or "in alle repos"; no `git status`, `git log` or template read; no questions | code (top), /commit |
| Example "commit mijn wijzigingen en push ze" | code, /commit |
| What the CLI fills (format, scope, story id, staging, protected branches) | code |
| Fails: read the error; never invent a story id | code |
| A hook stopped it: fixable: fix and the same command again, no question; else the choices in one line, `--skip-hooks <id>` or `--no-verify` only after the user's word; `not pushed`: the same command again only pushes | code/guidelines |

### pr-create -> pr, /pr
| Rule | Place |
|---|---|
| Triggers: "maak een PR", "create a PR", "open a pull request", "/pr"; one command | desc:pr, /pr |
| First in parallel: `pr impact`, `dbt impact` (dbt changed); `guidelines check` only for commits not made with `aihub commit` | pr |
| `aihub pr create --summary-text "<1-2 sentences>"`; `--all-repos`; `--title`, `--draft`, `--target`, `--work-item`, `--body-file` only when given; show the link | pr (top) |
| Criteria table; not all proven: exit 5, nothing written; ask: test first, `--draft` or `--anyway` | pr |
| Short, for the reviewer, only team headings; no unit-test counts, environment problems or coordination | pr |
| Results into the PR: `aihub test changed --run --criterion <n>` before `pr create`; `aihub pr tests add --from-fabric-job ... --checked --expected --actual --details-file` (or `--from-run`, `--link --name`); never only "passed + link" | pr/results |
| Data before/after: `aihub pr data-diff --write`; dbt: `aihub dbt impact --write`; a branch template block ("Release metadata") stays last | pr/results |
| Actions for users from `aihub pr impact` (files, field old -> new, how to check, with the example) | pr/results |
| What the CLI fills; fails: `aihub doctor`, never invent links or ids | pr |

### pr-update -> pr, /pr-update
| Rule | Place |
|---|---|
| Triggers: "update de PR", "werk de PR bij", "voeg onder <sectie> toe", a pullrequest link, "/pr-update" | desc:pr, /pr-update |
| An explicit edit of a named section: apply directly (`--append-text`, `--append-file`, `--replace-file`) | pr (top) |
| Evidence, feedback or results: first `aihub pr explain --pr 42` and the source; keep numbering, headings, prose and evidence links | pr |
| Only the PR's or the template's headings; short; a test section holds only functional tests really done or "Not run yet." | pr |
| A test: `aihub pr tests add --from-run ... --checked --expected --actual --details-file`; a detail: `aihub pr comment --title --body-file --closed --link-section` | pr/results |
| Release metadata last; user actions via `aihub pr impact`; `aihub pr data-diff --write` after a data push; `--as-is` only on request | pr/results |
| Fails: authentication: `aihub doctor` | pr |

### pr-watch -> pr, /watch
| Rule | Place |
|---|---|
| Triggers: "watch the PR", "volg de build", "is de pipeline groen", "/watch", a pullrequest link, "laat me weten als iets mijn reactie nodig heeft" | desc:pr, /watch |
| Follow: `aihub pipeline follow` (with `--pr 42` for a link); state and threads: `aihub work`, `aihub comments get`; green: say so; red: `pipeline`; comments: `review` | pr |
| "laat het me weten", "hou het in de gaten": `aihub watch --pr 42 --until done --notify` and carry on (`--until comment|vote`, `--client`, `--session`, `watch list|stop`) | pr/watch |
| "whenever something needs me": `aihub watch --mine --notify`; one toast per round and per 2 minutes; levels `aihub watch config --notify`, `aihub watch quiet --for 1h`, stop `--id mine`, `--at-logon`, `--remove-at-logon` | pr/watch |
| Never poll by hand; final state in one line per check | pr |
| What the CLI fills; fails: `aihub doctor`, never guess a status; 0 questions; no closing question | pr |

### evidence -> pr
| Rule | Place |
|---|---|
| Triggers: "zet dit screenshot in de PR", "voeg bewijs toe", "attach the screenshot to PR 42" | desc:pr |
| Ask for the image only without a path; capture is the user's or your screenshot tool | pr |
| `aihub evidence add --pr 42 --file shot.png --caption "..."`, per image, report the section | pr |
| Where it lands (screenshots/evidence section, else tests, else a new Evidence section); png, jpg, gif, webp, bmp up to 20 MB | pr/results |
| Only synthetic or non-sensitive screens; check for secrets and personal data first; captions in the team language | pr |

### review-process -> review, /review
| Rule | Place |
|---|---|
| Triggers: "verwerk de comments", "verwerk de review", "process the review", "reageer op de review", "/review", open threads | desc:review, /review |
| No `--help`, workitem or story lookup, no team.yaml | review |
| `aihub comments get` (`--pr` when not the branch's); fix each valid point; a clear question: change as asked; unclear: answer with the question, status closed | review |
| `aihub commit --type fix --subject ... --push` | review |
| ALL threads in ONE `aihub comments reply --reply "<id>:<status>:<text>"`; statuses fixed, wontFix (why), closed; long: `--replies-file replies.yaml` | review |
| Report in one line, stop; example: three aihub calls | review |
| Never post one by one or leave a thread active; unknown id: `comments get` again; disagree: reason and wontFix | review |

### pr-review -> review, /review-pr
| Rule | Place |
|---|---|
| Triggers: "review PR 42", "bekijk deze PR", "beoordeel PR 42", a pullrequest link plus "review", "/review-pr", "pre-review"; not your own PR | desc:review, /review-pr |
| `aihub review prepare --pr 42`: all context; no `rg` or reads unless unclear; no team.yaml | review |
| Only concrete findings; skip nits the pipeline checks | review |
| Findings as numbered YAML (n, severity, file, line, text, suggestion) in the printed file | review/pre-review |
| "zet ze er direct op", "post them": `aihub review post --pr 42 --pick all`; else show the list and ask which, `--pick 1,3` | review |
| Report in one line; example: two calls | review |
| What the CLI fills; without `--pick` it only lists; huge PR: `--max-files`; never vote; comments polite, specific, team language; no code changes | review/pre-review |

### pipeline-fix -> pipeline, /fix
| Rule | Place |
|---|---|
| Triggers: "waarom is de pipeline rood", "waarom faalt de build", "/fix <run url>", "pipeline is rood", "fix the build", "de build faalt", "tests falen in CI", "waar zag ik deze fout eerder", a failed PR check | desc:pipeline, /fix |
| A red Fabric run after a deployment: `aihub fabric failures --workspace W --since-green` first | pipeline |
| `aihub pipeline logs --failed --run 123` (Robot: `aihub robot logs --run 123`); seen before: `aihub search all "<error>" --kinds logs`; follow a wrapper to its child; an explanation: report error and location, stop | pipeline |
| Cause unclear: the diagnose steps (all log sources at once; added on staging by #441) | pipeline/diagnose |
| Repair: an existing working implementation, the smallest check, match input/runtime/identity, reproduce, rerun, meaningful tests, a topic branch for protected branches | pipeline |
| `aihub commit --type fix ...`, `--push`; check whether the push started the run; `aihub pipeline run-again --run 123 --plan` before an expensive run; record checked-out revisions; broaden validation | pipeline |
| `run-again --commit latest|same`; retry transient infrastructure once | pipeline |
| Monitor: `aihub pipeline follow --run 124`; report state, evidence, uncertainty ("resume after side requests" was removed on staging by #441) | pipeline |
| CLI fills run context; after a timeout check the status and resume | pipeline |

### pipeline-author -> pipeline
| Rule | Place |
|---|---|
| Triggers: "schrijf een pipeline", "pas de YAML aan", "waarom draait deze pipeline niet", "valideer de pipeline", "welke triggers heeft deze build" | desc:pipeline |
| `aihub pipeline def show`, `trigger show`; team conventions under `pipelines:` | pipeline/author |
| Patterns: `azure-pipelines.md` | pipeline/azure-pipelines (moved unchanged) |
| `aihub pipeline validate --file`, `expand --file` before pushing; validate before every YAML push | pipeline (one line), pipeline/author |
| `pipeline def create`, `pipeline authorize`; push, follow; red: `timeline`, `tests` | pipeline/author |
| Example, what the CLI fills, `validate` line/column, ACC/PRD not changed, secrets only in variable groups or Key Vault | pipeline/author |

### preflight -> test, /preflight
| Rule | Place |
|---|---|
| Triggers: "test mijn YAML-wijziging voor ik push", "draai de CD lokaal", "zet dit in mijn feature-workspace zonder te wachten op de CD", "preflight", "run the deploy job locally", "check before I push" | desc:test, /preflight |
| When: before a push touching `preflight.watch` | test |
| `aihub preflight`, `--plan`, `--apply` only on request, `--step`, `--dry-run`; example | test |
| What the CLI fills (steps, snapshot, variables, tokens, workspace; never ask ids or tokens) | test/preflight |
| blocked variable: the one `preflight.variables` line; unknown step: ask which list, never guess; destructive: `--yes` only on agreement; new write call: `aihub preflight accept` only on agreement; no block: `preflight steps`; `az login` | test/preflight |
| Never ACC or PRD; `--apply` only on request and only the branch's workspace; report failed steps with their `|` lines and `log:` | test |

### test-run -> test, /test
| Rule | Place |
|---|---|
| Triggers: "test dit in Fabric", "run it in Fabric", "draai de Robot-tests", "run the Robot tests", "moeten de integratietests draaien", before reporting tests in a PR | desc:test, /test |
| Fabric: `aihub preflight --apply` first for job/DDL YAML; `aihub fabric plan`, `fabric run --item A --item B --wait`; several workspaces; without `--wait` the watch line | test |
| Robot: `aihub robot needed`, `robot run --on staging --suite ... --no-wait`, `aihub watch --robot <id> --notify`; "test op staging" is `--on staging`; default target; it merges first, stops on a conflict | test |
| Local: `aihub test changed --run --criterion <n>`; the PR gets the outcome, labelled local | test |
| Parameters `--params-file`, `--include`; a failed run: fix and run again, never weaken a test | test |
| Result into the PR: `aihub pr tests add --from-fabric-job ...` (`pr`); not run: "nog niet uitgevoerd" | test |
| What the CLI fills; conflict, `robot targets`, `--no-merge`, `az login`, never ACC/PRD; `fabric-robot.md` | test/fabric-robot (moved unchanged) |
| 0 questions; a new Robot test only for a new or changed flow | test |

### fabric, dbt, orchestrate
Unchanged (also their references), except that a name of an old skill in their text becomes the new name.

### worktrees -> worktrees (unchanged)
| Rule | Place |
|---|---|
| Triggers: all phrases of the old description (worktree set for a story, open group on a branch, switch/add/drop a repo in the set, list sets, "open story 123", remove the set, "worktree already exists", "deze is mijn nieuwste") | desc:worktrees |
| `aihub worktree create --story 123 --repos ...`; `worktree open --group ... --branch ...` (`--repos`, `--branch-for`, `worktree groups`) | worktrees |
| Inside a set: `branch switch`, `worktree add|drop|repair`, never `worktree open`; uncommitted: offer commit, stash or `--mode worktree` | worktrees |
| `worktree list` (`--all`, `look-in add`), `aihub recent`; `--all-repos`; `worktree remove --story|--branch` | worktrees |
| Story branches: `aihub story branches` (★, link, mark, unlink, remove, place), `aihub story open` | worktrees |
| What the CLI fills; `already exists` (exit 3): one question with three choices, the phrases for move/reuse/recreate, `worktree when-exists move`; never remove folders by hand; only that one question | worktrees |
| "waar was ik gebleven" in this description | desc:start-here (resume) |

### cross-repo -> repos
| Rule | Place |
|---|---|
| Triggers: "zet deze wijziging ook in repo X", "port naar developers", "maak de testresources in ...", "port this to the other repo", "how are the PRs of this story doing across repos", "koppel de PRs" | desc:repos |
| From team.yaml; run at once when the repos are named | repos |
| `aihub crossrepo impact --from 42`; `aihub port ... --pr --body-file`; `crossrepo test-resources ... --run-pipeline`; `crossrepo status|link-prs --story 7`; example | repos/cross-repo |
| What the CLI fills; conflict, unmapped files listed, protected target; `cross-repo.md` reference | repos/cross-repo (the old reference appended) |
| 0 questions; prose in files | repos |

### remote-repos -> repos
| Rule | Place |
|---|---|
| Triggers: "zoek in alle repos", "waar wordt X gebruikt", "pas dit bestand aan in repo Y zonder clone", "vraag over deze repos", "search across repositories", "change this in repo Y", "zoek overal naar X", "search everywhere" | desc:repos |
| `aihub search all "<text>"` (`--kinds`, `--top`) | repos |
| `aihub browse search|items|file`; `browse ask start|read|propose|report|apply` (200 files: `ask allow` by the user); `browse change start|read|verify|summary|diff|push` | repos/remote |
| Push only after a yes (`--pr --draft --story`); example | repos |
| What the CLI fills (limits: never main/master/staging/develop, 20 files, no secrets, pipelines, variable groups); `searchUnavailable`, `conflict` `--rebase`, exit 5 | repos/remote |
| Read only until a change is asked | repos |

### devops-repos -> repos
| Rule | Place |
|---|---|
| Triggers: "look in repo X", "clone the other repo", "welke repositories zijn er", "staat dat in een andere repo" | desc:repos |
| `aihub repos list --filter`, `aihub repos clone --name` (next to this one, never an existing folder), then your own tools; clone only what is needed; say which and where; example | repos |
| CLI fills project, URL, branch, folder; never ask for URLs; fails: `aihub doctor`; unknown name: the list, the closest only when unambiguous | repos |

### branch-sync -> repos, /cherry-pick
| Rule | Place |
|---|---|
| Triggers: "cherry-pick to release", "cherry-pick naar", "zet de wijziging ook op", "update my branch", "werk de branch bij met main", "/cherry-pick" | desc:repos, /cherry-pick |
| The ONE command `aihub cherry-pick --from <pr|sha|story> --to <branch> --summary-text ...`; `--to` repeated or `--to-group`; show the links; no git checkout/cherry-pick/log or `pr create` yourself, no `--help` | repos (top) |
| `aihub branch update`; a named branch: `--target <branch>`; a wrong printed target or a `hint:`: run again with `--target` at once, never ask; both examples | repos |
| What the CLI fills; conflict: nothing pushed, resolve, rerun; never invent names | repos |

### release -> repos, /release
| Rule | Place |
|---|---|
| Triggers: "maak een release", "release story 12 en 13 naar main en staging", "release train", "release alle repos", "batch cherry-pick", "/release" | desc:repos, /release |
| `aihub release plan --stories ... --target ... --also-cherry-pick-to ... --out plan.yaml` (`--prs`, `--commits`, `--tags`, `--version`); show the plan; ask once only for skipped PRs; `aihub release run --plan-file` | repos |
| Between environments: `release plan --from DEV --to ACC --out --notes-out`; deploying stays `aihub fabric deployment deploy` | repos/release |
| A few PRs: `aihub cherry-pick --from 42,43 --to release/1.2 --pr`; many: `aihub batch --select ... --run ...`; follow with `pr` | repos/release |
| What the CLI fills; conflict: by hand, rerun with a new `--name`, `aihub batch --retry-failed`; never force-push or invent ids; 0 questions beyond skipped PRs | repos/release |

### devops-boards -> admin
| Rule | Place |
|---|---|
| Triggers: work item field, comment, link, tag, attach, history, my work, a query, sprint, capacity, board columns, test plans and points, test results of a build, package feeds | desc:admin |
| Reads at once; writes `--dry-run`; deletes `--yes` | admin |
| `aihub workitem get|update|comment|link|tag|attach|history|types`; deleting a work item is refused | admin/boards |
| `aihub boards query run|list`, `boards sprint|capacity|areas|iterations|show|backlog|tags` | admin/boards |
| `aihub testplan plans|suites|points|outcome|runs|results` | admin/boards |
| `aihub artifacts feeds|packages|versions` (read only) | admin/boards |
| What the CLI fills; 403 on test plans: license; `aihub doctor`; never delete what you did not create; prose in files; `--json` to parse | admin/boards |

### devops-admin -> admin
| Rule | Place |
|---|---|
| Triggers: "welke branch policies", "maak een variable group", "zoek in de code", "wiki pagina verplaatsen", "sprint planning", "test plan", "wie mag hier mergen", "welke feeds" | desc:admin |
| Read first, write second; `--dry-run`, `--yes`, `--json` | admin |
| The table: policies, variable groups (secret via `--secret --value-stdin`), server-side git, PR admin, search, wiki, permissions | admin |
| Example "wie moet hier goedkeuren"; what the CLI fills; 403; ACC/PRD refused unless `--allow-env` on request; dry-run before a write the user did not ask literally; never print secrets | admin |

### team-settings -> admin
| Rule | Place |
|---|---|
| Triggers: no team.yaml, "missing team setting", "pas team.yaml aan", "andere branchnaam-regel", "welke state bij start", "change the PR template", "add a release branch" | desc:admin |
| `aihub team setup`; ask its questions in one message with the choices, never guess; one `aihub team set` per answer; `aihub init` for a new file, a topic branch and PR for a change | admin/team |
| Never read or edit team.yaml yourself: `aihub team show` (`--missing`) | admin |
| Example (`workItems.states.active`); what the CLI fills; `team set` names the schema problem; templates are files on a topic branch | admin/team |
| Secrets never in team.yaml; no names in the generic pack; every change through a PR | admin/team |

### pr-explain -> explain, /explain
| Rule | Place |
|---|---|
| Triggers: "leg PR 42 uit", "explain this PR", "waar gaat deze PR over", "samenvatting van de PR", "/explain" | desc:explain, /explain |
| `aihub pr explain --pr 42`; plain language, at most 8 lines: why, what (files by purpose), pipelines and threads, what is needed to merge; one file in detail: `aihub review show --pr 42 --max-files 3`; example | explain, /explain |
| What the CLI fills; fails: `aihub doctor`; a missing fact is unknown, never guess a pipeline result; read only: no comment, vote or complete | explain |

### learn -> explain, /leer
| Rule | Place |
|---|---|
| Triggers: "leg deze wijziging uit", "leg deze PR uit", "wat doet deze branch", "wat is er veranderd", "leer me deze repo", "explain this change", "walk me through it", "/leer" | desc:explain, /leer |
| One call `aihub learn change --json` (`--pr`, `--range`) or `learn repo --json`; no git diff/log or team.yaml first | explain |
| Answer from the facts, team language: what, why, who is affected, one Mermaid picture when it helps; read a file only when unclear; never invent, say `niet geverifieerd`; one call in total | explain |
| Keep it ("bewaar", "sla op", "maak er een les van"): facts.json, explanation.json per `schema.md`, `learn validate` (all problems at once), `learn save`, `learn show` | explain/learn-save, explain/schema (moved unchanged) |
| More pictures: `learn diagram|flow|glossary|week|onboarding|item` (`more.md`) | explain/more (moved unchanged) |
| What the CLI fills (text search, not a call graph; UTF-16 read); no target branch: `--range`; PR not local: `git fetch origin` | explain/learn-save |

### wiki -> explain, /wiki
| Rule | Place |
|---|---|
| Triggers: "update de wiki", "schrijf de wikipagina", "documenteer dit in de wiki", "/wiki" | desc:explain, /wiki |
| The page in a file, team language; update: `aihub wiki update --page ... --body-file` shows a diff; show it; after a yes `--publish`; `--wiki <name>`; example | explain |
| Pages from sources: `wiki update start ... --sources-file`, the TASK.md, `diff`, `apply` per page after a yes; conflict: nothing written | explain/wiki |
| What the CLI fills; version conflict: again without `--publish` and merge; `aihub doctor`; only pages the user named; prose in a file | explain/wiki |

### feasibility -> research, /kan-dit, /can-it
| Rule | Place |
|---|---|
| Triggers: all phrases of the old description, incl. "/kan-dit", "/can-it", "never answer from memory" | desc:research, /kan-dit, /can-it |
| Probe read-only (`aihub probe api|fabric capacity|fabric endpoint|devops feature`), Microsoft Learn sources with a link | research |
| `report.md` with the file-write tool and exactly the listed headings; `niet geverifieerd` | research |
| Always last `aihub research save --file report.md`; not done before `saved <path>`; `--wiki` only on request | research |
| Answer: verdict, how, saved path; no closing question; a proof of concept is a separate request; example (two calls) | research |
| What the CLI fills; `aihub doctor`; UNKNOWN is not NO; a missing heading: add and save again; `where.md` | research, research/where (moved unchanged) |

### terraform -> research
| Rule | Place |
|---|---|
| Triggers: "where is this defined in Terraform", "what does this change touch", "waar staat de state", "moet er een plan komen" | desc:research |
| Find the repo (`repositories`, `aihub repos list --filter terraform`, `repos clone`); search with git grep for resource/module/variable/backend | research/terraform |
| Answer: module and resource, file:line, backend/state, the applying pipeline (`aihub pipeline runs`) | research/terraform |
| Plan or apply only in the team pipeline after an explicit yes (`aihub pipeline run`, `follow`); never `terraform plan|apply` yourself, never touch state; example; never invent names | research (rule), research/terraform |

## Order of the pull requests

| PR | Cluster | Benchmark cases afterwards |
|---|---|---|
| 1 (5a) | standup and resume into `start-here`; slash commands that run the CLI directly; lint: body up to 800 tokens; the routing test | W01 |
| 2 (5b) | `code` (implement, code-guidelines, commit; /commit runs the CLI) | B02, B03 (+ Q01 when it exists) |
| 3 (5c) | `pr` (pr-create, pr-update, pr-watch, evidence) | B01, B05, B06 |
| 4 (5d) | `story` (with story-start, story-finish; /start and /finish run the CLI), `review` | L01, S01, S02, L02, R01 |
| 5 (5e) | `pipeline`, `test`, `repos` (with devops-repos), `admin`, `explain` (with pr-explain; /explain runs the CLI), `research` | P01, F01-F05, B04, K01, E01 |
| 6 (5f) | descriptions start with what the skill does; lint: at most 15 skills, at most 2400 tokens for all descriptions together; B01-L02 once (team nl) | B01-B06, L01, L02 |

Each old skill moves in the pull request of its new skill, so no rule needs an interim place.

`code` was planned as `build`; it is `code` because many repositories ignore every `build/` folder (`.gitignore`), and a
skill installed into a repository (`aihub skills install --into-repo`) must be committable there.

The descriptions are about 2.4K tokens together (2.5K before): every trigger phrase of the 39 old descriptions is kept, and each
description now starts with what the skill does (Agent Skills spec, Anthropic best practices), so they cannot shrink to the
1.6K first planned. The lint allows 2400, so they do not grow back.
