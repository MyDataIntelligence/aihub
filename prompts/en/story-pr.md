---
title: Create / Update Pull Request
slash: /story-pr
goal: A pull request by the team template, with the criteria table.
reads: The commits, the team template, the criteria and their status.
produces: A PR (or draft) to the target branch, without technical noise.
---
# Create / Update Pull Request
Create or update the pull request for story #{{story.id}} {{story.title}} from {{branch}} to {{target}}.

## Do
1. Write only the team template's headings, short and for the reviewer, in {{language}}. No unit-test counts, no
   environment problems, no internal coordination.
2. Commits not made with `aihub commit`: first `aihub guidelines check` and fix what it lists; what stays goes in the PR as an open point, in one plain sentence. Then `aihub pr create --body-file <file>` (when the PR exists the same command updates it). aihub writes the section
   Acceptance criteria and "N/M proven" itself.
3. Not all criteria proven: aihub stops with the choices: test first (/story-test-fabric {{story.id}}), as a draft
   (`--draft`) or anyway (`--anyway`).{{#if draft}} I chose: as a draft; use `--draft`.{{/if}}{{#if anyway}} I chose: create anyway; use `--anyway`.{{/if}}{{#if askChoice}} Put the choice to me; never pick `--anyway` yourself.{{/if}}
4. Put every result into the PR through aihub, not only into the chat. Per test WHAT you checked and the REAL outcome
   (rows before/after, checked columns and values, deviations, which criterion) — "passed + link" alone is not enough:
   `aihub pr tests add --from-fabric-job <ws>/<item>/<job> --checked "<what>" --expected "<expected>" --actual "<actual>"
   --criterion <n> --details-file q.md` (or `--from-run <id>`, `--link <url> --name <test>`); `q.md` holds the query and
   its outcome and becomes a closed, linked comment. `fabric run --wait` gives the facts (rows, duration). Data
   before/after with `aihub pr data-diff --write`. A branch template's block
   (e.g. "Release metadata") stays last; aihub keeps it there.
5. Report the PR link and how many criteria are proven.

## Limits
{{limits}}
