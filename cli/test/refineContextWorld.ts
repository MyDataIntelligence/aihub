import { saveSettings } from "../src/lib/stories/core.js";
import { ctxFor, fakeFetch, tmp, type Route } from "./helpers.js";

/**
 * A synthetic feature for the refinement context: feature 10 under epic 1, with four stories over three repositories.
 * Stories 11 and 12 are done (completed pull requests 21, 22, 23), story 14 runs (open pull request 24, with an open review
 * point), story 13 is the new one to refine. Pull request 25 only names story 13 in its title (no link on the work item).
 */
export const ORG = "https://dev.azure.com/ferron-test";
export const NOW = Date.parse("2026-12-02T10:00:00Z");

const wi = (id: number) => `${ORG}/_apis/wit/workItems/${id}`;
const up = (id: number) => ({ rel: "System.LinkTypes.Hierarchy-Reverse", url: wi(id) });
const down = (id: number) => ({ rel: "System.LinkTypes.Hierarchy-Forward", url: wi(id) });
const prLink = (repo: string, id: number) => ({ rel: "ArtifactLink", url: `vstfs:///Git/PullRequestId/p1%2F${repo}%2F${id}` });
const branchLink = (repo: string, branch: string) => ({ rel: "ArtifactLink", url: `vstfs:///Git/Ref/p1%2F${repo}%2FGB${encodeURIComponent(branch)}` });

export const REPOS = [
  { id: "r-ingest", name: "ingest-jobs" },
  { id: "r-dbt", name: "dwh-dbt" },
  { id: "r-tests", name: "platform-tests" },
];

export function featureItems(o: { featureCriteria?: boolean } = {}) {
  const story = (title: string, state: string, description: string, criteria: string, extra: Record<string, unknown> = {}) => ({
    "System.WorkItemType": "User Story",
    "System.Title": title,
    "System.State": state,
    "System.Description": description,
    "Microsoft.VSTS.Common.AcceptanceCriteria": criteria,
    ...extra,
  });
  return {
    1: { fields: { "System.WorkItemType": "Epic", "System.Title": "Verkoopdata", "System.State": "Active" }, relations: [down(10)] },
    10: {
      fields: {
        "System.WorkItemType": "Feature",
        "System.Title": "Klantorders dagelijks in het rapportageplatform",
        "System.State": "Active",
        "System.Description": "<p>De afdeling Verkoop wil elke ochtend de orders van gisteren in de rapportagelaag zien, met een controle op afgekeurde regels.</p>",
        "Microsoft.VSTS.Common.AcceptanceCriteria":
          o.featureCriteria === false
            ? ""
            : "<ul><li>Elke orderregel staat uiterlijk 07:00 in de rapportagelaag.</li><li>Afgekeurde regels komen met een reden in een quarantainetabel.</li><li>Elke nieuwe tabel heeft dbt-tests (unique, not_null) en een Robot-integratietest.</li></ul>",
      },
      relations: [up(1), down(11), down(12), down(13), down(14), down(15)],
    },
    11: {
      fields: story("Orders inlezen uit de bronlevering", "Closed", "<p>Als analist wil ik de dagelijkse orderlevering ingelezen hebben, zodat de orders in de landingszone staan.</p>", "<ul><li>De job leest elke dag het orderbestand in.</li><li>Een leeg bestand geeft een waarschuwing, geen fout.</li></ul>"),
      relations: [up(10), prLink("r-ingest", 21), branchLink("r-ingest", "feature/11-orders-inlezen")],
    },
    12: {
      fields: story("Orders modelleren in dbt (staging en mart)", "Closed", "<p>Als analist wil ik de orders als feitentabel, zodat ik omzet per dag kan rapporteren.</p>", "<ul><li>fct_orders heeft één rij per orderregel.</li><li>De dbt-tests unique en not_null slagen.</li></ul>"),
      relations: [up(10), prLink("r-dbt", 22), prLink("r-tests", 23)],
    },
    13: {
      fields: story("Retourorders toevoegen aan de orderstroom", "New", "<p>Als analist wil ik retouren naast de orders zien, zodat de netto-omzet klopt.</p>", "", { "System.Tags": "orders; retouren" }),
      relations: [up(10)],
    },
    14: {
      fields: story("Orderstatus-historie bijhouden", "Active", "<p>Als analist wil ik de statuswijzigingen van een order terugzien.</p>", "<ul><li>fct_orders krijgt de kolom laatste_status.</li></ul>", { "System.AssignedTo": { displayName: "Other Dev" } }),
      relations: [up(10), prLink("r-dbt", 24), branchLink("r-dbt", "feature/14-orderstatus")],
    },
    15: { fields: { "System.WorkItemType": "Task", "System.Title": "Overleg plannen", "System.State": "New" }, relations: [up(10)] },
  } as Record<number, { fields: Record<string, any>; relations: { rel: string; url: string }[] }>;
}

