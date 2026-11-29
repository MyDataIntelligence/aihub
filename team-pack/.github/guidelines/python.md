# Python-richtlijnen

Python-code in deze repository. Logging en foutmeldingen staan in [logging](logging.md), tests in [testen](testing.md).

## Rules

- Eerst hergebruiken: zoek in de gedeelde modules voordat je een helper schrijft; breid een bestaande module of functie uit (een parameter erbij) in plaats van een tweede versie te schrijven. Een nieuw bestand alleen als niets past.
- Gebruik de gedeelde helpers van het team. TODO: noem ze met hun module, bijvoorbeeld `require_env` (`src/shared/env.py`).
- Definieer nooit een klasse of functie die onder dezelfde naam al in een andere module bestaat, en importeer nooit een `_private` naam uit een andere module: maak hem eerst publiek in een gedeelde module.
- Een entrypoint-script heeft `main(argv)` en een `if __name__ == "__main__":`-guard. Bij het importeren draait niets: geen API-aanroepen, geen omgevingsvariabelen lezen, geen `sys.path`-wijziging, geen logging-opzet en geen `sys.exit`.
- Lees omgevingsvariabelen alleen in `main()` (of één `from_environment()`-constructor); andere functies krijgen waarden als parameter.
- Gooi het fouttype van het team voor een fout die de gebruiker kan herstellen (TODO: noem het); alleen `main()` maakt er één foutmelding en exitcode 1 van. Onverwachte fouten houden hun traceback.
- Vang `Exception` alleen om context toe te voegen en opnieuw te gooien; geef vanuit een `except` nooit `None` of een leeg resultaat terug.
- Elke HTTP-aanroep heeft een timeout en volgt de paginering; opnieuw proberen alleen als de aanroep idempotent is.
- Invoer van mensen of andere systemen (YAML, JSON) wordt aan de rand gevalideerd met een model dat onbekende sleutels weigert; geef het gevalideerde model door, niet de dict.
- Interne waarden en resultaten zijn bevroren dataclasses; een veranderlijke zegt in een opmerking waarom.
- Imports wijzen omlaag: commando, dan domeinfuncties, dan gedeelde helpers. Verander nooit `sys.path`.
- Geen organisatie, tenant, GUID of basis-URL in een functie; zet die in één module met constanten of configuratie.
- Namen in Engels snake_case met een werkwoord vooraan (`load_config`, `is_valid`), niet `process` of `handle`; constanten in `UPPER_SNAKE_CASE`.
- Tekstbestanden met `encoding="utf-8"`, paden met `pathlib`, tijd als `datetime.now(UTC)`; subprocessen als argumentenlijst met `check=True`, nooit `shell=True`.
- Een opmerking legt uit waarom, niet wat; een `TODO` noemt zijn werkitem. Verwijder uitgecommentarieerde code.
