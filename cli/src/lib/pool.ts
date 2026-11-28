/** Runs `fn` over `items` with at most `n` at the same time; the results keep the order of `items`. */
export async function pool<T, R>(items: T[], n: number, fn: (x: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    }),
  );
  return out;
}

/** Azure DevOps reads at the same time: enough to hide the latency, few enough not to be throttled. */
export const ADO_PARALLEL = 4;
