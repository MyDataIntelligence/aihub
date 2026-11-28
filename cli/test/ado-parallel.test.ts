import { afterEach, describe, expect, it } from "vitest";
import { AdoClient, parseRemote } from "../src/lib/ado.js";
import { limiter, pool } from "../src/lib/pool.js";

const remote = parseRemote("https://dev.azure.com/ferron-test/test-project/_git/test-project");
const realSleep = AdoClient.sleep;
afterEach(() => {
  AdoClient.sleep = realSleep;
});

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

describe("Azure DevOps reads side by side", () => {
  it("a throttled request waits as Retry-After says and is tried again", async () => {
    const waits: number[] = [];
    AdoClient.sleep = async (ms) => void waits.push(ms);
    let n = 0;
    const c = new AdoClient(remote, async () => "Basic x", (async () => (++n < 3 ? json({ message: "slow down" }, 429, { "retry-after": "2" }) : json({ ok: 1 }))) as typeof fetch);
    expect(await c.get("wit/workitems/1")).toEqual({ ok: 1 });
    expect(n).toBe(3);
    expect(waits).toEqual([2000, 2000]);
  });

  it("without Retry-After it backs off 1, 2, 4 s and then reports the 429", async () => {
    const waits: number[] = [];
    AdoClient.sleep = async (ms) => void waits.push(ms);
    const c = new AdoClient(remote, async () => "Basic x", (async () => json({ message: "slow down" }, 429)) as typeof fetch);
    await expect(c.get("wit/workitems/1")).rejects.toThrow(/429/);
    expect(waits).toEqual([1000, 2000, 4000]);
  });

  it("a 503 on a write is not sent twice", async () => {
    AdoClient.sleep = async () => undefined;
    let n = 0;
    const c = new AdoClient(remote, async () => "Basic x", (async () => (n++, json({}, 503))) as typeof fetch);
    await expect(c.post("wit/wiql", { query: "x" })).rejects.toThrow(/503/);
    expect(n).toBe(1);
  });

  it("a limited client has at most n requests in flight, shared by the clients made from it", async () => {
    let inFlight = 0;
    let most = 0;
    const fetchFn = (async () => {
      most = Math.max(most, ++inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return json({ value: [] });
    }) as typeof fetch;
    const c = new AdoClient(remote, async () => "Basic x", fetchFn).limited(4);
    const other = c.forRepo("repo-b");
    await Promise.all([...Array.from({ length: 10 }, () => c.get("x")), ...Array.from({ length: 10 }, () => other.get("y"))]);
    expect(most).toBe(4);
  });

  it("pool keeps the order of the items; limiter runs the waiting calls in order", async () => {
    expect(await pool([30, 1, 20, 2], 4, async (ms) => (await new Promise((r) => setTimeout(r, ms)), ms))).toEqual([30, 1, 20, 2]);
    const run = limiter(1);
    const order: number[] = [];
    await Promise.all([1, 2, 3].map((i) => run(async () => void order.push(i))));
    expect(order).toEqual([1, 2, 3]);
  });
});

describe("the ceiling of reads side by side", () => {
  it("is 15 by default; AIHUB_PARALLEL sets it from 1 to 50", async () => {
    const { parallelOf } = await import("../src/lib/pool.js");
    expect([parallelOf(undefined), parallelOf("8"), parallelOf("0"), parallelOf("x"), parallelOf("99")]).toEqual([15, 8, 15, 15, 50]);
  });
});
