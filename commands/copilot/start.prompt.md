---
mode: agent
description: Start a story: branch, link, state
---
Run `aihub story start --id <story id>` (add `--repos a,b` when the input names repositories). Report branch, base and story state in one line, then: "Bouwen is een aparte vraag: zeg 'bouw story <id>'." and STOP: no reading, coding, commit, push or PR in this turn. An error: report it in one line (`aihub doctor` when not signed in).
Input: ${input:args:story id and optional repositories}
