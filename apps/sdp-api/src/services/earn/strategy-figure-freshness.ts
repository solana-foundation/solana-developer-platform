import { EARN_PROVIDER_CLIENTS } from "@sdp/earn";
import { supportsLiveMetrics } from "@sdp/earn/capabilities";
import { isClusterFundableInEnvironment } from "@sdp/earn/support";
import type { SdpEnvironment } from "@sdp/types/api-keys";
import type { EarnStrategyFigureStatus } from "@sdp/types/earn";
import { assertNever } from "@sdp/types/payments";
import { parseStoredTimestamp } from "@sdp/types/timestamps";
import type { SolanaCluster } from "@sdp/types/well-known-tokens";

/**
 * How old a strategy's stored figures may be before mainnet deposit admission
 * stops trusting its TVL (`metrics_observed_at`, the start of the provider read
 * that produced them).
 *
 * A row the metrics refresh covers is rewritten every five minutes, so fifteen
 * minutes is three missed passes. Any other row is rewritten only by the hourly
 * catalogue sync, whose window can drift to a little over an hour, so two hours
 * is one missed pass with room to spare. Past either bound the source has
 * stopped answering, and admission refuses (`stale_tvl`) rather than keep
 * admitting on the last figure it saw.
 */
export const EARN_LIVE_METRICS_MAX_AGE_MS = 15 * 60_000;
export const EARN_CATALOGUE_FIGURES_MAX_AGE_MS = 2 * 60 * 60_000;

/**
 * The providers whose figures the metrics refresh rewrites. The refresh only
 * updates rows on the environment's own cluster: a sandbox environment's
 * mirrored mainnet rows are rewritten by the hourly catalogue sync alone.
 */
export const EARN_LIVE_METRICS_PROVIDERS: readonly string[] = Object.values(EARN_PROVIDER_CLIENTS)
  .filter((client) => supportsLiveMetrics(client))
  .map((client) => client.provider);

/** Whether the metrics refresh rewrites this row's figures every five minutes. */
export function isCoveredByMetricsRefresh(
  provider: string,
  hostCluster: SolanaCluster,
  environment: SdpEnvironment
): boolean {
  return (
    EARN_LIVE_METRICS_PROVIDERS.includes(provider) &&
    isClusterFundableInEnvironment(hostCluster, environment)
  );
}

/**
 * Whether a row's stored figures can be admitted on: `observed`, and recent
 * enough. A row `awaiting_metrics`, or a missing or unreadable stamp, is never
 * fresh.
 */
export function areEarnFiguresFresh(
  row: {
    provider: string;
    host_cluster: SolanaCluster;
    environment: SdpEnvironment;
    metrics_observed_at: string | null;
    figures_status: EarnStrategyFigureStatus;
  },
  nowMs: number
): boolean {
  switch (row.figures_status) {
    case "awaiting_metrics":
      return false;
    case "observed":
      break;
    default:
      return assertNever(row.figures_status);
  }
  if (row.metrics_observed_at === null) return false;
  const observedMs = parseStoredTimestamp(row.metrics_observed_at);
  if (!Number.isFinite(observedMs)) return false;
  const maxAgeMs = isCoveredByMetricsRefresh(row.provider, row.host_cluster, row.environment)
    ? EARN_LIVE_METRICS_MAX_AGE_MS
    : EARN_CATALOGUE_FIGURES_MAX_AGE_MS;
  return nowMs - observedMs <= maxAgeMs;
}

/**
 * The same bounds as SQL cutoffs, for the discovery listing filter, so a page
 * lists exactly the rows `areEarnFiguresFresh` admits at `nowMs`.
 */
export interface EarnFigureFreshnessCutoffs {
  liveMetricsProviders: readonly string[];
  liveMetricsObservedAfter: string;
  catalogueObservedAfter: string;
}

export function earnFigureFreshnessCutoffs(nowMs: number): EarnFigureFreshnessCutoffs {
  return {
    liveMetricsProviders: EARN_LIVE_METRICS_PROVIDERS,
    liveMetricsObservedAfter: new Date(nowMs - EARN_LIVE_METRICS_MAX_AGE_MS).toISOString(),
    catalogueObservedAfter: new Date(nowMs - EARN_CATALOGUE_FIGURES_MAX_AGE_MS).toISOString(),
  };
}
