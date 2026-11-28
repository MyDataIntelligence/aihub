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

/**
 * Azure DevOps and Fabric reads at the same time (default 15, AIHUB_PARALLEL sets it, 1 to 50): enough to hide the latency;
 * a throttled request waits and is tried again (Retry-After), so a burst never fails on its own.
 */
export const ADO_PARALLEL = parallelOf(process.env.AIHUB_PARALLEL);

export function parallelOf(v: string | undefined): number {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n >= 1 ? Math.min(50, n) : 15;
}

export type Limiter = <T>(fn: () => Promise<T>) => Promise<T>;

/** At most `n` of the calls passed to the returned function run at the same time, the rest wait in order. */
export function limiter(n: number): Limiter {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= n) await new Promise<void>((r) => waiting.push(r));
    active++;
    try {
      return await fn();
    } finally {
      active--;
      waiting.shift()?.();
    }
  };
}
