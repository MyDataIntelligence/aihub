# Watching in the background

"laat het me weten", "hou het in de gaten", "let me know when it is done": start a background watch instead and carry on; it
ends by itself:

```sh
aihub watch --pr 42 --until done --notify
```

`--until comment` or `vote` waits for a new comment or vote. Add `--client opencode|codex|claude|copilot` (and `--session <id>`)
so the Open button resumes this session. `aihub watch list` and `stop` manage it.

"Tell me whenever something needs me", without a PR: the one poller over everything of mine:

```sh
aihub watch --mine --notify
```

At most ONE toast per poll round (and per 2 minutes), with Open and "Stil 1 uur". Default `needed`: only mentions, review
requests, replies to the user and their red builds; plain comments wait in `aihub watch events`. Levels:
`aihub watch config --notify all|needed|off`; "stil voor een uur": `aihub watch quiet --for 1h` (`--until 18:00`, `--off`).
Stop: `aihub watch stop --id mine`. `--at-logon` (Windows) starts it at sign-in, without a window; `aihub watch --remove-at-logon`
undoes it.

While waiting, do not poll by hand. Example: the link `.../pullrequest/42` gives `aihub pipeline follow --pr 42`.
