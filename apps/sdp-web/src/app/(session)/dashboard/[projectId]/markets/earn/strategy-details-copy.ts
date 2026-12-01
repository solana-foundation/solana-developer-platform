import type { EarnProviderId } from "@sdp/types/provider-access";
import type { MessageKey } from "@/i18n/messages";

/**
 * What a provider adds to the shared strategy details: wording and links, never
 * figures. Every figure comes from the strategy itself (its catalogue fields and
 * the composition snapshot discovery attaches), so a DeFi vault and an RWA fund
 * render through the same view and differ only in this data.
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
  /** The timing tab's deposit heading, naming the route SDP uses where it has several. */
  readonly depositLabel: MessageKey;
  /** The timing tab's withdrawal heading, naming the route SDP uses where it has several. */
  readonly withdrawalLabel: MessageKey;
  /** Deposit timing the provider publishes for the route SDP uses. */
  readonly depositTiming?: MessageKey;
  /** Withdrawal timing the provider publishes for the route SDP uses. */
  readonly withdrawalTiming?: MessageKey;
  /** A provider page that documents these figures and terms. */
  readonly source?: { readonly href: string; readonly label: MessageKey };
}

/** Provider-neutral wording, true of any snapshot the shared schema admits. */
const DEFAULT_STRATEGY_DETAILS_COPY = {
  compositionExplanation: "DashboardMarkets.strategyDetails.compositionExplanation",
  unallocatedLabel: "DashboardMarkets.strategyDetails.liquidAssets",
  scheduleExplanation: "DashboardMarkets.strategyDetails.scheduleExplanation",
  scheduleNote: "DashboardMarkets.strategyDetails.scheduleNote",
  depositLabel: "DashboardMarkets.strategyDetails.deposit",
  withdrawalLabel: "DashboardMarkets.strategyDetails.withdrawal",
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
  },
  plume: {
    ...DEFAULT_STRATEGY_DETAILS_COPY,
    compositionNote: "DashboardMarkets.strategyDetails.plume.compositionNote",
    scheduleExplanation: "DashboardMarkets.strategyDetails.plume.scheduleExplanation",
    scheduleNote: "DashboardMarkets.strategyDetails.plume.scheduleNote",
    depositLabel: "DashboardMarkets.strategyDetails.plume.depositLabel",
    withdrawalLabel: "DashboardMarkets.strategyDetails.plume.withdrawalLabel",
    depositTiming: "DashboardMarkets.strategyDetails.plume.depositTiming",
    withdrawalTiming: "DashboardMarkets.strategyDetails.plume.withdrawalTiming",
    source: {
      href: "https://app.plume.org/docs/about/liquidity-and-redemptions",
      label: "DashboardMarkets.strategyDetails.plume.source",
    },
  },
} as const satisfies Partial<Record<EarnProviderId, StrategyDetailsCopy>>;

// A Map, not an object lookup: `strategy.provider` is open wire data, and a
// prototype key like "toString" must not resolve to anything.
const COPY_BY_PROVIDER: ReadonlyMap<string, StrategyDetailsCopy> = new Map(
  Object.entries(PROVIDER_STRATEGY_DETAILS_COPY)
);

/**
 * The details wording for a strategy's provider.
 *
 * @param provider - The strategy's open provider id.
 * @returns The provider's entry, or the neutral copy for any other id.
 */
export function strategyDetailsCopy(provider: string): StrategyDetailsCopy {
  return COPY_BY_PROVIDER.get(provider) ?? DEFAULT_STRATEGY_DETAILS_COPY;
}
