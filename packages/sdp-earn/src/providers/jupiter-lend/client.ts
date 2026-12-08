import { JUPITER_LEND_MARKETS, type JupiterLendMarket } from "@sdp/types/jupiter-lend-programs";
import { z } from "zod";
import { providerUnavailable } from "#/errors";
import { providerFetchJson } from "#/fetch";
import { StubEarnClient } from "#/providers/stub";
import type {
  EarnDeclaredStrategySupport,
  EarnLiveMetricsProvider,
  EarnRuntimeContext,
  ProviderStrategyMetrics,
  ProviderStrategySnapshot,
} from "#/types";

export const JUPITER_LEND_API_URL = "https://lite-api.jup.ag/lend/v1";
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * One read of Jupiter Lend's token catalogue: the rows found by asset mint,
 * plus how many rows of the envelope could not be parsed at all. A row is
 * only found here, by its asset mint: `assetAddress` is the one field that
 * can fail the parse, and a row that fails is counted, never raised, so a
 * malformed row anywhere cannot block a market a caller asks about. What an
 * unreadable row means is the caller's decision: an exit validates only its
 * own market, while discovery fails closed rather than silently report an
 * unreadable market as delisted.
 */
export interface JupiterLendCatalogueRead {
  tokens: JupiterEarnToken[];
  unreadableRows: number;
}
const jupiterEarnTokenSchema = z.object({
  address: z.unknown().optional(),
  assetAddress: z.string(),
  decimals: z.unknown().optional(),
  liquiditySupplyData: z.object({ withdrawable: z.unknown() }).optional().catch(undefined),
  totalAssets: z.unknown().optional(),
  totalRate: z.unknown().optional(),
});
export type JupiterEarnToken = z.infer<typeof jupiterEarnTokenSchema>;

function integerString(value: unknown): string | undefined {
  if (typeof value === "bigint") return value >= 0n ? value.toString() : undefined;
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 ? String(value) : undefined;
  }
  if (typeof value !== "string" || !/^\d+$/.test(value)) return undefined;
  let firstNonZero = 0;
  while (firstNonZero < value.length - 1 && value.charCodeAt(firstNonZero) === 48) {
    firstNonZero += 1;
  }
  return value.slice(firstNonZero);
}

/** Convert provider basis points to a decimal fraction without floating point. */
export function jupiterRateFromBps(value: unknown): string | undefined {
  const digits = integerString(value);
  if (digits === undefined) return undefined;
  const basisPoints = BigInt(digits);
  const whole = (basisPoints / 10_000n).toString();
  const rawFraction = (basisPoints % 10_000n).toString().padStart(4, "0");
  let fractionEnd = rawFraction.length;
  while (fractionEnd > 0 && rawFraction.charCodeAt(fractionEnd - 1) === 48) {
    fractionEnd -= 1;
  }
  const fraction = rawFraction.slice(0, fractionEnd);
  return fraction ? `${whole}.${fraction}` : whole;
}

/** Convert provider atoms to a USD number at the market's own decimals. */
function atomicStablecoinToUsd(value: unknown, decimals: number): number | undefined {
  const digits = integerString(value);
  if (digits === undefined) return undefined;
  const result = Number(digits) / 10 ** decimals;
  return Number.isFinite(result) ? result : undefined;
}

/**
 * The volatile metrics one catalogue row carries for its market, normalized
 * once for both the shelf and the metrics refresh: APY from basis points, TVL
 * in the market's own configured decimals. Both conversions read the same
 * row the same way, so the two surfaces never drift.
 */
function marketMetrics(
  token: JupiterEarnToken,
  market: JupiterLendMarket
): { currentApy: string | undefined; tvlUsd: number | undefined } {
  return {
    currentApy: jupiterRateFromBps(token.totalRate),
    tvlUsd: atomicStablecoinToUsd(token.totalAssets, market.decimals),
  };
}

function assertMarketIdentity(token: JupiterEarnToken, market: JupiterLendMarket): void {
  if (token.address !== market.shareMint || token.decimals !== market.decimals) {
    throw providerUnavailable(
      `Jupiter Lend returned an invalid ${market.symbol} lending-token identity`
    );
  }
}

export class JupiterLendEarnClient extends StubEarnClient implements EarnLiveMetricsProvider {
  readonly provider = "jupiter_lend" as const;
  readonly declaredSupport: EarnDeclaredStrategySupport = {
    sourceKinds: ["defi"],
    depositTokens: JUPITER_LEND_MARKETS.map((market) => market.symbol),
  };

