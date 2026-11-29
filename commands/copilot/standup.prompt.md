---
mode: agent
description: What I did since yesterday, in 3 to 5 lines
---
Run `aihub standup` (add `--since <window>` when the input names one, e.g. `--since 2d` or `--since today`). Show its 3 to 5 lines as they are, in the team language; add nothing. It only reads; 0 questions.
Input: ${input:args:optional window, e.g. 2d}
