---
title: Fix Red Pipeline
slash: /story-fix-pipeline
goal: Een groene pipeline voor de PR van de story.
reads: Het log van de rode run.
produces: Een fix, gepusht, gevolgd tot groen.
---
# Fix Red Pipeline
Maak de pipeline van story #{{story.id}} ({{branch}}) groen.

## Doe
1. `aihub pipeline status` en `aihub pipeline logs --failed`: lees de eerste echte fout.
   Daarna `aihub pipeline since-green --run <id>`: wat veranderde sinds de laatste groene run (zelfde branch, anders
   staging), per repository; begin bij de wijzigingen die de fout noemt. Fix alle fouten van de run in één keer.
2. Fix de oorzaak in de code (nooit de pipeline-definitie of een test verzwakken om groen te krijgen; verandert het gedrag bewust of vraag ik het, pas de test dan aan het nieuwe gedrag aan en zeg het in de PR), draai de gerichte test, commit en push
   met aihub.
3. Wacht op de nieuwe run: `aihub wait --pr <n>` (exit 6: nog niets, opnieuw).
4. Dezelfde fout drie rondes achter elkaar: stop en vraag hoe verder.

## Grenzen
{{limits}}
