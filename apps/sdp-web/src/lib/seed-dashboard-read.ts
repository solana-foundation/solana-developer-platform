import { type Arguments, unstable_serialize } from "swr";

/** A read the server started for the page it is rendering, under the key the browser reads. */
export type DashboardReadSeed = readonly [serializedKey: string, read: Promise<unknown>];

/**
 * Pairs a server read with its key, as the key's first read. Call it where the read starts and
 * pass the promise unawaited: it streams to the browser, and the component reading the key
 * suspends until it lands. The read must resolve to exactly what the browser's fetcher for the
 * key resolves to.
 *
 * A seed only makes the first paint faster, so one that fails counts as no seed: the browser's
 * own read of the key then runs, and its failure is the one the page shows, in place. Letting
 * the rejection through would instead replace the whole page with the route's error screen. A
 * failure is handled from the moment the seed is made, so the read may start beside a page's
 * other reads, before anything that can end the render.
 */
export function seedDashboardRead<Data>(key: Arguments, read: Promise<Data>): DashboardReadSeed {
  const serializedKey = unstable_serialize(key);
  // Stamped where the read starts, not where it lands: a slow read that began before a write
  // must not pass for one made after it.
  const startedAt = Date.now();
  const seed = read.then(
    (data) => ({ data, readAt: startedAt }),
    (error) => {
      console.error(
        JSON.stringify({
          event: "sdp_web_seed_read_failed",
          key: serializedKey,
          error: error instanceof Error ? error.message : String(error),
        })
      );
      return undefined;
    }
  );
  return [serializedKey, seed];
}
