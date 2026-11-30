---
applyTo: "**"
---
# Pull requests

Branches, commits, pull requests and the layout of documents. aihub fills the template and the test table (`aihub pr create`); these are the rules on top.

## Rules

- Branch names are lowercase with hyphens and one segment after the type prefix: `feature/<story id>-<slug>`.
- A new layout of documents (moving, renaming or merging docs): first the outline, the headings and where each part goes, in one message for the user; write only after the OK.
- One purpose per pull request; refactoring apart from behaviour changes; no unrelated formatting. Past about 400 changed lines: split, or say why not.
- The title says in the imperative what changes, never the branch name.
- The description follows the team template: only its headings, short, for the reviewer; a block the template keeps at the bottom stays there.
- Test results in the description: only tests that really ran, as what was checked, expected, actual and the evidence; a test that did not run is "not run yet".
- Release metadata in the template is parsed by the pipeline: keep every label exactly once and replace every `TODO`.
- Before review: the checks that apply have run, and temporary changes (debug output, a pinned branch reference, skipped checks) are gone.
