# Instructies en richtlijnen onderhouden

Agents lezen bij elke taak de passende richtlijnen, dus elk woord kost bij elke taak tokens.

## Rules

- Elke regel staat op één plek; werk de bestaande bron bij in plaats van een kopie toe te voegen.
- Een regel voor de hele repository hoort in de `AGENTS.md` in de wortel, regels voor bestandssoorten of paden in een richtlijn met haar instructie, een herhaalbare taak met stappen in een skill.
- Een instructie (`.github/instructions/<onderwerp>.instructions.md`) kiest alleen wanneer een richtlijn geldt: een `applyTo` tussen aanhalingstekens, gescheiden door komma's, relatief aan de wortel, en één regel met een relatieve link naar de richtlijn.
- Controleer dat elke `applyTo` op echte paden in deze repository past; `aihub guidelines lint` meldt er een die nergens op past.
- Een richtlijn begint met één zin over wat ze dekt, dan `## Rules`, dan uitleg en voorbeelden alleen waar een regel niet vanzelf spreekt.
- Schrijf elke regel als één opsommingsteken op één regel; regels in een tabel worden niet als regel gelezen.
- Schrijf alleen wat het team besloot en een model niet kan weten: jullie helpers, paden, afspraken en besluiten. Laat algemene goede praktijk weg, en wat een linter of de CI al afdwingt.
- Een richtlijn blijft onder ongeveer 600 woorden; splits een langere per onderwerp.
- Gebruik relatieve links, geen persoonlijke paden en geen echte namen in voorbeelden.
- Een regel die een machine kan controleren krijgt een markering op zijn regel: `<!-- check: forbid "regex" in glob except glob -->`; `aihub guidelines check` meldt dan de gewijzigde regels die hem breken.

## Een onderwerp toevoegen

1. Controleer dat het onderwerp nog niet bestaat.
2. Schrijf `.github/guidelines/<onderwerp>.md` met `## Rules` vooraan.
3. Voeg `.github/instructions/<onderwerp>.instructions.md` toe met de `applyTo` en één regel "Lees en volg [<onderwerp>-richtlijnen](../guidelines/<onderwerp>.md)."
4. Draai `aihub guidelines lint` en `aihub guidelines show --paths <een passend bestand>`: de regels staan erin.
