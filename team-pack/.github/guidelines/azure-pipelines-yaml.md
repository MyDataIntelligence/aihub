# Azure Pipelines-YAML

Pipeline- en template-YAML in deze repository. TODO: noem de mappen van jullie step-, job- en stage-templates.

## Rules

- Elke template begint met een `parameters:`-lijst; elke parameter heeft een `name` en een `type`, en `values:` voor een vaste set keuzes.
- Een verplichte parameter heeft geen standaardwaarde (ook niet `''`), en een parameter die de template niet gebruikt, gaat weg.
- Geef gegevens via parameters aan een template door, nooit via een stage-variabele of een jobnaam die de aanroeper toevallig definieert.
- `${{ }}` voor parameters en waarden die vóór de run bekend zijn, `$[ ]` voor uitvoer van andere jobs en stages, `$(NAME)` alleen in taakinvoer en `env:`; een variabele die een stap tijdens de run zet, is in `${{ variables.X }}` nog leeg.
- Een eigen conditie begint met `succeeded()` (of `succeeded('Stage')`), omdat ze de standaard vervangt.
- Vergelijk branches met `eq` of `startsWith` op de volledige ref (`refs/heads/feature/`), nooit met `contains`; een PR-build heeft `refs/pull/<n>/merge`.
- Gedrag per repository of omgeving staat in één datastructuur (een objectparameter of een variabelentemplate), niet in herhaalde condities.
- Een blok stappen dat in meer dan één job voorkomt, wordt een template; stages die alleen in waarden verschillen, komen uit één `${{ each }}`.
- Geheimen alleen via `env:`, nooit in `arguments:`, een URL of een opdrachtregel; elk geheim dat met `task.setvariable` wordt gezet, heeft `issecret=true`.
- Een stap waarvan de uitvoer elders wordt gelezen, heeft een vaste `name:`.
- Inline scripts zijn hooguit ongeveer 15 regels en beginnen met `set -euo pipefail` (Bash) of `$ErrorActionPreference = 'Stop'` (PowerShell); langere logica gaat naar een getest script.
- Een inline fout is één regel `##vso[task.logissue type=error]` met wat te doen, gevolgd door `exit 1`; zet nooit onbetrouwbare tekst in een opdrachtregel.
- Elke job heeft `timeoutInMinutes`; stappen die een netwerkdienst aanroepen, hebben `retryCountOnTaskFailure`; tools en pakketten hebben een vaste versie.
- `continueOnError: true` alleen voor stappen die resultaten publiceren; `persistCredentials: true` alleen als de job pusht, met een opmerking waarom.
- Elke stap heeft een Engelse `displayName` in de gebiedende wijs, uniek binnen de job.
