import type { ReactNode } from "react";
import { type Arguments, SWRConfig, unstable_serialize } from "swr";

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

/**
 * Gives the reads under it their first value from the server. A seed is used only while the
 * browser's cache has nothing for the key; from then on the browser owns the data.
 */
export function DashboardReadSeeds({
  seeds,
  children,
}: {
  seeds: readonly DashboardReadSeed[];
  children: ReactNode;
}) {
  return <SWRConfig value={{ fallback: Object.fromEntries(seeds) }}>{children}</SWRConfig>;
}
