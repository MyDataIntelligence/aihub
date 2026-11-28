---
name: pr-update
description: "Use when an open pull request needs new content: 'update de PR', 'werk de PR bij', 'voeg onder <sectie> toe', a dev.azure.com pullrequest link, '/pr-update'."
---
# Update a pull request

## When
Update a PR section or verify existing criteria.

## Steps
For an explicit edit to one named section, apply it directly. For evidence against criteria, reviewer feedback or linked results, first read the description with `aihub pr explain --pr 42` and the source. Preserve numbering, team headings, manual prose and existing evidence links.

Keep to the headings the PR already has (or the team template): the CLI leaves others out and warns. Write short, for the reviewer. A test section holds only functional tests really done, with their outcome, or "Not run yet."; never unit-test counts, environment problems, runs without an outcome or coordination (refused). Compose the edited section in a file, keeping its other entries:

```sh
aihub pr update --pr 42 --section "Tests" --replace-file evidence.md
```

Short additions: `--append-text`; long ones: `--append-file`. Use the team heading. Every result goes in through the CLI, not only the chat:
- a test: `aihub pr tests add --from-run 123 --checked "<what>" --expected "<should>" --actual "<real numbers or values>" --details-file q.md` (never only a status and a link);
- a detail: `aihub pr comment --title "<what>" --body-file d.md --closed --link-section "<test heading>"`.
A branch template's block ("Release metadata") stays last.

User actions: `aihub pr impact`, then the affected files, old and new fields and how to check. With dataChecks: `aihub pr data-diff --write` after a data-changing push. `--as-is` only when requested.

## What the CLI fills
The PR and its current sections.

## If it fails
On an authentication error run `aihub doctor`.
