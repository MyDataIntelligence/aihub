# Preflight: what the CLI fills and when it stops

Use it before a push that touches the files under `preflight.watch` in `team.yaml`, or when the user wants the CD result now.

## What the CLI fills
The steps and their scripts from the pipeline YAML of `origin/<ref>` of the source repository, the snapshot of your working tree
(uncommitted files included), variables between steps, your sign-in tokens for read and apply steps, the workspace of the current
branch. Do not ask for ids or tokens.

## If it fails
- `blocked: needs variable X`: tell the user the one line for `preflight.variables` in `team.yaml`.
- `unknown` step or drift: say which step and ask under which list it belongs (`local`, `read`, `apply`, `skip`); never guess a
  level. `aihub preflight steps` lists them.
- A plan that removes something: `--apply` stops; add `--yes` only when the user agrees.
- A read step with a new write call: show it; `aihub preflight accept "<step>"` only when the user agrees.
- No `preflight:` block: `aihub preflight steps --job <path> --source <repo>`, then help fill it. Not signed in: `az login`.

Rules: never ACC or PRD; `--apply` only on the user's request and only on the branch's feature workspace. Report each failed step
with the `|` lines under it (they say why); `log:` has all of its output. Details: `docs/preflight.md` of aihub.
