"use client";

import { type Middleware, type SWRConfiguration, unstable_serialize, useSWRConfig } from "swr";
import { useFailedReadRetry } from "./use-failed-read-retry";

/**
 * Keeps a polled read going through an outage. SWR skips a poll while its key holds an error, so
 * once `errorRetryCount` ran out only a focus read brought the poll back. A read that polls takes
 * `useFailedReadRetry`'s retries instead, which run until it answers.
 *
 * It follows the error the key holds rather than SWR's `onErrorRetry`, which misses a failure that
 * lands in a hidden tab and one whose request came from another hook on the key.
 */
const retryPolledReads: Middleware = (useSWRNext) => (key, fetcher, config) => {
  const { cache } = useSWRConfig();
  const cached = () => cache.get(unstable_serialize(key));
  const { refreshInterval } = config;
  const polled =
    typeof refreshInterval === "function"
      ? refreshInterval(cached()?.data) > 0
      : Boolean(refreshInterval);
  const read = useSWRNext(key, fetcher, polled ? { ...config, shouldRetryOnError: false } : config);
  useFailedReadRetry(polled ? read.error : undefined, async () => {
    // Hooks that share the key fall due together: the first one's read answers them all.
    if (!cached()?.isValidating) await read.mutate();
  });
  return read;
};

export const DASHBOARD_SWR_CONFIG: SWRConfiguration = {
  dedupingInterval: 10_000,
  /** For a read that doesn't poll: focus or the page's own Retry is its way back. */
  errorRetryCount: 2,
  focusThrottleInterval: 15_000,
  keepPreviousData: true,
  revalidateIfStale: true,
  revalidateOnFocus: true,
  use: [retryPolledReads],
};
