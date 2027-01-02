import type { EarnProviderId } from "@sdp/types/provider-access";
import type { MessageKey } from "@/i18n/messages";

/**
 * What a provider adds to its strategy record's Details and Questions: wording
 * and links, never figures. Every figure comes from the strategy itself (its
 * catalogue fields and the composition snapshot discovery attaches), so a DeFi
 * vault and an RWA fund render through the same page and differ only in this data.
 */
export interface StrategyDetailsCopy {
  /** Above the holdings: how the strategy's assets earn. */
  readonly compositionExplanation: MessageKey;
  /** The row for the share not allocated to a holding (`composition.unallocated`). */
  readonly unallocatedLabel: MessageKey;
  /** Under the holdings, only while the unallocated row shows. */
  readonly unallocatedNote?: MessageKey;
  /** Under the holdings, always. */
  readonly compositionNote?: MessageKey;
  /** Above a reported liquidity schedule: whose commitments its tiers are. */
  readonly scheduleExplanation: MessageKey;
  /** Under a reported liquidity schedule: how to read its cumulative tiers. */
  readonly scheduleNote: MessageKey;
  /** Deposit timing the provider publishes for the route SDP uses. */
  readonly depositTiming?: MessageKey;
  /** Withdrawal timing the provider publishes for the route SDP uses. */
  readonly withdrawalTiming?: MessageKey;
  /**
   * Where the provider's `redemptionDelayDays` locks shares after a deposit rather than delaying
   * a payment: how Questions states that lock, one key per count. Its presence also makes every
   * Liquidity label read the figure as a lock (`earnStrategyLiquidityLabel`). Without it, the
   * figure reads as the redemption delay the provider states.
   */
  readonly shareLock?: { readonly one: MessageKey; readonly other: MessageKey };
  /** Beside the fees and an APY, where the provider says its APY already takes them out. */
  readonly apyAfterFees?: MessageKey;
  /** A provider page that documents these figures and terms. */
  readonly source?: { readonly href: string; readonly label: MessageKey };
}

/** Provider-neutral wording, true of any snapshot the shared schema admits. */
const DEFAULT_STRATEGY_DETAILS_COPY = {
  compositionExplanation: "DashboardMarkets.strategyDetails.compositionExplanation",
  unallocatedLabel: "DashboardMarkets.strategyDetails.liquidAssets",
  scheduleExplanation: "DashboardMarkets.strategyDetails.scheduleExplanation",
  scheduleNote: "DashboardMarkets.strategyDetails.scheduleNote",
} as const satisfies StrategyDetailsCopy;

/**
 * Per-provider wording. A provider without an entry renders the neutral copy,
 * so a new integration needs one only for something the defaults would get
 * wrong, and must source every claim it adds.
 */
const PROVIDER_STRATEGY_DETAILS_COPY = {
  kamino: {
    ...DEFAULT_STRATEGY_DETAILS_COPY,
    compositionExplanation: "DashboardMarkets.strategyDetails.kamino.compositionExplanation",
    unallocatedLabel: "DashboardMarkets.strategyDetails.kamino.heldInVault",
    unallocatedNote: "DashboardMarkets.strategyDetails.kamino.heldInVaultNote",
    // "The vault APY displayed on the interface reflects net yield after fees":
    // docs.kamino.com/products/lending-vaults/risks#fee-drag. Checked on 2026-12-30: apart from
    // rewards paid outside the share price, `apy7d` is a share's own price growth.
    apyAfterFees: "DashboardMarkets.strategyDetails.apyAfterFees",
  },
  hastra: {
    ...DEFAULT_STRATEGY_DETAILS_COPY,
    // The APY in Hastra's feed is "net of the 50 bps Hastra fee":
    // help.hastra.io/prime/what-is-prime-(staked-wylds), read on 2026-12-31.
    apyAfterFees: "DashboardMarkets.strategyDetails.apyAfterFees",
  },
  plume: {
    ...DEFAULT_STRATEGY_DETAILS_COPY,
    compositionNote: "DashboardMarkets.strategyDetails.plume.compositionNote",
    scheduleExplanation: "DashboardMarkets.strategyDetails.plume.scheduleExplanation",
    scheduleNote: "DashboardMarkets.strategyDetails.plume.scheduleNote",
    depositTiming: "DashboardMarkets.strategyDetails.plume.depositTiming",
    withdrawalTiming: "DashboardMarkets.strategyDetails.plume.withdrawalTiming",
    source: {
      href: "https://app.plume.org/docs/about/liquidity-and-redemptions",
      label: "DashboardMarkets.strategyDetails.plume.source",
    },
  },
  veda: {
    ...DEFAULT_STRATEGY_DETAILS_COPY,
    // `redemptionDelayDays` is the vault's `lock_duration_seconds`, rounded up (`vedaLiquidity`).
    shareLock: {
      one: "DashboardMarkets.strategyDetails.veda.shareLockOne",
      other: "DashboardMarkets.strategyDetails.veda.shareLock",
    },
  },
} as const satisfies Partial<Record<EarnProviderId, StrategyDetailsCopy>>;

// A Map, not an object lookup: `strategy.provider` is open wire data, and a
// prototype key like "toString" must not resolve to anything.
const COPY_BY_PROVIDER: ReadonlyMap<string, StrategyDetailsCopy> = new Map(
  Object.entries(PROVIDER_STRATEGY_DETAILS_COPY)
);

/**
 * The record's wording for a strategy's provider.
 *
 * @param provider - The strategy's open provider id.
 * @returns The provider's entry, or the neutral copy for any other id.
 */
export function strategyDetailsCopy(provider: string): StrategyDetailsCopy {
  return COPY_BY_PROVIDER.get(provider) ?? DEFAULT_STRATEGY_DETAILS_COPY;
}
