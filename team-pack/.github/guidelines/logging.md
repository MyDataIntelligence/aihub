# Logging en foutmeldingen

Hoe code logt en hoe fouten luiden. De teamlogger zelf (module, import, configure-aanroep, debug-variabele) staat in `guidelines.logging` van `team.yaml`; `aihub guidelines show` noemt hem, dus hij staat hier niet nog eens.

## Rules

- Nieuwe en gewijzigde code logt via de teamlogger, met één logger per module (`LOGGER = get_logger(__name__)` of wat het team daarvoor gebruikt).
- Een bestand dat zijn uitvoer al met `print` schrijft, houdt die stijl; voeg `print`-regels toe zoals die eromheen en meng er geen logger in.
- Een nieuw script gebruikt nooit `print`; tests mogen het.
- Alleen het entrypoint stelt logging in, in `main()` of onder `if __name__ == "__main__":`; een module krijgt alleen zijn logger. Nooit `logging.basicConfig` of een eigen handler.
- Debug-uitvoer gaat aan met de omgevingsvariabele van het team, nooit met een vast niveau in de code. Grote payloads (JSON, definities) alleen op debug.
- Niveaus: debug = details om een fout te vinden; info = één regel per stap die de gebruiker ziet (start, klaar, aantallen); warning = ongewoon, de run gaat door, zeg wat te controleren; error = mislukt.
- Elke foutmelding en elke foutlog zegt wat er misging, met de waarde, en wat je moet doen: het bestand, de sleutel of de parameter om aan te passen en een geldig voorbeeld.
- De taal van een melding volgt het bestand: meldingen in de taal die het bestand al gebruikt. Geen emoji.
- Geef waarden als argumenten door (`LOGGER.info("Uitgerold: name=%s", name)`), niet als f-string.
- Log nooit tokens, headers, response bodies of volledige payloads boven debug.
- Op een fout in de run volgt altijd een exitcode anders dan 0, en een stap faalt nooit zonder foutmelding.
- Een fout in een bestand van de repository noemt het bestand en de regel.
