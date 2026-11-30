# Richtlijnen voor unittests

Unittests in deze repository. TODO: noem waar de integratietests staan en welke gids ze volgen.

## Rules

- Schrijf een unittest alleen als hij een echte fout vangt die de linter, de type hints en de integratietests niet vangen; nooit voor een dekkingspercentage.
- Test logica die verwijdert of overschrijft, routering (omgeving, workspace, branch), validatie van bestanden die mensen schrijven, beslislogica met meerdere takken, escaping en het maskeren van geheimen, en één regressietest per fout die een pipeline bereikte.
- Test niet: het inlezen van argumenten en de bedrading van `main()`, aanroepen die alleen doorgeven aan een client, een mock die wordt aangeroepen met de argumenten die de code net doorgaf, logtekst die geen afspraak is, of `_private` helpers.
- Sla een test nooit over, deselecteer, verwijder of verzwak hem nooit om groen te krijgen: herstel de code. Moet een test echt weg, vraag het eerst en zeg in de pull request waarom.
- Eén test per gedrag; de gevallen van één regel staan in één geparametriseerde tabel.
- Controleer uitkomsten (de teruggegeven waarde, de gegooide fout, het verzoek dat wordt verstuurd) en noem de test naar het gedrag.
- Geen netwerk, echte inloggegevens of wachttijden; geef een klok, slaapfunctie of verzoekfunctie mee als parameter in plaats van te patchen.
- Eén testbestand per module, op hetzelfde pad als de module.
- Breekt een refactor een test terwijl het gedrag gelijk blijft, dan controleerde de test de implementatie: herschrijf hem zodat hij het gedrag controleert.
- Meld alleen tests die echt gedraaid hebben, en noem tests die vóór de wijziging al faalden.
