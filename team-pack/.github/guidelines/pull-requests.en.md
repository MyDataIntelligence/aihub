# Pull requests

Branches, commits and pull requests in this repository. aihub fills the template and the test table (`aihub pr create`); this file holds what the team decided on top. TODO: add your branch names and release labels.

## Rules

- Branch names are lowercase with hyphens, with the type as prefix: `feature/<story id>-<slug>`.
- One purpose per pull request; refactoring apart from behaviour changes; no unrelated formatting. Past about 400 changed lines: split, or say why not.
- The title says in the imperative what changes, never the branch name.
- The description follows the team template that Azure DevOps inserts: only its headings, short, for the reviewer.
- Test results in the description: only tests that really ran, as what was checked, expected, actual and the evidence (a link or a file); a test that did not run is "not run yet".
- Before review: the checks that apply have run, and temporary changes (debug output, a pinned branch reference, skipped checks) are gone.
