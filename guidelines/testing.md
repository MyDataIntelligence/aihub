---
applyTo: "**/test_*.py,**/*_test.py,**/tests/**/*.py"
---
# Unit tests

Unit tests. Integration tests have their own topic.

## Rules

- Write a unit test only when it catches a real failure that the linter, the type hints and the integration tests do not catch; never for a coverage number.
- Test logic that deletes or overwrites, routing (environment, workspace, branch), validation of files people write, decision logic with several branches, escaping and secret masking, and one regression test per defect that reached a pipeline.
- Do not test argument parsing and `main()` wiring, calls that only pass on to a client, a mock called with the arguments the code just passed, log text that is not a contract, or `_private` helpers.
- Never skip, deselect, delete or weaken a test to get green while the behaviour should stay: fix the code. When the behaviour changes on purpose (the story or the user says so) or the user asks for it, update the test to the new behaviour at once and say it in the pull request; a test that must go entirely: ask first.
- One test per behaviour; the cases of one rule go in one parametrized table.
- Assert on outcomes (return value, raised error, the request that is sent) and name the test after the behaviour.
- No network, real credentials or sleeps; pass a clock, sleep or request function as a parameter instead of patching.
- One test file per module, on the same path as the module.
- A refactor that breaks a test while the behaviour stays the same means the test checked the implementation: rewrite it to check the behaviour.
- Report only tests that actually ran, and name tests that already failed before the change.
