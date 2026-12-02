---
name: research
description: "Researches with live probes whether something is possible, and finds infrastructure in Terraform. Use when the user asks whether something is possible or how it could work in Fabric, Azure DevOps, dbt or CI/CD, even without the word 'kan-dit': 'kan ik in Fabric ...', 'kan een pipeline een notebook starten', 'is het mogelijk om', 'werkt X samen met Y', 'zoek uit of', 'hoe zou dat kunnen', 'can I ... from a pipeline', 'is it possible to', '/kan-dit', '/can-it'. Research with aihub probes and keep a report; never answer from memory. Also when the question is about Terraform or infrastructure code: 'where is this defined in Terraform', 'what does this change touch', 'waar staat de state', 'moet er een plan komen'."
---
# Research: is this possible? Where is it in Terraform?

## When
A question about what Fabric, Azure DevOps, dbt or CI/CD can do: research it with the CLI, never from memory. A yes/no question in the middle of other work: one probe, the answer in the chat, no report; the report (steps 2-3) only for "zoek uit", "onderzoek", "/kan-dit" or a question that is the whole request. Or where something is defined in Terraform. Do not read `team.yaml`.

## Steps
### Is this possible ("kan dit?", /kan-dit)
1. Probe, read-only, one or two commands: `aihub probe api --get <docs url>` (prints the page's main text), `aihub probe fabric capacity --feature <name>`, `aihub probe fabric endpoint workspaces/{workspace}/<path>`, `aihub probe devops feature pipelines`. Add Microsoft Learn sources with a link.
2. Write `report.md` with your file-write tool (not a shell here-string or heredoc), in the team language with exactly these headings (no template call needed): `# <question>`, `## Verdict` (Ja/Nee/Deels), `## Hoe`, `## Bewijs` (probe command and YES/NO/UNKNOWN), `## Waar hoort het: Fabric, DevOps/CI-CD of beide?` (`### Fabric`, `### Azure DevOps`, `### Samen`, ending "Advies: ..."; see [where](references/where.md)), `## Bronnen` (link and date), `## Grenzen en risico's`, `## Inschatting inspanning`, `## Open vragen`. Mark what has no source `niet geverifieerd`.
3. Always last: `aihub research save --file report.md`. It checks the headings and prints `saved <path>`. The task is not done before that line; a report only in the chat counts as not done. `--wiki <page>` only when the user asked for the wiki.
4. Answer in the chat with the verdict and the "how" in a few lines and the saved path. A proof of concept is a separate request.

Example: "Kan een DevOps-pipeline een Fabric-notebook starten?"
```sh
aihub probe api --get https://learn.microsoft.com/fabric/data-engineering/notebook-public-api
aihub research save --file report.md
```
Two calls.

### Terraform ("waar staat dit in Terraform")
Find, explain, never apply: [terraform](references/terraform.md). Never run `terraform plan` or `terraform apply` yourself and never touch state; a plan or apply runs only in the team pipeline after an explicit yes.

## What the CLI fills
Probes use the user's sign-in and print YES, NO or UNKNOWN with the status; a docs page gives its main text. Repository list, clone folder, pipeline names and run state.

## If it fails
Not signed in: `aihub doctor`. UNKNOWN is not NO: report a 403 as open. A missing heading: save names it, add it and save again. Never invent file names, resource names or plan output.

Done is done: no closing question.
