---
mode: agent
description: Explain a pull request
---
Run `aihub pr explain --pr <id or link>` and explain it in plain language, at most 8 lines: why (the story), what changed (files grouped by purpose), the state of the pipelines and open threads, what is still needed to merge. Never guess a fact the CLI does not give. Read only: no comment, vote or complete.
Input: ${input:args:PR id or link}
