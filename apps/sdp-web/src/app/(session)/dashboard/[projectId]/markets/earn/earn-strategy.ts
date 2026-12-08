import type { EarnStrategy } from "@sdp/types/earn";
import type { EarnCoreStrategy } from "@sdp/types/earn-core";
import { WELL_KNOWN_TOKEN_BY_MINT } from "@sdp/types/well-known-tokens";
import { truncateMiddle } from "@/app/(session)/dashboard/[projectId]/markets/truncate-middle";

export interface EarnStrategyAsset {
  decimals?: number;
  mint: string;
  symbol: string;
}

/** Resolve one provider mint for display without inventing an asset symbol. */
export function earnMintAsset(mint: string): EarnStrategyAsset {
  const token = WELL_KNOWN_TOKEN_BY_MINT.get(mint);
  return token
    ? { decimals: token.decimals, mint, symbol: token.symbol }
    : { mint, symbol: mint.length <= 12 ? mint : truncateMiddle(mint, 4, 4) };
}

/** The first provider-declared deposit asset, resolved without assuming a cluster or stablecoin. */
export function earnStrategyAsset(strategy: EarnStrategy): EarnStrategyAsset | undefined {
  for (const mint of strategy.depositMints) {
    const token = WELL_KNOWN_TOKEN_BY_MINT.get(mint);
    if (token) return earnMintAsset(mint);
  }

  const mint = strategy.depositMints[0];
  return mint ? earnMintAsset(mint) : undefined;
}

/** Provider references are only unique within one provider. */
export function earnStrategyReferenceKey(provider: string, providerReference: string): string {
  return JSON.stringify([provider, providerReference]);
}

/**
 * The rate a strategy row shows: its observed rate when the provider reports one (null while
 * unpublished), otherwise its current APY. A decimal rate (`0.062` is 6.2%), or undefined.
 */
export function earnStrategyRateValue(
  strategy: Pick<EarnStrategy, "currentApy"> & Partial<Pick<EarnCoreStrategy, "rate">>
): string | undefined {
  return strategy.rate ? (strategy.rate.value ?? undefined) : strategy.currentApy;
}
