# Diagnose a red run fast

For a red run whose cause is not clear after the first log read, or when the cause may sit in more than one place.

## 0. Seen before

aihub logs every error of a failed pipeline, Fabric job, notebook or test on this PC (never its own errors). Under a failure it prints `known error [id]: <cause> Fix: <fix>` (use that first) or `seen before [id]: 3x since <date>` (no fix written down yet). Other runs of the last 30 days: `aihub search all "<error>" --kinds logs`. After a fix: `aihub errors learn [<id>] --cause "<why>" --fix "<what to do>" --link AB#12` (a draft on this PC; without an id the error logged last). `aihub errors approve <id>` proposes it to the team repository: only when the user says so.

## 1. All log sources at once

Read the sources yourself, side by side in one message (one run: no subagent, that is about 25x slower). Only for many runs or long log searches: one `aihub-diagnose` per source on the board, all in the same message:

| Source | The subagent reads |
|---|---|
| pipeline | `aihub pipeline logs --failed --run <id>`, then every text in ONE call: `--search "<a>" --search "<b>" --context 3` (text, not a regex; a text without a match is one line). Output stays under 8 KB: `--out <file>` writes all of it |
| Robot | `aihub robot logs --run <id>` (or `--file <output.xml>`): per failed test the failing keywords down to the deepest, its FAIL message and the log lines before it; `--keywords` lists a test's keywords with their status. Never unzip the artifact yourself |
| Fabric or Spark | `aihub fabric failures --item <item>` |
| since the last green run | `aihub pipeline since-green --run <id>` (a pipeline, every repository it checked out); Fabric: `aihub fabric failures --item <item> --since-green` |

Push a fix only for a proven cause: an evidence line of the red run that names it. Unproven: say so and check it the
cheapest way first (one scenario, an existing test), never with a full run. A red run that went green again on the same
commit does not reproduce: say that, and change nothing for it.

Compare with a green run that already exists, never by running the red run again (that only shows flakiness, after an hour).
`since-green` takes a like-for-like green run first: the same parameters (workspace) and the same branch of every other
repository. A `NOT like for like` line names what differs besides the code: say it before blaming a change; it can be the
cause itself (a shared workspace, another branch of a repository). A green run without the failing tests (a smaller test set) proves nothing for them: `since-green` then
also compares with the last green run in which those tests did pass, on any branch or workspace; use both.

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
