import { describe, expect, it } from "vitest";
import { addTestRow, NEEDS_FACTS, prTestsAdd } from "../src/lib/prGold.js";
import { factsLine } from "../src/commands/fabric-deep.js";
import { markLast, parseSections } from "../src/lib/templates.js";

const BLOCK = "Release metadata";
const PR = markLast("## Samenvatting\nEen bestand per dag.\n\n## Testen\nNog niet uitgevoerd.\n\n## Release metadata\n-\n", [BLOCK]);
const ev = {
  name: "Fabric Notebook nb_orders",
  result: "pass" as const,
  link: "https://example.invalid/job/1",
  durationMs: 43_000,
  checked: "rijen in gold.orders voor 27-11, kolom customer_id gevuld",
  expected: "12 rijen, 0 lege customer_id",
  actual: "12 rijen, 0 lege customer_id",
  criterion: "2",
  details: "https://example.invalid/pr/1?_a=overview&discussionId=7",
};

describe("a test result says what was checked and what really came out (PR gold standard)", () => {
  it("writes the gold columns: test, what was checked, expected, actual, evidence with the linked details", () => {
    const d = addTestRow(PR, ev, "nl").description;
    const tests = parseSections(d).sections.find((s) => s.heading === "Testen")!.body;
    expect(tests).toContain("| Test | Wat gecontroleerd | Verwacht | Werkelijk | Bewijs |");
    expect(tests).toContain("| Fabric Notebook nb_orders | rijen in gold.orders voor 27-11, kolom customer_id gevuld (criterium 2) | 12 rijen, 0 lege customer_id | 12 rijen, 0 lege customer_id | [run](https://example.invalid/job/1) · [details](https://example.invalid/pr/1?_a=overview&discussionId=7) · 43s |");
    expect(tests).not.toMatch(/Nog niet uitgevoerd/);
    expect(parseSections(d).sections.at(-1)!.heading).toBe(BLOCK);
  });

  it("a failed test says so after the real outcome; a second run of the same link refreshes its row", () => {
    let d = addTestRow(PR, ev, "nl").description;
    d = addTestRow(d, { ...ev, result: "fail", actual: "11 rijen, 1 lege customer_id" }, "nl").description;
    const tests = parseSections(d).sections.find((s) => s.heading === "Testen")!.body;
    expect(tests.match(/nb_orders/g)).toHaveLength(1);
    expect(tests).toContain("| 11 rijen, 1 lege customer_id (mislukt) |");
  });

  it("an older status-only table gets the gold columns; its rows keep their result and link", () => {
    const old = "## Testen\n| Test | Resultaat | Duur |\n|---|---|---|\n| [Pipeline ci #1](https://example.invalid/b/1) | geslaagd | 1m 2s |\n";
    const d = addTestRow(old, ev, "nl").description;
    expect(d).toContain("| Test | Wat gecontroleerd | Verwacht | Werkelijk | Bewijs |");
    expect(d).toContain("| [Pipeline ci #1](https://example.invalid/b/1) | - | - | geslaagd | - |");
  });

  it("pr tests add refuses a status and a link alone (before any call), unless --as-is", async () => {
    const ctx = { cwd: process.cwd(), env: {}, fetch: async () => { throw new Error("no call expected"); }, out: () => {}, err: () => {} } as never;
    await expect(prTestsAdd(ctx, { fromRun: "379" })).rejects.toThrow(NEEDS_FACTS);
    await expect(prTestsAdd(ctx, { fromRun: "379", checked: "x" })).rejects.toThrow(/--actual/);
    await expect(prTestsAdd(ctx, { link: "https://example.invalid", checked: "x", actual: "y" })).rejects.toThrow(/--name/);
  });

  it("fabric run --wait prints the facts a result can quote", () => {
    expect(factsLine({ durationMs: 43_200, copies: [{ activity: "Copy orders", rowsRead: 12, rowsCopied: 12, status: "Succeeded" }] })).toBe("duration 43s; Copy orders: 12 rows read, 12 copied");
    expect(factsLine({ copies: [{ activity: "Copy x", status: "Failed" }] })).toBe("Copy x: ? rows read, ? copied (Failed)");
  });
});
