import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { run as refine } from "../src/commands/refine.js";
import type { ApiRunner } from "../src/lib/opencodeApi.js";
import type { RefineContext } from "../src/lib/refineContext.js";
import { isRestWrite } from "../src/lib/trace.js";
import { featureWorld } from "./refineContextWorld.js";

const SESSION = "ses_writer1";
/** A fake `opencode api` that takes every message. */
function chat() {
  const prompts: string[] = [];
  const run: ApiRunner = (args) => {
    const [, method, path, , data] = args;
    if (method === "POST" && /\/prompt$/.test(path)) prompts.push((JSON.parse(data) as { text: string }).text);
    return { status: 0, stdout: JSON.stringify({ data: { id: SESSION, title: "chat" } }), stderr: "" };
  };
  return { run, prompts };
}

describe("aihub refine context: the feature, its stories and their pull requests around one story", () => {
  it("gives the feature with its criteria, the sister stories, the pull requests, how it was done before, the repositories, wiki and pipelines, within the budget", async () => {
    const w = featureWorld();
    await refine(["context", "--id", "13"], w.ctx);
    const text = w.lines.join("\n");
    expect(text.length).toBeLessThanOrEqual(7000);
    // the feature and what it demands
    expect(text).toContain('Feature #10 "Klantorders dagelijks in het rapportageplatform" [Active], under epic #1 "Verkoopdata"');
    expect(text).toContain("feature AC 3: Elke nieuwe tabel heeft dbt-tests (unique, not_null) en een Robot-integratietest.");
    // the sister stories: the running one first, with who works on it; a task is not a sister story
    expect(text).toContain("Sister stories under the feature (3: 2 done, 1 running, 0 new):");
    expect(text).toMatch(/story #14 \[Active, Other Dev\] Orderstatus-historie bijhouden.*PRs: !24\./);
    expect(text).toMatch(/story #12 \[Closed\] Orders modelleren in dbt.*Criteria: fct_orders heeft één rij per orderregel; De dbt-tests unique en not_null slagen\. PRs: !22, !23\./);
    expect(text).not.toContain("Overleg plannen");
    // pull requests: state, target, repository, summary, files per folder, the open review point
    expect(text).toContain('PR !24 [open -> main] dwh-dbt "Orderstatus-historie in fct_orders" (story #14)');
    expect(text).toContain("open review points (1): models/marts/sales/fct_orders.sql: De join op order_id verdubbelt regels bij twee statussen per dag.");
    expect(text).toContain("files (4): models/marts 2, models/staging 2");
    // a pull request that only names the story is found too, and marked
    expect(text).toContain('PR !25 [abandoned -> main] platform-tests "Testdata retouren voorbereiden #13" (story #13, named only)');
    // how it was done before: repository, folders, the kind of files, how it was tested
    expect(text).toContain("PR !21 (story #11): ingest-jobs: jobs/orders, src/ingest, tests/ingest; pattern: job yaml + python + test");
    expect(text).toContain("tested: Job ingest_orders gedraaid op DEV met het bestand van gisteren | 1.240 regels geladen");
    expect(text).toContain("tested: Robot-suite orders_flow gedraaid door pipeline robot-integration op DEV: 3 van 3 geslaagd");
    // where this story probably lands, with the pipelines of those repositories
    expect(text).toMatch(/dwh-dbt: models\/marts, models\/staging \(PR !24, PR !22\); pipelines: dwh-dbt-ci/);
    expect(text).toMatch(/platform-tests: robot\/orders, robot\/resources \(PR !23\); pipelines: robot-integration \(integration test\)/);
    // a file an open pull request of a sister story changes
    expect(text).toContain("dwh-dbt: models/marts/sales/fct_orders.sql (PR !24, story #14)");
    expect(text).toContain('wiki "Data / Orderstroom": De orders gaan van landingszone naar fct_orders.');
    expect(text).toContain("More: aihub refine context --id 13 --expand pr:<n> | story:<n> | all");
    // read-only, and few requests: three for the work items, one list of pull requests, three or four per pull request
    expect(w.calls.filter((c) => isRestWrite(c.method, new URL(c.url).pathname.split("/_apis/")[1])).length).toBe(0);
    expect(w.calls.filter((c) => /\/wit\/workitems[/?]/.test(c.url) && /test-project\/_apis/.test(c.url)).length).toBe(3);
    expect(w.calls.length).toBeLessThanOrEqual(30);
  });

  it("says in so many words when the feature has no criteria, and goes on when the wiki cannot be searched", async () => {
    const w = featureWorld({ featureCriteria: false, wikiDown: true });
    await refine(["context", "--id", "13"], w.ctx);
    const text = w.lines.join("\n");
    expect(text).toContain("  feature has no criteria");
    expect(text).not.toContain("feature AC 1");
    expect(text).toContain("Note: the wiki was not searched (Wiki search is not available in this Azure DevOps organisation).");
    expect(text).toContain("PR !22");
  });

  it("stays inside a small budget and says per part what it left out; the details come on request", async () => {
    const w = featureWorld();
    await refine(["context", "--id", "13", "--budget", "1800"], w.ctx);
    const small = w.lines.join("\n");
    expect(small.length).toBeLessThanOrEqual(1800);
    expect(small).toMatch(/\(\+\d+ more (pull requests|sister stories|files)\)|cut at 1800 characters/);

    w.lines.length = 0;
    await refine(["context", "--id", "13", "--expand", "pr:22"], w.ctx);
    const pr = w.lines.join("\n");
    expect(pr).toContain("models/staging/orders/_orders.yml");
    expect(pr).toContain("dbt build --select stg_orders+ op DEV: 2 modellen, 6 tests geslaagd");
    expect(pr).toContain("pattern: dbt model + dbt yaml");

    w.lines.length = 0;
    await refine(["context", "--id", "13", "--expand", "feature"], w.ctx);
    expect(w.lines.join("\n")).toContain("2. Afgekeurde regels komen met een reden in een quarantainetabel.");

    w.lines.length = 0;
    await refine(["context", "--id", "13", "--expand", "all"], w.ctx);
    expect(w.lines.join("\n")).toMatch(/the whole context of story 13 \(\d+ characters, 5 pull requests, 3 sister stories\) is in .*refine-context-13\.txt/);
  });

  it("is read once: a second call within two minutes makes no request, --refresh and a later call do", async () => {
    const w = featureWorld();
    await refine(["context", "--id", "13", "--json"], w.ctx);
    const first = JSON.parse(w.lines[0]) as RefineContext;
    expect(first.feature?.criteria.length).toBe(3);
    expect(first.prs.find((p) => p.id === 22)?.url).toBe("https://dev.azure.com/ferron-test/test-project/_git/dwh-dbt/pullrequest/22");
    expect(first.siblings.find((x) => x.id === 12)?.url).toBe("https://dev.azure.com/ferron-test/test-project/_workitems/edit/12");
    const n = w.calls.length;
    w.later(60_000);
    await refine(["context", "--id", "13", "--json"], w.ctx);
    expect(w.calls.length).toBe(n);
    w.later(120_000);
    await refine(["context", "--id", "13"], w.ctx);
    // the completed pull requests are kept longer: only the work items, the open pull request and the lists are read again
    expect(w.calls.length).toBeGreaterThan(n);
    expect(w.calls.slice(n).some((c) => /pullrequests\/22\//.test(c.url))).toBe(false);
    expect(w.calls.slice(n).some((c) => /pullrequests\/24\/threads/.test(c.url))).toBe(true);
  });
});

describe("the refinement uses the context", () => {
  it("ask gives the agent the context with the instruction, without a search of its own; a line keeps its sources", async () => {
    const w = featureWorld();
    w.ctx.env.OPENCODE_SESSION_ID = SESSION;
    await refine(["ask", "--id", "13", "--title", "Retourorders toevoegen aan de orderstroom"], w.ctx, chat().run);
    const asked = w.lines.join("\n");
    expect(asked).toContain("feature AC 2: Afgekeurde regels komen met een reden in een quarantainetabel.");
    expect(asked).toContain("How it was done before (completed pull requests under the feature):");
    expect(asked).toContain('Give such a line "sources", e.g. ["feature AC 2"], ["PR !12"], ["story #8"]');

    const file = join(w.ctx.cwd, "v1.json");
    writeFileSync(
      file,
      JSON.stringify({
        sections: {
          summary: ["Retouren staan naast de orders, zodat de netto-omzet klopt."],
          criteria: [{ text: "Afgekeurde retourregels komen met een reden in de quarantainetabel.", sources: ["feature AC 2"] }, { text: "fct_returns heeft één rij per retourregel." }],
          tasks: [{ repo: "dwh-dbt", text: "stg_returns en fct_returns naast fct_orders, met _returns.yml.", sources: ["PR !22", "story #12"] }],
          tests: [{ criterion: "ac-2", text: "dbt build --select stg_returns+ op DEV; tests unique en not_null slagen.", source: "PR !22" }],
          risks: [{ text: "PR !24 wijzigt fct_orders.sql; eerst afstemmen.", sources: ["PR !24", "story #14"] }, { text: "De bron levert retouren later aan.", sources: ["PR !999", "story 13 beschrijving", "feature AC 9", "de gebruiker"] }],
        },
      }),
      "utf8",
    );
    w.lines.length = 0;
    await refine(["write", "--id", "13", "--file", file, "--json"], w.ctx, chat().run);
    const v = (JSON.parse(w.lines[0]) as { refs: { sections: Record<string, { id: string; sources?: string[] }[]> }[] }).refs[0].sections;
    expect(v.criteria[0].sources).toEqual(["feature AC 2"]);
    expect(v.criteria[1].sources).toBeUndefined();
    expect(v.tasks[0].sources).toEqual(["PR !22", "story #12"]);
    expect(v.tests[0].sources).toEqual(["PR !22"]);
    // a pull request or criterion that is not in the context was made up: it is not kept as a source; the story itself is none
    expect(v.risks[1].sources).toEqual(["de gebruiker"]);

    // the next round reads `show`: the lines with their sources, and the context again from the local file (no request)
    const n = w.calls.length;
    w.later(10 * 60_000);
    w.lines.length = 0;
    await refine(["show", "--id", "13"], w.ctx, chat().run);
    const shown = w.lines.join("\n");
    expect(shown).toContain("ac-1: Afgekeurde retourregels komen met een reden in de quarantainetabel. (source: feature AC 2)");
    expect(shown).toContain("risk-1: PR !24 wijzigt fct_orders.sql; eerst afstemmen. (source: PR !24, story #14)");
    expect(shown).toContain("feature AC 2: Afgekeurde regels komen met een reden in een quarantainetabel.");
    expect(w.calls.length).toBe(n);
  });

  it("the request from the Refine page carries the context in the same message, as long as it fits one", async () => {
    const w = featureWorld();
    const c = chat();
    await refine(["request", "--id", "13", "--session", SESSION, "--title", "Retourorders toevoegen aan de orderstroom"], w.ctx, c.run);
    expect(c.prompts.length).toBe(1);
    expect(c.prompts[0].split("\n")[0]).toBe("Refine story 13: write v1");
    expect(c.prompts[0]).toContain("feature AC 1: Elke orderregel staat uiterlijk 07:00 in de rapportagelaag.");
    expect(c.prompts[0]).toContain("PR !22");
    expect(c.prompts[0]).toContain("aihub refine write --id 13 --file <that file>");
    expect(JSON.stringify({ text: c.prompts[0] }).length).toBeLessThanOrEqual(6000);
  });

  it("a story whose context cannot be read is refined from the story alone, and the agent is told why", async () => {
    const w = featureWorld();
    w.ctx.env.OPENCODE_SESSION_ID = SESSION;
    await refine(["ask", "--id", "999", "--title", "Unknown story"], w.ctx, chat().run);
    const asked = w.lines.join("\n");
    expect(asked).toContain("The context of the feature (sister stories, earlier pull requests) could not be read:");
    expect(asked).toContain("aihub refine write --id 999 --file <that file>");
  });
});