  /**
   * The raw token catalogue, found by asset mint alone. Only the envelope is
   * validated here: rows that fail their parse are counted, never rejected
   * wholesale. Each caller then decides what an unreadable row means
   * (`listedTokens` for discovery, below for one market's exit), so a bad
   * row for one market never blocks another.
   */
  protected async listTokens(): Promise<JupiterLendCatalogueRead> {
    const response = await providerFetchJson<unknown>(
      this.provider,
      `${JUPITER_LEND_API_URL}/earn/tokens`,
      { method: "GET", timeoutMs: REQUEST_TIMEOUT_MS }
    );
    const parsed = z.array(z.unknown()).safeParse(response);
    if (!parsed.success) {
      throw providerUnavailable("Jupiter Lend returned an unreadable token catalogue");
    }
    let unreadableRows = 0;
    const tokens = parsed.data.flatMap((row) => {
      const token = jupiterEarnTokenSchema.safeParse(row);
      if (!token.success) {
        unreadableRows += 1;
        return [];
      }
      return [token.data];
    });
    return { tokens, unreadableRows };
  }

  /**
   * Current protocol-wide market liquidity available for an immediate redeem,
   * in underlying-token atoms. This is deliberately the provider's
   * `liquiditySupplyData.withdrawable`, not TVL or the looser withdrawal-limit
   * headroom: a vault-direct surface may only advertise what can leave now.
   */
  protected async readMarketWithdrawableAssets(market: JupiterLendMarket): Promise<string> {
    // The exit path validates only the market it is exiting: one invalid or
    // duplicate row for another admitted market must never block this read.
    const matches = (await this.listTokens()).tokens.filter(
      (token) => token.assetAddress === market.assetMint
    );
    if (matches.length > 1) {
      throw providerUnavailable(`Jupiter Lend returned duplicate ${market.symbol} markets`);
    }
    const token = matches[0];
    if (!token) {
      throw providerUnavailable(
        `Jupiter Lend no longer lists the admitted ${market.symbol} market`
      );
    }
    assertMarketIdentity(token, market);
    const withdrawable = integerString(token.liquiditySupplyData?.withdrawable);
    if (withdrawable === undefined) {
      throw providerUnavailable(
        `Jupiter Lend returned unreadable ${market.symbol} withdrawal liquidity`
      );
    }
    return withdrawable;
  }

  /**
   * The catalogue with every admitted market's rows validated against their
   * market. Discovery fails closed: one cross-wired or duplicate row means
   * the catalogue itself is untrustworthy, so nothing is listed. A row that
   * cannot be read at all is just as untrustworthy — it may be an admitted
   * market's only row — and the sync would deprecate that market the moment
   * discovery answered without it, so the read is rejected instead.
   */
  protected async listedTokens(): Promise<JupiterEarnToken[]> {
    const { tokens, unreadableRows } = await this.listTokens();
    if (unreadableRows > 0) {
      throw providerUnavailable("Jupiter Lend returned an unreadable token catalogue");
    }
    for (const market of JUPITER_LEND_MARKETS) {
      const matches = tokens.filter((token) => token.assetAddress === market.assetMint);
      if (matches.length > 1) {
        throw providerUnavailable(`Jupiter Lend returned duplicate ${market.symbol} markets`);
      }
      for (const token of matches) assertMarketIdentity(token, market);
    }
    return tokens;
  }

  override async listStrategies(ctx: EarnRuntimeContext): Promise<ProviderStrategySnapshot[]> {
    if (ctx.environment !== "production") return [];
    const tokens = await this.listedTokens();
    return tokens.flatMap((token) => {
      const market = JUPITER_LEND_MARKETS.find((market) => market.assetMint === token.assetAddress);
      if (!market) return [];
      const { currentApy, tvlUsd } = marketMetrics(token, market);
      const riskMetadata: NonNullable<ProviderStrategySnapshot["riskMetadata"]> = {
        curator: "jupiter",
      };
      if (tvlUsd !== undefined) riskMetadata.tvlUsd = tvlUsd;
      return [
        {
          providerReference: market.assetMint,
          name: `Jupiter Lend ${market.symbol}`,
          sourceKind: "defi" as const,
          underlyingSource: "Jupiter Lend",
          depositMints: [market.assetMint],
          shareMint: market.shareMint,
          hostCluster: market.cluster,
          apyType: "variable" as const,
          currentApy,
          liquidityTerm: "instant" as const,
          riskMetadata,
        },
      ];
    });
  }

  async listStrategyMetrics(ctx: EarnRuntimeContext): Promise<ProviderStrategyMetrics[]> {
    if (ctx.environment !== "production") return [];
    const tokens = await this.listedTokens();
    return tokens.flatMap((token) => {
      const market = JUPITER_LEND_MARKETS.find((market) => market.assetMint === token.assetAddress);
      if (!market) return [];
      const { currentApy, tvlUsd } = marketMetrics(token, market);
      return [
        {
          providerReference: market.assetMint,
          currentApy,
          riskMetadata: tvlUsd === undefined ? {} : { tvlUsd },
        },
      ];
    });
  }
}
