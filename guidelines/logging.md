---
applyTo: "**/*.py"
---
# Logging and error messages

How code logs and how errors read. The team logger itself (module, import, configure call, debug variable) comes from `guidelines.logging` in team.yaml, or aihub finds it in the repository; it is named under "error handling, logging and reuse".

## Rules

- New and changed code logs through the team logger, one logger per module. <!-- check: forbid "logging\.getLogger\(" in **/*.py except {{loggerModule}},**/tests/**,**/test_*.py -->
- A file that already writes its output with `print` keeps that style; add `print` lines like the ones around them and do not mix in a logger.
- A new script never uses `print`; tests may.
- Only the entrypoint configures logging, in `main()` or under `if __name__ == "__main__":`; a module only gets its logger. Never `logging.basicConfig` or an own handler. <!-- check: forbid "logging\.basicConfig\(" in **/*.py except {{loggerModule}} -->
- Debug output is switched on with the team's environment variable, never with a fixed level in code. Large payloads (JSON, definitions) only at debug.
- Levels: debug = details to find a fault; info = one line per step the user sees (start, done, counts); warning = unusual, the run goes on, say what to check; error = failed.
- Every error message and error log says what went wrong, with the value, and what to do: the file, key or parameter to change and a valid example.
- The language of a message follows the file. No emoji.
- Pass values as arguments (`LOGGER.info("Deployed: name=%s", name)`), not as an f-string.
- Never log tokens, headers, response bodies or full payloads above debug, and never put the exception text of an HTTP call in an error message.
- Never write Azure DevOps logging commands (`##vso[`, `##[`) yourself in Python: use {{pipelineCommandHelper|the repository's helper for Azure DevOps logging commands}}. Azure DevOps runs any printed line that contains `##vso[`. <!-- check: forbid "##(vso)?\[" in **/*.py except {{pipelineCommandHelperModule}} -->
- An error on the run is always followed by a non-zero exit code, and a step never fails without an error message.
- An error in a repository file names the file and the line.
