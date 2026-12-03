---
applyTo: "**/*.py"
---
# Python

Python code. Logging and error messages: the logging topic; tests: the testing topic.

## Rules

- Smallest change: no wrapper, class, factory or config object for one use; no unused parameter, flag or branch; no `try/except` that only logs or re-raises; no log line per step.
- A script ({{scriptFiles|an entrypoint}}) does one task: `main(argv)` calls functions in {{sharedCodeFolders|the shared modules}}; a new function or class goes there, not into the script. <!-- check: forbid "^(async def |def |class )(?!main\b)" in {{scriptFiles}} -->
- A script's file name starts with a verb: `create_workspace.py`, `check_connections.py`. <!-- check: name "^(add|apply|build|calculate|check|clean|compare|connect|convert|copy|create|delete|deploy|download|export|fetch|generate|get|import|ingest|list|load|merge|migrate|move|parse|publish|read|refresh|remove|rename|restore|run|send|set|start|stop|sync|transform|trigger|update|upload|validate|verify|write)_" in {{scriptFiles}} -->
- A function in {{sharedCodeFolders|the shared modules}} is generic: what varies is a parameter; it knows no script, story, environment or organisation (no GUID or URL), reads no environment variable, never prints or exits. <!-- check: forbid "os\.environ|os\.getenv\(|print\(|sys\.exit\(" in {{sharedCodeFiles}} -->
- Reuse first: search {{sharedCodeFolders|the shared modules of the repository}} before writing a helper; extend an existing function (add a parameter) instead of a second version or a same-named copy. A new file only when nothing fits.
- Public functions have a docstring: what it does, in, out, errors and one short example, updated in the same change. <!-- check: require "Example|>>>" in {{sharedCodeFiles}} -->
- Parse JSON text with {{jsonHelper|the repository's shared JSON helper}}, never with `json.loads` in your own code. <!-- check: forbid "json\.loads\(" in **/*.py except {{jsonHelperModule}},**/tests/**,**/test_*.py -->
- Raise {{userErrorClass|the project's own error class}} for a failure the user can fix; only `main()` turns it into one error message and a non-zero exit code. Unexpected errors keep their traceback. <!-- check: forbid "raise (ValueError|Exception)\(" in **/*.py except {{valueErrorAllowedIn}},**/tests/**,**/test_*.py -->
- HTTP calls go through {{httpClient|the repository's shared HTTP client}}; every call has a timeout and follows pagination.
- An entrypoint has `main(argv)` and an `if __name__ == "__main__":` guard; it alone reads environment variables. Nothing runs at import time: no API calls, `sys.path` changes, logging setup or `sys.exit`.
- An `except` adds context and re-raises; it never returns `None` or an empty result.
- Input from people or other systems (YAML, JSON) is validated at the edge by a model that rejects unknown keys; pass the model on, not the dict.
- Internal values and results are frozen dataclasses (a mutable one says why).
- English snake_case names, verb first (`load_config`, `is_valid`), never `process` or `handle`; constants `UPPER_SNAKE_CASE`.
- One function, one job (load, decide, write apart); defaults are the usual case.
- Files with `encoding="utf-8"`, paths via `pathlib`, time as `datetime.now(UTC)`; subprocesses as a list with `check=True`, never `shell=True`.
- A comment explains why, not what; a `TODO` names its work item. Delete commented-out code.
