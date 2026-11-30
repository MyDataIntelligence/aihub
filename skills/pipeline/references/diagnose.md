# Diagnose a red run fast

For a red run whose cause is not clear after the first log read, or when the cause may sit in more than one place.

## 1. All log sources at once

Read the sources yourself, side by side in one message (one run: no subagent, that is about 25x slower). Only for many runs or long log searches: one `aihub-diagnose` per source on the board, all in the same message:

| Source | The subagent reads |
|---|---|
| pipeline | `aihub pipeline logs --failed --run <id>`, then `--search "<error>"` |
| Robot | `aihub robot logs --run <id>` (published test results, else `output.xml` from an artifact) |
| Fabric or Spark | `aihub fabric failures --item <item>` |
| since the last green run | `aihub fabric failures --item <item> --since-green`, or the commits between the green and the red commit |

A subagent answers in at most 5 lines: cause, one evidence line copied literally from the log (run, step, line), certainty (zeker, waarschijnlijk, gok). Its notes stay beside the job (`aihub jobs done --details "<notes>"`, no file outside the project). Reading jobs may share a `--key`. Compare the reports; do not open the logs or the notes yourself. Two reports that disagree: ask the subagent that has the detail, in its own session.

## 2. Hypotheses side by side

Only in dev and test. Start the runs that test the hypotheses together: `aihub pipeline run --name A --name B --branch <b>` (at most 6; a pipeline or branch that reads as ACC or PRD is refused), Robot suites with `aihub robot run --suite S --no-wait`, Fabric items in one `aihub fabric run --item A --item B`. Then `aihub wait --run 1 --run 2 --robot 3 --first`: it answers as soon as the first one ends; act on it and wait again for the rest.

A check of under a minute: test the hypotheses one after the other instead.

## 3. Stop and ask

Stop when any of these is true: 2 rounds of hypotheses without a green check, 2 rounds without a new evidence line, the failure does not reproduce in dev or test, the cause lies outside the repositories (rights, capacity, another team's data), or 30 minutes have passed.

Then put the job on waiting with one question, so the bar shows it to the user:

```sh
aihub jobs update --job <job> --state waiting --reason "ruled out: <cause> (<evidence line>); likely: <A> or <B>; choose or give: <what you need>"
```
