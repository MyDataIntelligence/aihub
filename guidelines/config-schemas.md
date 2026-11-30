---
applyTo: "**/schemas/**/*.json,{{configModelFiles}}"
---
# Configuration schemas

JSON Schemas and the models that validate configuration files.

## Rules

- A schema, its model and its template change in the same pull request.
- A new optional field or an extra allowed value goes into the current version.
- A removed or renamed field, a new required field, or a changed meaning or default goes into a new major version; never change the meaning of a field in place.
- Keep the previous version until every configuration file refers to the new one, and say in the release notes what users must change.
- A schema sets `additionalProperties: false` and lists its `required` fields; every field has a `description` and an example in the template.
- Field names follow one style per schema (snake_case for new schemas); never mix styles within a schema.
- A value that differs per environment has one field per environment.
- A rule the schema cannot express (across fields, against another file) goes into the model.
- A validation error names the file, the field, the wrong value and the fix.
