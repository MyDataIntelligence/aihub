# Wiki pages

## One page
1. Write the full new page content to a file, in the team language, based on the code and story. For an update, start from the
   current text: `aihub wiki update --page Team/Home --body-file page.md` prints it as a diff first.
2. Show the diff (a few lines) to the user.
3. Publish: at once when the user asked for the wiki ("zet het op de wiki"), else after a yes:

```sh
aihub wiki update --page Team/Home --body-file page.md --publish
```

Without `--publish` nothing is written. `--page` also takes the page's link from the browser (with its page id): the wiki and
the path come from it. Without a link and with several wikis, the CLI picks the one that has the page, else it names them: then `--wiki <name>`.

Example: "werk de wiki bij met de nieuwe zoekfunctie" is a body file, the diff, then the command with `--publish`: no question.

## Pages from source files
When the user names pages (or a whole wiki) and repositories, folders or files to take the context from:

```sh
aihub wiki update start --project test-project --wiki test-project.wiki --path "/Runbooks/Order export" --sources-file sources.json
```

New pages (a page tree that is not there yet): first show the tree (titles and paths) as one question with the choices, publish only after the answer; never publish a structure the user did not see.

`sources.json` is `[{"project":"test-project","repo":"orders-ingest","path":"/docs"}]` (add `"local": "<folder of the clone>"` for a clone). Then follow the
TASK.md in the answer's `dir`: edit the files under `pages/`, check with `aihub wiki update diff --id <id>`. Publish (at once when the
user asked for the wiki, else after a yes): `aihub wiki update apply --id <id> --path "/Runbooks/Order export"`. A conflict means the page changed meanwhile:
nothing was written.

The CLI fills wiki selection, page lookup, the page version (no overwrite of a newer edit), the diff and creation of a new page
when it does not exist.

A version conflict means someone edited the page: run the command again without `--publish` and merge by hand. Run `aihub doctor`
for access problems.

Rules: only change pages the user named. Put prose in a file, never inline.
