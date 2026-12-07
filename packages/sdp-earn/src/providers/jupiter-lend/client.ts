import {
  JUPITER_LEND_MARKETS,
  JUPITER_LEND_USDT,
  type JupiterLendMarket,
} from "@sdp/types/jupiter-lend-programs";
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
export const JUPITER_LEND_USDT_MINT = JUPITER_LEND_USDT.assetMint;
const REQUEST_TIMEOUT_MS = 10_000;

const jupiterEarnTokenSchema = z.object({
  address: z.string(),
  assetAddress: z.string(),
  decimals: z.number().int().nonnegative(),
  liquiditySupplyData: z.object({ withdrawable: z.unknown().optional() }).optional(),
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

function atomicStablecoinToUsd(value: unknown): number | undefined {
  const digits = integerString(value);
  if (digits === undefined) return undefined;
  const result = Number(digits) / 1_000_000;
  return Number.isFinite(result) ? result : undefined;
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

  protected async listTokens(): Promise<JupiterEarnToken[]> {
    const response = await providerFetchJson<unknown>(
      this.provider,
      `${JUPITER_LEND_API_URL}/earn/tokens`,
      { method: "GET", timeoutMs: REQUEST_TIMEOUT_MS }
    );
    const parsed = z.array(jupiterEarnTokenSchema).safeParse(response);
    if (!parsed.success) {
      throw providerUnavailable("Jupiter Lend returned an unreadable token catalogue");
    }
    const tokens = parsed.data;
    for (const market of JUPITER_LEND_MARKETS) {
      const matches = tokens.filter((token) => token.assetAddress === market.assetMint);
      if (matches.length > 1) {
        throw providerUnavailable(`Jupiter Lend returned duplicate ${market.symbol} markets`);
      }
      for (const token of matches) assertMarketIdentity(token, market);
    }
    return tokens;
  }

  /**
   * Current protocol-wide market liquidity available for an immediate redeem,
   * in underlying-token atoms. This is deliberately the provider's
   * `liquiditySupplyData.withdrawable`, not TVL or the looser withdrawal-limit
   * headroom: a vault-direct surface may only advertise what can leave now.
   */
  protected async readMarketWithdrawableAssets(market: JupiterLendMarket): Promise<string> {
    const token = (await this.listTokens()).find(
      (token) => token.assetAddress === market.assetMint
    );
    if (!token) {
      throw providerUnavailable(
        `Jupiter Lend no longer lists the admitted ${market.symbol} market`
      );
    }
    const withdrawable = integerString(token.liquiditySupplyData?.withdrawable);
    if (withdrawable === undefined) {
      throw providerUnavailable(
        `Jupiter Lend returned unreadable ${market.symbol} withdrawal liquidity`
      );
    }
    return withdrawable;
  }

  override async listStrategies(ctx: EarnRuntimeContext): Promise<ProviderStrategySnapshot[]> {
    if (ctx.environment !== "production") return [];
    const tokens = await this.listTokens();
    return tokens.flatMap((token) => {
      const market = JUPITER_LEND_MARKETS.find((market) => market.assetMint === token.assetAddress);
      if (!market) return [];
      const riskMetadata: NonNullable<ProviderStrategySnapshot["riskMetadata"]> = {
        curator: "jupiter",
      };
      const tvlUsd = atomicStablecoinToUsd(token.totalAssets);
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
          currentApy: jupiterRateFromBps(token.totalRate),
          liquidityTerm: "instant" as const,
          riskMetadata,
        },
      ];
    });
  }

  async listStrategyMetrics(ctx: EarnRuntimeContext): Promise<ProviderStrategyMetrics[]> {
    if (ctx.environment !== "production") return [];
    const tokens = await this.listTokens();
    return tokens.flatMap((token) => {
      const market = JUPITER_LEND_MARKETS.find((market) => market.assetMint === token.assetAddress);
      if (!market) return [];
      const tvlUsd = atomicStablecoinToUsd(token.totalAssets);
      return [
        {
          providerReference: market.assetMint,
          currentApy: jupiterRateFromBps(token.totalRate),
          riskMetadata: tvlUsd === undefined ? {} : { tvlUsd },
        },
      ];
    });
  }
}
