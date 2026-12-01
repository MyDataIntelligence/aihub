import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/router.js";
import { ctxFor, fakeFetch, makeRepo, type Route } from "./helpers.js";

// a project with two wikis: the project wiki and the team's own wiki; the page lives only in the team wiki
const WIKIS = [
  { id: "w1", name: "test-project.wiki", type: "projectWiki" },
  { id: "w2", name: "team.wiki", type: "projectWiki" },
];
const PAGES: Record<string, Record<string, string>> = { w1: { "/Home": "# Home\n" }, w2: { "/Release-Notes/DBT": "# DBT\nold\n" } };

function world(puts: { wiki: string; url: string }[]): Route[] {
  return [
    { match: /_apis\/wiki\/wikis\?/, respond: () => ({ body: { value: WIKIS } }) },
    { match: /_apis\/wiki\/wikis\/team\.wiki\/pages\/17\?/, respond: () => ({ body: { id: 17, path: "/Release-Notes/DBT" } }) },
    { method: "PUT", match: /_apis\/wiki\/wikis\/(w\d)\/pages\?/, respond: (c) => (puts.push({ wiki: /wikis\/(w\d)\//.exec(c.url)![1], url: c.url }), { body: {} }) },
    {
      match: /_apis\/wiki\/wikis\/(w\d)\/pages\?/,
      respond: (c) => {
        const w = /wikis\/(w\d)\//.exec(c.url)![1];
        const path = decodeURIComponent(/[?&]path=([^&]*)/.exec(c.url)![1]);
        const content = PAGES[w][path];
        return content === undefined ? { status: 404, body: { message: "page not found" } } : { body: { content }, headers: { etag: '"v1"' } };
      },
    },
  ];
}

function body(dir: string) {
  const f = join(dir, "page.md");
  writeFileSync(f, "# DBT\nnew\n");
  return f;
}

describe("aihub wiki update finds the right wiki and page", () => {
  it("takes a browser link with a page id: the wiki from the link, the path from the id", async () => {
    const { dir } = makeRepo();
    const puts: { wiki: string; url: string }[] = [];
    const { ctx, lines } = ctxFor(dir, fakeFetch(world(puts)).fn);
    const link = "https://dev.azure.com/ferron-org/test-project/_wiki/wikis/team.wiki/17/DBT";
    expect(await main(["wiki", "update", "--page", link, "--body-file", body(dir), "--publish"], ctx)).toBe(0);
    expect(lines.join("\n")).toContain("team.wiki/Release-Notes/DBT: +1 -1 published");
    expect(puts.map((p) => p.wiki)).toEqual(["w2"]);
  });

  it("without --wiki: the one wiki that has the page, not the first project wiki", async () => {
    const { dir } = makeRepo();
    const puts: { wiki: string; url: string }[] = [];
    const { ctx } = ctxFor(dir, fakeFetch(world(puts)).fn);
    expect(await main(["wiki", "update", "--page", "Release-Notes/DBT", "--body-file", body(dir), "--publish"], ctx)).toBe(0);
    expect(puts.map((p) => p.wiki)).toEqual(["w2"]);
  });

  it("a new page while the project has two wikis: not guessed, the answer names both", async () => {
    const { dir } = makeRepo();
    const puts: { wiki: string; url: string }[] = [];
    const { ctx, errs } = ctxFor(dir, fakeFetch(world(puts)).fn);
    expect(await main(["wiki", "update", "--page", "New/Page", "--body-file", body(dir), "--publish"], ctx)).not.toBe(0);
    expect(errs.join("\n")).toMatch(/test-project\.wiki \(project wiki\), team\.wiki \(project wiki\); pass --wiki/);
    expect(puts).toEqual([]);
  });
});
