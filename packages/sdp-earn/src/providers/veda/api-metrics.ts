import { decimalStringFromNumber } from "@sdp/payments/decimal";
import { z } from "zod";
import { providerUnavailable } from "#/errors";
import { providerFetch } from "#/fetch";

/**
 * Veda's partner API: the vault TVL and APY Veda publishes for SDP's mainnet
 * vaults. Optional. Without `VEDA_API_KEY` the catalogue still lists the
 * vaults from chain state, with no rate and no TVL.
 *
 * Veda computes both once a day, after its share-price run. The catalogue
 * reads them on every hourly pass, so a new day's figures land within an hour
 * of publication: 2 requests per vault per pass, against a 10,000-a-day limit.
 */
const API_BASE_URL = "https://api.veda.tech/v1/vaults/solana";
const REQUEST_TIMEOUT_MS = 10_000;
const DAY_MS = 86_400_000;
// Figures are dated 00:00 UTC on the day they cover. Two days tolerates one
// late or missed daily run; anything older is not a current vault size.
const MAX_FIGURE_AGE_MS = 2 * DAY_MS;
const APY_DECIMAL_PLACES = 6;
const LOOKBACK_DAYS = 3;

const usdAmount = z
  .string()
  .regex(/^\d+(\.\d+)?$/)
  .transform(Number)
  .pipe(z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER));

const dailyDataSchema = z.object({
  data: z.array(
    z.object({
      vault_address: z.string(),
      as_of: z.iso.datetime({ offset: true }),
      tvl_usd: usdAmount,
    })
  ),
});

const performanceSchema = z.object({
  data: z.object({
    vault_address: z.string(),
    as_of: z.iso.datetime({ offset: true }),
    // Absent until the vault has a full seven-day window. A decimal fraction:
    // 0.0155 is 1.55%.
    apy: z.number().finite().min(0).max(100).nullish(),
  }),
});

export interface VedaVaultApiMetrics {
  /** Trailing seven-day APY net of fees, as a decimal string. */
  currentApy?: string;
  /** Latest daily USD TVL. */
  tvlUsd?: number;
}

/** Truncates, never rounds up, to the six places SDP keeps for a rate. */
export function vedaApyToDecimalString(apy: number): string {
  const [whole = "0", fraction = ""] = decimalStringFromNumber(apy).split(".");
  const kept = fraction.slice(0, APY_DECIMAL_PLACES).replace(/0+$/, "");
  return kept ? `${whole}.${kept}` : whole;
}

/** One authenticated GET, parsed with `schema` at the boundary. */
async function readVedaApi<T>(apiKey: string, path: string, schema: z.ZodType<T>): Promise<T> {
  const { response, parsed } = await providerFetch("veda", `${API_BASE_URL}/${path}`, {
    method: "GET",
    headers: { authorization: `Bearer ${apiKey}` },
    redirect: "error",
    timeoutMs: REQUEST_TIMEOUT_MS,
  });
  if (!response.ok) {
    throw providerUnavailable("Veda API request failed", {
      provider: "veda",
      providerStatus: response.status,
    });
  }
  const result = schema.safeParse(parsed);
  if (!result.success) {
    throw providerUnavailable("Veda API returned an unexpected vault metrics shape");
  }
  return result.data;
}

function isCurrent(asOf: string, nowMs: number): boolean {
  const asOfMs = Date.parse(asOf);
  return asOfMs <= nowMs && nowMs - asOfMs <= MAX_FIGURE_AGE_MS;
}

/**
 * Veda's latest figures for one mainnet vault, by its vault-state address.
 *
 * A request that fails or answers in an unexpected shape throws, so the sync
 * keeps the last good catalogue instead of erasing its figures. A figure Veda
 * has not published yet, or one older than two days, is simply absent.
 */
export async function readVedaVaultApiMetrics(
  apiKey: string,
  vaultStateAddress: string,
  nowMs = Date.now()
): Promise<VedaVaultApiMetrics> {
  const vault = encodeURIComponent(vaultStateAddress);
  const from = new Date(nowMs - LOOKBACK_DAYS * DAY_MS).toISOString();
  const [daily, performance] = await Promise.all([
    readVedaApi(apiKey, `${vault}/dailyData?from=${encodeURIComponent(from)}`, dailyDataSchema),
    readVedaApi(apiKey, `${vault}/performance`, performanceSchema),
  ]);

  // Base58 is case-sensitive: refuse figures for anything but the vault asked for.
  const entries = daily.data;
  if (
    entries.some((entry) => entry.vault_address !== vaultStateAddress) ||
    performance.data.vault_address !== vaultStateAddress
  ) {
    throw providerUnavailable("Veda API returned figures for a different vault");
  }

  const metrics: VedaVaultApiMetrics = {};
  let latest: (typeof entries)[number] | undefined;
  for (const entry of entries) {
    if (!latest || Date.parse(entry.as_of) > Date.parse(latest.as_of)) latest = entry;
  }
  if (latest && isCurrent(latest.as_of, nowMs)) metrics.tvlUsd = latest.tvl_usd;

  const { apy, as_of } = performance.data;
  if (apy != null && isCurrent(as_of, nowMs)) metrics.currentApy = vedaApyToDecimalString(apy);
  return metrics;
}
