---
applyTo: "**/*.py"
---
# Structure

How a change is shaped. It applies next to a repository's own Python guideline, which wins only for the python topic.

## Rules

- Smallest change: no wrapper, class, factory or config object for one use; no unused parameter, flag or branch; no `try/except` that only logs or re-raises; no log line per step.
- A script ({{scriptFiles|an entrypoint}}) does one task: `main(argv)` calls functions in {{sharedCodeFolders|the shared modules}}; a new function or class goes there, not into the script. <!-- check: forbid "^(async def |def |class )(?!main\b)" in {{scriptFiles}} -->
- A script's file name starts with a verb: `create_workspace.py`, `check_connections.py`. <!-- check: name "^(add|apply|build|calculate|check|clean|compare|connect|convert|copy|create|delete|deploy|download|export|fetch|generate|get|import|ingest|list|load|merge|migrate|move|parse|publish|read|refresh|remove|rename|restore|run|send|set|start|stop|sync|transform|trigger|update|upload|validate|verify|write)_" in {{scriptFiles}} -->
- A function in {{sharedCodeFolders|the shared modules}} is generic: what varies is a parameter; it knows no script, story, environment or organisation (no GUID or URL), reads no environment variable, never prints or exits. <!-- check: forbid "os\.environ|os\.getenv\(|print\(|sys\.exit\(" in {{sharedCodeFiles}} -->
- A new file in {{sharedCodeFolders|the shared modules}}: each public function's docstring has one short example. <!-- check: require "Example|>>>" in {{sharedCodeFiles}} -->
