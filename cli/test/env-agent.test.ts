import { describe, expect, it } from "vitest";
import { main } from "../src/router.js";
import { ctxFor, fakeFetch, makeRepo, type Route } from "./helpers.js";

// ACC on the user's explicit ask runs for an agent too (--allow-env acc); PRD never for an agent: the developer runs that command
const group = (id: number, name: string) => ({ id, name, type: "Vsts", variables: { URL: { value: "a" } } });

function world(puts: number[]): Route[] {
  const groups = [group(7, "vg-acc"), group(8, "vg-prd")];
  return [
    {
      match: /_apis\/distributedtask\/variablegroups\?/,
      respond: (c) => {
        const q = new URL(c.url).searchParams.get("groupName");
        return { body: { value: q ? groups.filter((g) => g.name.toLowerCase() === q.toLowerCase()) : groups } };
      },
    },
    ...groups.map((g): Route => ({ method: "PUT", match: new RegExp(`variablegroups/${g.id}\\?`), respond: () => (puts.push(g.id), { body: {} }) })),
    ...groups.map((g): Route => ({ match: new RegExp(`_apis/distributedtask/variablegroups/${g.id}\\?`), respond: () => ({ body: g }) })),
    { match: /_apis\/projects\/test-project\?/, respond: () => ({ body: { id: "proj-guid", name: "test-project" } }) },
  ];
}

const set = (g: string, env: string) => ["library", "set", "--group", g, "--name", "URL", "--value", "x", "--allow-env", env];

describe("ACC and PRD under an agent", () => {
  it("an agent changes ACC with --allow-env acc, but never PRD; the developer in a terminal can", async () => {
    const { dir } = makeRepo();
    const puts: number[] = [];
    const agent = ctxFor(dir, fakeFetch(world(puts)).fn);
    agent.ctx.env.OPENCODE = "1";
    expect(await main(set("vg-acc", "acc"), agent.ctx)).toBe(0);
    expect(await main(set("vg-prd", "prd"), agent.ctx)).toBe(1);
    expect(agent.errs.join("\n")).toMatch(/is PRD: an agent \(opencode\) never runs PRD.*their own terminal/);
    expect(puts).toEqual([7]);

    const developer = ctxFor(dir, fakeFetch(world(puts)).fn);
    expect(await main(set("vg-prd", "prd"), developer.ctx)).toBe(0);
    expect(puts).toEqual([7, 8]);
  });
});
