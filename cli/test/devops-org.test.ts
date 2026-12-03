import { describe, expect, it } from "vitest";
import { main } from "../src/router.js";
import { ctxFor, fakeFetch, makeRepo, type Call } from "./helpers.js";

const NL = String.fromCharCode(10);

/** $top/$skip paging as the teams API does it: no continuation token, a short page is the last one. */
const paged = (n: number, make: (i: number) => object) => (c: Call) => {
  const q = new URL(c.url).searchParams;
  const skip = Number(q.get("$skip") ?? 0);
  const size = Number(q.get("$top") ?? 100);
  const value = Array.from({ length: Math.max(0, Math.min(size, n - skip)) }, (_, i) => make(skip + i));
  return { body: { value, count: value.length } };
};

describe("aihub devops (organisation reads)", () => {
  it("finds a team past the first 100 and lists all of its members", async () => {
    const { dir } = makeRepo();
    const f = fakeFetch([
      { match: /projects\/test-project\/teams\?/, respond: paged(130, (i) => ({ id: `t${i}`, name: `team ${i}` })) },
      { match: /teams\/t120\/members\?/, respond: paged(150, (i) => ({ identity: { displayName: `Person ${i}`, uniqueName: `p${i}@example.com` } })) },
    ]);
    const r = ctxFor(dir, f.fn);
    expect(await main(["devops", "teams", "--members", "team 120"], r.ctx)).toBe(0);
    const out = r.lines.join(NL);
    expect(out).toContain("Person 0 <p0@example.com>");
    expect(out).toContain("Person 149 <p149@example.com>");
  });

  it("checks several permission bits and keeps their order", async () => {
    const { dir } = makeRepo();
    const f = fakeFetch([
      { match: /_apis\/securitynamespaces\?/, respond: () => ({ body: { value: [{ namespaceId: "ns-git", name: "Git Repositories", actions: [{ name: "Read", bit: 2 }, { name: "GenericContribute", bit: 4 }, { name: "ForcePush", bit: 8 }] }] } }) },
      { match: /_apis\/permissions\/ns-git\/(\d+)\?/, respond: (c) => ({ body: { value: [/ns-git\/8\?/.test(c.url) ? false : true] } }) },
    ]);
    const r = ctxFor(dir, f.fn);
    expect(await main(["devops", "permissions", "check", "--namespace", "Git Repositories", "--token", "repoV2/p/r", "--actions", "Read,ForcePush,GenericContribute"], r.ctx)).toBe(0);
    expect(r.lines.join(NL)).toBe(["allowed Read", "DENIED  ForcePush", "allowed GenericContribute"].join(NL));
  });
});
