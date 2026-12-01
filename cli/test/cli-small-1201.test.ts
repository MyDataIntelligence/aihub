import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/router.js";
import { ctxFor, fakeFetch, makeRepo, type Route } from "./helpers.js";

const defs = (list: { id: number; name: string; yaml?: string }[]): Route[] => [
  ...list.map((d): Route => ({ match: new RegExp(`build/definitions/${d.id}\\?`), respond: () => ({ body: { id: d.id, name: d.name, process: { yamlFilename: d.yaml } } }) })),
  {
    match: /build\/definitions\?/,
    respond: (c) => {
      const q = new URL(c.url).searchParams;
      const yaml = q.get("yamlFilename");
      const name = q.get("name");
      return { body: { value: list.filter((d) => (yaml ? d.yaml === yaml : !name || d.name.toLowerCase() === name.toLowerCase())) } };
    },
  },
];

describe("small CLI answers that were wrong", () => {
  it("aihub status outside a repository: a plain fact, exit 0", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aihub-norepo-"));
    const { ctx, lines, errs } = ctxFor(dir, fakeFetch([]).fn);
    expect(await main(["status"], ctx)).toBe(0);
    expect(errs).toEqual([]);
    expect(lines.join("\n")).toMatch(/^no repository here .*aihub repos local/);
  });

  it("aihub guidelines show --paths . says what to pass instead of 'not inside the repository'", async () => {
    const { dir } = makeRepo();
    const { ctx, errs } = ctxFor(dir, fakeFetch([]).fn);
    expect(await main(["guidelines", "show", "--paths", "."], ctx)).not.toBe(0);
    expect(errs.join("\n")).toMatch(/is the whole repository: name the files you change/);
  });

  it("a pipeline by id or by YAML path; a name used twice is never picked silently", async () => {
    const { dir } = makeRepo();
    const world = defs([
      { id: 11, name: "orders-ci", yaml: "pipelines/ci.yml" },
      { id: 12, name: "orders-ci", yaml: "pipelines/ci-2.yml" },
    ]);
    const show = async (ref: string) => {
      const h = ctxFor(dir, fakeFetch(world).fn);
      const code = await main(["pipeline", "def", "show", "--pipeline", ref], h.ctx);
      return { code, out: h.lines.join("\n"), err: h.errs.join("\n") };
    };
    expect((await show("12")).out).toContain("12");
    expect((await show("pipelines/ci-2.yml")).out).toContain("12");
    const twice = await show("orders-ci");
    expect(twice.code).not.toBe(0);
    expect(twice.err).toMatch(/not unique.*11.*12.*pass the id/);
  });
});
