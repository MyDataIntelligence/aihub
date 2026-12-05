---
title: Run End to End
slash: /story-run
goal: Een groene pull request naar {{target}} met alle acceptatiecriteria bewezen.
reads: De story, de criteria met Hoe getest en Bewijs, de set en team.yaml.
produces: Plan, commits, tests per criterium, een PR met de criteriatabel, een eerlijk eindrapport.
---
# Goal
Maak {{story.type}} #{{story.id}} {{story.title}} af volgens de definition of done hieronder en lever een groene pull request
naar {{target}}. Werk zelfstandig, rapporteer eerlijk en stop bij de stopregels.

## Context
- Story: #{{story.id}} {{story.title}} ({{story.state}}, {{story.iteration}}) in {{story.project}}, toegewezen aan {{story.assignedTo}}.
- Link: {{story.url}}
- Feature-branch: {{branch}}. Doel-branch: {{target}}.
- Repos: {{repos}}
- Fabric-workspace van de feature: {{workspace}}. Alleen daar mag je draaien.{{#if wsUnknown}} Nog onbekend: zoek hem zelf op met `aihub fabric workspaces`, of laat `aihub fabric run` hem bij de branch kiezen; alleen dev/test, nooit ACC/PRD.{{/if}}{{#if wsFallback}} Niets gekoppeld aan deze branch: draai en test in de workspace van {{workspace.fallbackBranch}}.{{/if}}{{#if wsNoFallback}} Niets gekoppeld en geen terugvaltak in team.yaml: zoek hem zelf op; vastleggen: `aihub team set fabric.branchWhenNoWorkspaceLinked feature/integration_test`.{{/if}}{{#if wsUnknown}} Een onbekende workspace is nooit een reden om Fabric over te slaan of te vragen.{{/if}}
- Acceptatiecriteria uit Azure DevOps, elk met Hoe getest en Bewijs:
{{criteria}}
- Taken: {{tasks}}
- Subagents alleen bij lang wachtwerk naast elkaar (pipelines, runs), bij twee of meer repo's die echt tegelijk kunnen, of als ik erom vraag: volg dan de skill `orchestrate` (een `aihub-repo` per repo, jij leest zelf geen code of logs). Anders doe je het zelf, ook kleine wijzigingen over meerdere repo's, met tool-aanroepen naast elkaar. Zeg de aanpak in één regel als je subagents start of als hij wisselt, niet boven elk antwoord.

## Stappen
Doe de stappen in volgorde; na de intake zonder te vragen; in het eindrapport staat per stap de uitkomst. Een stap die hier niets vraagt sla je over met de reden. Vraag ik onderweg iets, dan stuurt dat het lopende werk bij. Alleen als ik in dit gesprek om een takenlijst vroeg, staan de stappen daarop (`aihub todo done <n> --note "<resultaat>"`).
- [ ] Story en criteria lezen | elk criterium is toetsbaar, met Hoe getest en Bewijs
- [ ] Intake, één bericht | `aihub goal suggest --id {{story.id}}` en de intake die het geeft: **Wat er gaat gebeuren**, hooguit 3 vragen met een voorstel, het doel met de `/goal`-regel voor mij; na mijn "ja" de `aihub goal set`-regel en door ("direct": zonder vragen)
- [ ] Branch en worktree | `aihub story start --id {{story.id}}`: branch gekoppeld aan de story
- [ ] Bouwen | `aihub guidelines show --paths <bestanden die je raakt>`: de regels vooraf, code meteen volgens die regels
- [ ] Bestaande gerichte tests draaien | `aihub test changed --run` groen; geen nieuwe unit tests
- [ ] Commit en push | `aihub commit --type <type> --subject "<wat>" --push`
- [ ] Meteen een draft-pull request, teamtemplate ingevuld | `aihub pr create --draft` (in een set `--all-repos`: alle PR's tegelijk): de link; de pipeline ervan loopt terwijl je de criteria bewijst
{{criteria.steps}}
- [ ] Pull request klaar | elk criterium bewezen in de PR (`aihub pr tests add`), daarna `aihub pr update --draft false`
- [ ] Pipeline van de PR | `aihub wait --pr <n>` groen
- [ ] Reviewthreads | `aihub comments get`: elke thread beantwoord en op opgelost
- [ ] Eindrapport | wat gedaan en wat bewezen is

## Definition of done
Klaar is pas klaar als alles hieronder waar is. Is iets niet waar, zeg dat; maak het niet mooier.
1. Acceptatiecriteria: staan ze er, met Hoe getest en Bewijs, dan stem je niets af.
   - Is een criterium vaag ("snel", "goed")? Scherp het aan met de meest letterlijke lezing en zet die aanname in de PR; leg het alleen voor als twee lezingen tot ander werk leiden.
   - Ontbreekt Hoe getest of Bewijs: stel ze voor met /story-criteria {{story.id}} en bouw verder op dat voorstel (zet het in de PR).
   - Geen criteria, of vraag ik eerst de criteria ("eerst de AC"): stel ze voor en wacht op mijn akkoord; geen schrijvend werk (geen wijziging, commit of schrijvende subagent) vóór dat akkoord.
2. Per criterium functioneel bewijs van het soort dat de story vraagt: een run{{#if fabric}} (een Fabric-run in {{workspace}}){{/if}}, een pipeline-run, een data-check met query en verwachte uitkomst,
   of een Robot-test waar de story erom vraagt; een end-to-end- of integratiestory krijgt alleen dat scenario in de bestaande integratietest. Een unit test alleen als de story erom vraagt: geen extra unit tests tenzij ik erom vraag; nooit meer test dan code. Geen criterium zonder bewijs.{{#if fabric}} Test op Fabric alleen in {{workspace}}.{{/if}}{{#if noFabric}} Draai niets op Fabric.{{/if}}
   Een fout in een run: staat er een regel `known fix:` bij, doe die eerst; anders `aihub errors search "<foutregel>"`.
3. Alleen de gerichte tests (de bestanden en modellen die je raakt), nooit de hele suite.
4. Richtlijnen: één keer vooraf, met `aihub guidelines show --paths <bestanden>`; geen `guidelines check` na elke stap: `aihub commit` controleert ze op de eigen regels. Stopt hij op een overtreding, los die op en commit opnieuw. Blijft er een overtreding over, noem die in de PR als open punt, in één gewone zin.
   Commits maak je met aihub, klein, met het storynummer in het bericht; push is push, zonder vraag.
5. Leg per criterium de uitkomst vast: `aihub criteria record --id {{story.id}} --criterion <n> --result pass|fail --evidence <link> --reason "<waarom>"`.
   Een criterium dat niet draaide blijft "nog niet uitgevoerd". Verzin nooit een uitkomst.
6. Een pull request naar {{target}} volgens het teamtemplate, in het {{language}}, functioneel beschreven en zonder technische ruis.
   De titel en de sectie Acceptatiecriteria maakt aihub zelf (uit de criteria en hun teststatus). Is niet alles bewezen, dan maak je de PR
   alleen als concept (`--draft`) en zeg je wat ontbreekt.
7. De pipeline van de PR is groen. Eén `aihub wait` per keer, geen eigen lus (meerdere repo's: `aihub wait --id {{story.id}}`; exit 6: loopt nog, doe intussen de reviewthreads en wacht opnieuw); rood: lees het log, fix, push, opnieuw.
8. Rapportage: PR-link, pipeline, criteria (x van {{criteria.count}} bewezen), wat niet is uitgevoerd en waarom. Wat je toevoegde of wijzigde (ook tests) haal je uit `git diff {{target}}...HEAD --stat` per repo, nooit uit je geheugen. Doel bereikt: `aihub goal done --id {{story.id}}`.
9. Meldt aihub dat het gesprek groot is: `aihub handoff --new-chat --id {{story.id}}` en geef mij zijn regel.

{{#if planFirst}}
## Plan first
Toon eerst een plan: stappen per repo, de criteria per stap en de tests. Schrijf het ook naar het bestand dat
`aihub story plan-file --id {{story.id}}` noemt, zet `aihub story progress --id {{story.id}} --waiting plan --plan-file <dat bestand>`
en wacht op mijn OK.
Wijkt de uitvoering later af van het plan, meld dat voordat je verdergaat.
{{/if}}
{{#if setActive}}
## Status van de story
De story staat op Active en is aan mij toegewezen. Zijn alle criteria bewezen en is de pipeline van de PR groen, zet hem
dan op Resolved: `aihub workitem state --id {{story.id}} --to Resolved`. Anders laat je de status staan.
{{/if}}

## Wachten op mij
Stel je mij een vraag of wacht je op mijn goedkeuring, zet dan eerst
`aihub story progress --id {{story.id}} --waiting input` (of `--waiting approval`). Ga je daarna verder, dan wist je volgende
`aihub story progress`-aanroep dat vanzelf.

## Stopregels
- Dezelfde fout drie rondes achter elkaar: probeer één andere aanpak; lukt dat niet, noteer de taak als geblokkeerd (fout en stand) en ga door met de rest. Vraag pas als er niets anders meer te doen is.
- Een aanmeldprobleem (`aihub doctor`) of een conflict dat je niet veilig kunt oplossen: stop en toon de exacte fout.
- Twijfel over wat de story vraagt: kies de meest letterlijke lezing en noteer de aanname; vraag alleen als twee lezingen tot ander werk leiden.

## Grenzen
{{limits}}