const DESC_21 = `Leest het dagelijkse orderbestand in naar de landingszone.

## Wijzigingen
- nieuwe job \`ingest_orders\`
- lezer met controle op een leeg bestand

## Functionele tests
| Test | Resultaat |
|---|---|
| Job ingest_orders gedraaid op DEV met het bestand van gisteren | 1.240 regels geladen |
| Leeg bestand aangeboden | waarschuwing in het log, job groen |
`;
const DESC_22 = `## Samenvatting
Staging- en martmodel voor orders: \`stg_orders\` en \`fct_orders\`.

## Hoe getest
- dbt build --select stg_orders+ op DEV: 2 modellen, 6 tests geslaagd
- Aantal rijen fct_orders gelijk aan de landingszone (1.240)
`;
const DESC_23 = `## Samenvatting
Robot-integratietest voor de orderstroom van bestand tot fct_orders.

## Tests
- Robot-suite orders_flow gedraaid door pipeline robot-integration op DEV: 3 van 3 geslaagd
`;

export const PRS: Record<number, { repo: string; title: string; description: string; status: string; source: string; target: string; isDraft?: boolean; files: string[]; threads?: unknown[] }> = {
  21: { repo: "ingest-jobs", title: "Orders inlezen uit de bronlevering", description: DESC_21, status: "completed", source: "feature/11-orders-inlezen", target: "main", files: ["jobs/orders/ingest_orders.yml", "src/ingest/orders_reader.py", "tests/ingest/test_orders_reader.py"] },
  22: { repo: "dwh-dbt", title: "Orders: staging en fct_orders", description: DESC_22, status: "completed", source: "feature/12-orders-dbt", target: "main", files: ["models/staging/orders/stg_orders.sql", "models/staging/orders/_orders.yml", "models/marts/sales/fct_orders.sql", "models/marts/sales/_sales.yml"] },
  23: { repo: "platform-tests", title: "Robot-test orderstroom", description: DESC_23, status: "completed", source: "feature/12-orders-robot", target: "main", files: ["robot/orders/orders_flow.robot", "robot/resources/orders_keywords.resource"] },
  24: {
    repo: "dwh-dbt",
    title: "Orderstatus-historie in fct_orders",
    description: "## Samenvatting\nVoegt laatste_status toe aan fct_orders.\n",
    status: "active",
    source: "feature/14-orderstatus",
    target: "main",
    files: ["models/marts/sales/fct_orders.sql", "models/staging/orders/stg_order_status.sql"],
    threads: [
      { status: "active", threadContext: { filePath: "/models/marts/sales/fct_orders.sql" }, comments: [{ content: "De join op order_id verdubbelt regels bij twee statussen per dag.", commentType: "text" }] },
      { status: "closed", comments: [{ content: "Opgelost.", commentType: "text" }] },
      { status: "active", comments: [{ content: "Policy status changed", commentType: "system" }] },
    ],
  },
  25: { repo: "platform-tests", title: "Testdata retouren voorbereiden #13", description: "Voorbereiding.", status: "abandoned", source: "spike/retouren", target: "main", files: ["robot/testdata/retouren.csv"] },
};

