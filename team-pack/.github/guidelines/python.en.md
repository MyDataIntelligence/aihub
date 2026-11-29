# Python guidelines

Python code in this repository. Logging and error messages are in [logging](logging.md), tests in [testing](testing.md).

## Rules

- Reuse first: search the shared modules before writing a helper; extend an existing module or function (add a parameter) instead of writing a second version. A new file only when nothing fits.
- Use the team's shared helpers. TODO: list them with their module, for example `require_env` (`src/shared/env.py`).
- Never define a class or function that already exists under the same name in another module, and never import a `_private` name from another module: make it public in a shared module first.
- An entrypoint script has `main(argv)` and an `if __name__ == "__main__":` guard. Nothing runs at import time: no API calls, environment reads, `sys.path` changes, logging setup or `sys.exit`.
- Read environment variables only in `main()` (or one `from_environment()` constructor); other functions get values as parameters.
- Raise the team's error type for a failure the user can fix (TODO: name it); only `main()` turns it into one error message and exit code 1. Unexpected errors keep their traceback.
- Catch `Exception` only to add context and re-raise; never return `None` or an empty result from an `except`.
- Every HTTP call has a timeout and follows pagination; retries only where the call is idempotent.
- Input written by people or other systems (YAML, JSON) is validated at the edge with a model that rejects unknown keys; pass the validated model on, not the dict.
- Internal values and results are frozen dataclasses; a mutable one says why in a comment.
- Imports point downward: command, then domain functions, then shared helpers. Never change `sys.path`.
- No organisation, tenant, GUID or base URL in a function body; put it in one constants or configuration module.
- Names in English snake_case with a verb first (`load_config`, `is_valid`), not `process` or `handle`; constants in `UPPER_SNAKE_CASE`.
- Text files with `encoding="utf-8"`, paths with `pathlib`, time as `datetime.now(UTC)`; subprocesses as an argument list with `check=True`, never `shell=True`.
- A comment explains why, not what; a `TODO` names its work item. Delete commented-out code.
