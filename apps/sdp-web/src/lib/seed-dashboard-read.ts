import { type Arguments, unstable_serialize } from "swr";

/** A read the server started for the page it is rendering, under the key the browser reads. */
export type DashboardReadSeed = readonly [serializedKey: string, read: Promise<unknown>];

/**
 * Pairs a server read with its key. Pass the promise unawaited: it streams to the browser, and
 * the component reading the key suspends until it lands. The read must resolve to exactly what
 * the browser's fetcher for the key resolves to.
 */
export function seedDashboardRead<Data>(key: Arguments, read: Promise<Data>): DashboardReadSeed {
  return [unstable_serialize(key), read];
}