export function featureRoutes(o: { featureCriteria?: boolean; wikiDown?: boolean } = {}): Route[] {
  const items = featureItems(o);
  const repoOf = (name: string) => REPOS.find((r) => r.name === name)!;
  const pr = (id: number) => {
    const p = PRS[id];
    return { pullRequestId: id, title: p.title, description: p.description, status: p.status, isDraft: !!p.isDraft, sourceRefName: `refs/heads/${p.source}`, targetRefName: `refs/heads/${p.target}`, repository: { id: repoOf(p.repo).id, name: p.repo, project: { name: "test-project" } } };
  };
  return [
    { match: /\/_apis\/connectionData/, respond: () => ({ body: { authenticatedUser: { id: "me-id", providerDisplayName: "Test User" } } }) },
    { match: /ferron-test\/_apis\/wit\/workitems\/(\d+)\?/, respond: (c) => (items[Number(/workitems\/(\d+)\?/.exec(c.url)![1])] ? { body: { fields: { "System.TeamProject": "test-project" } } } : { status: 404, body: { message: "not found" } }) },
    {
      match: /test-project\/_apis\/wit\/workitems\/(\d+)\?/,
      respond: (c) => {
        const id = Number(/workitems\/(\d+)\?/.exec(c.url)![1]);
        return items[id] ? { body: { id, ...items[id] } } : { status: 404, body: { message: "not found" } };
      },
    },
    {
      match: /test-project\/_apis\/wit\/workitems\?ids=/,
      respond: (c) => ({ body: { value: decodeURIComponent(/ids=([^&]+)/.exec(c.url)![1]).split(",").map(Number).filter((id) => items[id]).map((id) => ({ id, ...items[id] })) } }),
    },
    {
      match: /\/_apis\/wit\/workitemtypes\/[^/]+\/states/,
      respond: () => ({ body: { value: [{ name: "New", category: "Proposed" }, { name: "Active", category: "InProgress" }, { name: "Closed", category: "Completed" }] } }),
    },
    { match: /ferron-test\/_apis\/git\/repositories\?/, respond: () => ({ body: { value: REPOS.map((r) => ({ ...r, project: { name: "test-project" } })) } }) },
    { match: /\/_apis\/git\/pullrequests\?/, respond: () => ({ body: { value: Object.keys(PRS).map((id) => ({ ...pr(Number(id)), description: PRS[Number(id)].description.slice(0, 400) })) } }) },
    { match: /\/_apis\/git\/pullrequests\/(\d+)\?/, respond: (c) => ({ body: pr(Number(/pullrequests\/(\d+)\?/.exec(c.url)![1])) }) },
    { match: /pullrequests\/\d+\/iterations\?/, respond: () => ({ body: { value: [{ id: 1 }, { id: 2 }] } }) },
    { match: /pullrequests\/(\d+)\/iterations\/2\/changes/, respond: (c) => ({ body: { changeEntries: PRS[Number(/pullrequests\/(\d+)\//.exec(c.url)![1])].files.map((f) => ({ item: { path: `/${f}` } })) } }) },
    { match: /pullrequests\/(\d+)\/threads/, respond: (c) => ({ body: { value: PRS[Number(/pullrequests\/(\d+)\//.exec(c.url)![1])].threads ?? [] } }) },
    {
      method: "POST",
      match: /almsearch\.dev\.azure\.com\/ferron-test\/_apis\/search\/wikisearchresults/,
      respond: () =>
        o.wikiDown
          ? { status: 404, body: { message: "The extension search is not installed" } }
          : { body: { count: 1, results: [{ fileName: "Orderstroom.md", path: "/Data/Orderstroom.md", project: { name: "test-project" }, wiki: { id: "w1", name: "test-project.wiki" }, hits: [{ fieldReferenceName: "content", highlights: ["De <highlighthit>orders</highlighthit> gaan van landingszone naar fct_orders."] }] }] } },
    },
    {
      match: /\/_apis\/build\/definitions/,
      respond: () => ({
        body: {
          value: [
            { id: 1, name: "ingest-jobs-ci", path: "\\", repository: { name: "ingest-jobs" }, process: { type: 2, yamlFilename: "pipelines/ci.yml" } },
            { id: 2, name: "dwh-dbt-ci", path: "\\", repository: { name: "dwh-dbt" }, process: { type: 2, yamlFilename: "pipelines/ci.yml" } },
            { id: 3, name: "robot-integration", path: "\\", repository: { name: "platform-tests" }, process: { type: 2, yamlFilename: "pipelines/robot.yml" } },
          ],
        },
      }),
    },
  ];
}

export function featureWorld(o: { featureCriteria?: boolean; wikiDown?: boolean } = {}) {
  const f = fakeFetch(featureRoutes(o));
  const t = ctxFor(tmp("aihub-rctx-"), f.fn);
  t.ctx.env.AIHUB_ADO_ORG = "ferron-test";
  let now = NOW;
  t.ctx.now = () => now;
  saveSettings(t.ctx.env, "ferron-test", { project: "test-project", team: "Team A" });
  return { ...t, calls: f.calls, later: (ms: number) => (now += ms) };
}
