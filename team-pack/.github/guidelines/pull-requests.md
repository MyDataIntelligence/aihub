# Pull requests

Branches, commits en pull requests in deze repository. aihub vult het sjabloon en de testtabel (`aihub pr create`); dit bestand bevat wat het team daarbovenop besloot. TODO: vul jullie branchnamen en releaselabels aan.

## Rules

- Branchnamen zijn kleine letters met streepjes, met het type als voorvoegsel: `feature/<story-id>-<slug>`.
- Eén doel per pull request; refactoren los van gedragswijzigingen; geen opmaak die er niets mee te maken heeft. Boven ongeveer 400 gewijzigde regels: splitsen, of zeggen waarom niet.
- De titel zegt in de gebiedende wijs wat er verandert, nooit de branchnaam.
- De beschrijving volgt het teamsjabloon dat Azure DevOps invoegt: alleen de koppen daarvan, kort, voor de reviewer.
- Testresultaten in de beschrijving: alleen tests die echt gedraaid hebben, als wat gecontroleerd is, verwacht, werkelijk en het bewijs (een link of een bestand); een test die niet gedraaid heeft, is "nog niet uitgevoerd".
- Vóór de review: de controles die gelden hebben gedraaid, en tijdelijke wijzigingen (debug-uitvoer, een vastgezette branchverwijzing, overgeslagen controles) zijn weg.
