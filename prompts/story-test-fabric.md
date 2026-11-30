---
title: Test on Fabric
slash: /story-test-fabric
goal: Bewijs per criterium dat de feature werkt, met een link naar het bewijs.
reads: De criteria met Hoe getest en Bewijs; de feature-workspace uit team.yaml.
produces: Een tabel criterium, hoe getest, uitkomst, link; de teststatus op de story.
---
# Test on Fabric
Test story #{{story.id}} per criterium in de workspace van de featurebranch.

## Lees
- de criteria van de story met "Hoe getest" en "Bewijs":
{{criteria}}
- de workspace van de featurebranch: {{workspace}}

## Doe
1. Zoek de workspace: {{workspace}}.{{#if wsUnknown}} Nog onbekend: `aihub fabric workspaces`, of laat `aihub fabric run` hem bij de branch kiezen; alleen dev/test, nooit ACC/PRD.{{/if}}{{#if wsFallback}} Niets gekoppeld aan deze branch: draai en test in de workspace van {{workspace.fallbackBranch}}.{{/if}}{{#if wsNoFallback}} Niets gekoppeld en geen terugvaltak in team.yaml: zoek hem zelf op; vastleggen: `aihub team set fabric.branchWhenNoWorkspaceLinked feature/integration_test`.{{/if}}{{#if wsUnknown}} Een onbekende workspace is nooit een reden om Fabric over te slaan of te vragen.{{/if}} Bestaat die niet: stop en meld het.
2. Synchroniseer de branch {{branch}} en draai wat "Hoe getest" noemt (`aihub fabric run`, `aihub fabric sql`): onafhankelijke items in één `aihub fabric run --item A --item B --wait`, alleen een stap die het resultaat van een andere nodig heeft daarna. Na een copy ververst aihub de SQL-endpoint zelf: geen refresh-notebook.
3. Voer per criterium de check uit: query met verwachte uitkomst, of de run.
4. Leg per criterium vast: `aihub criteria record --id {{story.id}} --criterion <n> --result pass|fail --evidence <link> --reason "<uitkomst>"`.

## Lever
Een tabel: criterium, hoe getest, uitkomst, link. Elk criterium krijgt een uitkomst; schrijf "nog niet uitgevoerd" als iets
niet draaide. `aihub criteria status --id {{story.id}}` toont de stand.

## Grenzen
{{limits}}
