import { z } from "zod";
import { providerUnavailable } from "#/errors";
import { providerFetch } from "#/fetch";

/**
 * Veda's partner API: the daily vault TVL Veda publishes for SDP's mainnet
 * vaults. Optional. Without `VEDA_API_KEY` the catalogue still lists the
 * vaults from chain state, with no TVL.
 *
 * Veda computes it once a day, after its share-price run. The catalogue reads
 * it on every hourly pass, so a new day's figure lands within an hour of
 * publication: 1 request per vault per pass, against a 10,000-a-day limit.
 *
 * No APY yet: Veda's `/performance` response for Solana vaults carries
 * allocations only, with no `apy`. Read it once Veda publishes one.
 */
const API_BASE_URL = "https://api.veda.tech/v1/vaults/solana";
const REQUEST_TIMEOUT_MS = 10_000;
const DAY_MS = 86_400_000;
// Figures are dated 00:00 UTC on the day they cover. Three days keeps the last
// figure current through one missed daily run until the next run lands.
const MAX_FIGURE_AGE_MS = 3 * DAY_MS;
const LOOKBACK_DAYS = 4;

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

export interface VedaVaultApiMetrics {
  /** Latest daily USD TVL. */
  tvlUsd?: number;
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

/**
 * Veda's latest TVL for one mainnet vault, by its vault-state address.
 *
 * A request that fails or answers in an unexpected shape throws, so the sync
 * keeps the last good catalogue instead of erasing its figures. A figure Veda
 * has not published yet, or one older than three days, is simply absent.
 */
export async function readVedaVaultApiMetrics(
  apiKey: string,
  vaultStateAddress: string,
  nowMs = Date.now()
): Promise<VedaVaultApiMetrics> {
  const vault = encodeURIComponent(vaultStateAddress);
  const from = new Date(nowMs - LOOKBACK_DAYS * DAY_MS).toISOString();
  const daily = await readVedaApi(
    apiKey,
    `${vault}/dailyData?from=${encodeURIComponent(from)}`,
    dailyDataSchema
  );

  // Base58 is case-sensitive: refuse figures for anything but the vault asked for.
  const entries = daily.data;
  if (entries.some((entry) => entry.vault_address !== vaultStateAddress)) {
    throw providerUnavailable("Veda API returned figures for a different vault");
  }

  const metrics: VedaVaultApiMetrics = {};
  let latest: (typeof entries)[number] | undefined;
  for (const entry of entries) {
    if (!latest || Date.parse(entry.as_of) > Date.parse(latest.as_of)) latest = entry;
  }
  if (latest) {
    const asOfMs = Date.parse(latest.as_of);
    if (asOfMs <= nowMs && nowMs - asOfMs <= MAX_FIGURE_AGE_MS) metrics.tvlUsd = latest.tvl_usd;
  }
  return metrics;
}
