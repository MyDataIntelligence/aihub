# Story commands: what the CLI fills, failures, examples

## Create
- Example: "maak een story voor CSV-export" -> `aihub story template`, then the file filled in with the template's headings and
  `aihub story create --title "CSV-export van het rapport" --body-file story.md`.
- The CLI fills work item type, area and iteration, parent link and tags from `team.yaml` (`workItems`). Sections you leave out
  become the team's empty text.
- Missing field or template error: run `aihub doctor`, fix the file, retry once. Never invent a work item id or link.
- Then stop: starting or building the story is a separate request.

## Refine
- Example: "verfijn 123 en zet het er meteen in" is `aihub story show --id 123`, write `refined.md`,
  `aihub story refine --id 123 --body-file refined.md`: two calls.
- The CLI fills the template of the item's type (story, Bug or Task), the field that holds its text (a Bug keeps it in Repro
  steps, not Description), the history comment and links. Sections left out of `refined.md` stay as they are. `--id 123` and a
  bare `123` both work. The line says when the built-in template was used; if the team just added one in Azure DevOps, run again
  with `--refresh-template`.
- Unknown id or no access: run `aihub doctor`, report the error text. Write in the template language. Do not change code while
  refining. Local git uses your own tools.

## Start
- Example: "start 123 in repo-a and repo-b" is `aihub story start --id 123 --repos repo-a,repo-b`, then one line of result and stop.
- Do not read `team.yaml` or the templates yourself: the CLI applies them. The CLI fills the branch name from `team.yaml`
  (`branches.feature`), the base branch, the push, the link between story and branch, and the story state. Without
  `workItems.states` the state comes from the process (first "in progress" state). A wrong state name fails before anything is
  created. A branch that already exists is reused. Its base differs from the target (commits ahead of it): one question (a new
  branch from the target / keep it), and nothing else until the answer; never a second worktree beside it.
- Report the error text in one line. Not signed in: `aihub doctor`. A dirty checkout is not switched: say so. Never invent ids.
  One command, 0 questions; done is done, no closing question.

## Finish
- Example: "rond 123 af" after the merge is `aihub story finish --id 123`; add `--repos repo-a,repo-b` for several repositories.
- The CLI deletes only merged local and remote branches, removes their clean worktrees, and sets the story to the finished state
  of `team.yaml` (`workItems.states.finished`, default Done) when everything is merged. Policies stay required; auto-complete
  merges when they pass. Another state: `aihub workitem state --id 123 --to Resolved`.
- A branch is kept with the reason (not merged, uncommitted changes, extra commits): show it and do not force anything. No
  questions.
